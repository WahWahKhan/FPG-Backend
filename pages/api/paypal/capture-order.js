// pages/api/paypal/capture-order.js - TRAC 360 VERSION
// This version supports: Website Products, PWA Orders, and Trac 360 Orders

import fetch from 'node-fetch';
import swell from 'swell-node';
import { put } from '@vercel/blob';
import { setOrderStatus, getOrderStatus, updateOrderStatus } from './order-status.js';
import { pushToQStash, generateEmailTemplates } from '../../../lib/qstash-helper';
import { getBackendCallbackUrl } from '../../../lib/backend-url';
import { generateInvoicePDF } from '../../../lib/invoice/invoice-generator';
import * as quoteStore from '../../../lib/quote-store';
import { equalToCent } from '../../../lib/pricing/money';
import { applyPayPalCors, resolvePayPalCredentials } from '../../../lib/paypal/env';
import { buildDespatchUrl } from '../../../lib/pickup-link';
import { isOrdersSheetConfigured, buildOrderRow, appendOrderRow } from '../../../lib/sheets/orders-sheet';
import { sendTelegramAlert } from '../../../lib/alerts/telegram';
import { buildPickupReadyUrl } from '../../../lib/pickup-link';

// ============================================================================
// Business alert for the two genuinely-abnormal PayPal capture failures
// (post-capture amount mismatch, and any unhandled error) - deliberately NOT
// wired to ordinary declines/cancellations, which PayPal's own SDK already
// handles entirely client-side (onCancel/onError in pages/checkout.tsx) and
// never reach this file at all. Never let an alert-send failure affect the
// actual HTTP response to the customer.
// ============================================================================
async function notifyBusiness(text) {
    try {
        await sendTelegramAlert(text);
    } catch (err) {
        console.error('[WARN] Failed to send business PayPal alert:', err.message);
    }
}

// ============================================================================
// SERVER-AUTHORITY: rebuild the order arrays from the persisted server QUOTE.
// ----------------------------------------------------------------------------
// In the secure flow the browser sends NO prices. Money + inventory ids come
// from the quote (trusted); PDFs and display names come from `attachments`
// (non-price data, matched by cartId). This produces exactly the same array
// shapes the rest of the handler already expects, so all downstream
// inventory / invoice / PDF / email machinery runs unchanged — just driven by
// server-authoritative numbers.
// ============================================================================
function rebuildOrdersFromQuote(quote, attachments) {
    const pricing = quote.pricing || {};
    const lines = Array.isArray(pricing.lines) ? pricing.lines : [];
    const attByCartId = new Map((attachments || []).map((a) => [String(a.cartId), a]));
    const att = (cartId) => attByCartId.get(String(cartId)) || {};

    const websiteProducts = lines
        .filter((l) => l.kind === 'website')
        .map((l) => {
            const a = att(l.cartId);
            return {
                id: (l.swellProductIds && l.swellProductIds[0]) || l.cartId,
                name: l.name || a.name || 'Product',
                quantity: l.quantity || 1,
                price: l.unitPrice != null ? l.unitPrice : l.amount,
                stock: 0,
                image: a.image || l.image || '',
            };
        });

    const pwaOrders = lines
        .filter((l) => l.kind === 'pwa')
        .map((l) => {
            const a = att(l.cartId);
            return {
                id: 'hose360',
                type: 'pwa_order',
                name: a.name || 'HOSE360 Custom Order',
                totalPrice: l.amount,
                quantity: 1,
                image: a.image || '',
                pdfDataUrl: a.pdfDataUrl,
                cartId: l.cartId,
                pwaOrderNumber: `PWA-${l.cartId}`,
            };
        });

    const trac360Orders = lines
        .filter((l) => l.kind === 'trac360')
        .map((l) => {
            const a = att(l.cartId);
            return {
                id: 'trac360',
                type: 'trac360_order',
                name: a.name || 'TRAC360 Custom Order',
                totalPrice: l.amount,
                quantity: 1,
                image: a.image || '',
                pdfDataUrl: a.pdfDataUrl,
                tractorConfig: { productIds: l.swellProductIds || [] },
                cartId: l.cartId,
                trac360OrderNumber: `TRAC-${l.cartId}`,
            };
        });

    const function360Orders = lines
        .filter((l) => l.kind === 'function360')
        .map((l) => {
            const a = att(l.cartId);
            return {
                id: 'function360',
                type: 'function360_order',
                name: a.name || 'FUNCTION360 Custom Order',
                totalPrice: l.amount,
                quantity: 1,
                image: a.image || '',
                pdfDataUrl: a.pdfDataUrl,
                configuration: { swellProductIds: l.swellProductIds || [] },
                cartId: l.cartId,
                function360OrderNumber: `FUNC-${l.cartId}`,
            };
        });

    const tube360Orders = lines
        .filter((l) => l.kind === 'tube360')
        .map((l) => {
            const a = att(l.cartId);
            return {
                id: 'tube360',
                type: 'tube360_order',
                name: a.name || 'TUBE360 Custom Order',
                totalPrice: l.amount,
                quantity: 1,
                image: a.image || '',
                pdfDataUrl: a.pdfDataUrl,
                // Server price breakdown: { spec, labels, bending, ... } - used by the emails.
                configuration: l.breakdown || {},
                cartId: l.cartId,
                tube360OrderNumber: `TUBE-${l.cartId}`,
            };
        });

    const totals = {
        subtotal: pricing.subtotal || 0,
        shipping: pricing.shipping || 0,
        gst: pricing.gst || 0,
        total: pricing.total || 0,
    };

    return { websiteProducts, pwaOrders, trac360Orders, function360Orders, tube360Orders, totals };
}

// ========================================
// TESTING MODE CONFIGURATION
// ========================================
const TESTING_MODE = process.env.TESTING_MODE === 'true';

// ========================================
// IDEMPOTENCY TRACKING
// ========================================
const processedPayPalOrders = new Map();

function isPayPalOrderProcessed(paypalOrderId) {
    return processedPayPalOrders.has(paypalOrderId);
}

function markPayPalOrderProcessed(paypalOrderId, internalOrderNumber) {
    processedPayPalOrders.set(paypalOrderId, {
        internalOrderNumber,
        timestamp: new Date().toISOString()
    });
    console.log(`🔒 Marked PayPal order ${paypalOrderId} as processed`);
}

setInterval(() => {
    const dayAgo = Date.now() - (24 * 60 * 60 * 1000);
    for (const [orderId, data] of processedPayPalOrders.entries()) {
        const orderTime = new Date(data.timestamp).getTime();
        if (orderTime < dayAgo) {
            console.log(`🗑️ Cleaning up old processed order: ${orderId}`);
            processedPayPalOrders.delete(orderId);
        }
    }
}, 60 * 60 * 1000);

// ========================================
// HELPER FUNCTIONS
// ========================================

async function uploadPDFsToBlob(ordersWithPDFs, orderNumber) {
    const blobUrls = [];
    
    console.log('📦 uploadPDFsToBlob received:', ordersWithPDFs.map(o => ({
        type: o.type,
        cartId: o.cartId
    })));
    
    for (let i = 0; i < ordersWithPDFs.length; i++) {
        const order = ordersWithPDFs[i];

        console.log(`🔍 Processing order ${i}: type="${order.type}", cartId="${order.cartId}"`);
        
        if (!order.pdfDataUrl) continue;
        
        try {
            const base64Data = order.pdfDataUrl.split(',')[1];
            const buffer = Buffer.from(base64Data, 'base64');
            
            // Determine filename based on order type
            const orderType = order.type === 'trac360_order' ? 'tractor' :
                  order.type === 'pwa_order' ? 'assembly' :
                  order.type === 'function360_order' ? 'function' :
                  order.type === 'tube360_order' ? 'tube' : 'unknown';
            const filename = `orders/${orderNumber}/${orderType}-${order.cartId || i}.pdf`;

            // Add debug logging:
            console.log(`📄 Uploading PDF - Type: ${order.type}, Filename: ${filename}`);
            
            console.log(`📤 Uploading PDF to Blob: ${filename} (${(buffer.length / 1024).toFixed(2)}KB)`);
            
            const blob = await put(filename, buffer, {
                access: 'public',
                addRandomSuffix: true,
                contentType: 'application/pdf',
            });
            
            console.log(`✅ PDF uploaded: ${blob.url}`);
            
            const pdfName = order.type === 'trac360_order' 
                ? `TRAC360-${order.cartId || 'order'}.pdf`
                : order.type === 'pwa_order'
                ? `HOSE360-${order.cartId || 'order'}.pdf`
                : order.type === 'function360_order'
                ? `FUNCTION360-${order.cartId || 'order'}.pdf`
                : order.type === 'tube360_order'
                ? `TUBE360-${order.cartId || 'order'}.pdf`
                : `Order-${order.cartId || 'order'}.pdf`;

            console.log(`✅ PDF uploaded - Type: ${order.type}, Name: ${pdfName}`);

            blobUrls.push({
                url: blob.url,
                name: pdfName,
                cartId: order.cartId,
                type: order.type
            });
            
        } catch (error) {
            console.error(`❌ Failed to upload PDF for order ${order.cartId}:`, error);
        }
    }
    
    return blobUrls;
}

async function getPayPalAccessToken(PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_API_BASE) {
    const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64');
    const url = `${PAYPAL_API_BASE}/v1/oauth2/token`;
    try {
        const response = await fetch(url, { 
            method: 'POST', 
            headers: { 
                'Authorization': `Basic ${auth}`, 
                'Content-Type': 'application/x-www-form-urlencoded', 
            }, 
            body: 'grant_type=client_credentials', 
        });
        if (!response.ok) {
            const errorData = await response.json().catch(() => ({ message: `Failed to get token, status: ${response.status}`}));
            throw new Error(errorData.message || `Failed to get PayPal access token. Status: ${response.status}`);
        }
        const data = await response.json();
        return data.access_token;
    } catch (error) { 
        console.error("Error fetching PayPal access token:", error); 
        throw new Error('Could not obtain PayPal access token.'); 
    }
}

/** Write the order sheet row. Never throws: a failure only raises an alert. */
async function recordOrderInSheet(order, test) {
    if (!isOrdersSheetConfigured()) {
        console.warn('⚠️ Order sheet not set up (INVOICE_SHEET_ID / GOOGLE_* env vars): order not recorded');
        return;
    }
    let row;
    try {
        row = buildOrderRow(order);
        await appendOrderRow(row, { test });
        console.log(`🧾 Order ${order.orderNumber} added to the order sheet`);
    } catch (err) {
        console.error(`⚠️ Order ${order.orderNumber} not written to the order sheet:`, err.message);
        try {
            await sendTelegramAlert(
                `Order ${order.orderNumber} was paid but NOT added to the order sheet (${err.message}). Please add it by hand:\n` +
                Object.entries(row || {}).filter(([, v]) => v !== '').map(([k, v]) => `${k}: ${v}`).join('\n')
            );
        } catch (alertErr) {
            console.error('⚠️ Order sheet alert failed too:', alertErr.message);
        }
    }
}

async function updateSwellInventory(products, orderId) {
    if (!products || products.length === 0) {
        console.log('No products to update inventory for.');
        return { success: true, message: 'No inventory to update' };
    }

    const results = [];

    for (const item of products) {
        try {
            console.log(`\n📦 Processing: ${item.name} (${item.id})`);
            console.log(`   Quantity sold: ${item.quantity}`);

            const adjustment = await swell.post('/products:stock', {
                parent_id: item.id,
                quantity: -item.quantity,
                reason: 'sold',
                reason_message: `PayPal Order ${orderId}`
            });

            console.log(`✅ Stock updated successfully!`);
            console.log(`   Previous level: ${adjustment.level + item.quantity}`);
            console.log(`   New level: ${adjustment.level}`);

            results.push({
                productId: item.id,
                productName: item.name,
                success: true,
                newStockLevel: adjustment.level
            });

        } catch (error) {
            console.error(`❌ Failed to update stock for ${item.id}:`, error.message);
            results.push({
                productId: item.id,
                productName: item.name,
                success: false,
                error: error.message
            });
        }
    }

    console.log('\n✅ Inventory update complete!');
    
    const successCount = results.filter(r => r.success).length;
    const failCount = results.filter(r => !r.success).length;
    
    return {
        success: failCount === 0,
        totalProcessed: results.length,
        successCount,
        failCount,
        details: results
    };
}

// ========================================
// MAIN API HANDLER
// ========================================
export default async function handler(req, res) {
    console.log('📍 Request origin:', req.headers.origin);
    console.log('📍 Request method:', req.method);

    // --- CORS (shared allowlist, see lib/paypal/env.js) ---
    if (applyPayPalCors(req, res, { methods: ['POST'], credentials: true, optionsStatus: 200 })) return;
    if (req.method !== 'POST') {
        res.setHeader('Allow', ['POST', 'OPTIONS']);
        return res.status(405).json({ success: false, error: `Method ${req.method} Not Allowed` });
    }

    swell.init(process.env.SWELL_STORE_ID, process.env.SWELL_SECRET_KEY);

    // --- PayPal environment selection (shared with create-order, see lib/paypal/env.js) ---
    const { clientId: PAYPAL_CLIENT_ID, clientSecret: PAYPAL_CLIENT_SECRET, apiBase: PAYPAL_API_BASE } = resolvePayPalCredentials();

    if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
        console.error(`❌ Missing PayPal credentials`);
        return res.status(500).json({ 
            success: false, 
            error: 'PayPal configuration error'
        });
    }

    console.log('=== PAYPAL CREDENTIAL DEBUG ===');
    console.log('TESTING_MODE:', TESTING_MODE);
    console.log('PAYPAL_API_BASE:', PAYPAL_API_BASE);
    console.log('PAYPAL_CLIENT_ID (first 10 chars):', PAYPAL_CLIENT_ID?.substring(0, 10));
    console.log('Using SANDBOX?', PAYPAL_API_BASE.includes('sandbox'));
    console.log('================================');

    console.log("📥 Received capture-order request");
    if (TESTING_MODE) console.log("🧪 Running in TESTING MODE");

    // Extract request body. NOTE: websiteProducts/pwaOrders/... and totals are
    // `let` because in the SECURE (server-priced) flow they are REPLACED with
    // values rebuilt from the trusted quote — the client-sent prices (if any)
    // are ignored entirely.
    let {
        websiteProducts = [],
        pwaOrders = [],
        trac360Orders = [],
        function360Orders = [],
        tube360Orders = [],
        totals
    } = req.body;
    const {
        orderID,
        payerID,
        orderNumber,
        userDetails,
        // Server-authority flow additions:
        attachments = [],   // [{ cartId, name, image, type, pdfDataUrl }] — non-price data for PDFs/labels
    } = req.body;

    if (!orderID) {
        console.error("❌ Missing PayPal orderID");
        return res.status(400).json({ success: false, error: 'Missing required PayPal orderID.' });
    }

    // ============================================================================
    // Does this request carry CLIENT-SUPPLIED money? (line items or totals)
    // ----------------------------------------------------------------------------
    // This is the price-injection vector: in the legacy shape these arrays and
    // `totals` drive inventory, the invoice and the confirmation emails. In the
    // secure flow they are ignored entirely (rebuilt from the quote), and the
    // standalone HOSE360 PWA sends none of them at all — so a payload that
    // contains them WITHOUT a matching server quote can only be a forgery.
    // ============================================================================
    const nonEmpty = (v) => Array.isArray(v) && v.length > 0;
    const clientPricedPayload =
        nonEmpty(req.body.websiteProducts) ||
        nonEmpty(req.body.pwaOrders) ||
        nonEmpty(req.body.trac360Orders) ||
        nonEmpty(req.body.function360Orders) ||
        nonEmpty(req.body.tube360Orders) ||
        (req.body.totals !== undefined && req.body.totals !== null);

    // ============================================================================
    // SECURE FLOW DETECTION: does a server quote exist for this PayPal order?
    // If so, this order was created by our server-authority create-order and we
    // enforce reconciliation.
    // ============================================================================
    let secureFlow = false;
    let serverQuote = null;
    let quoteLookupFailed = false;
    let processedRecord = null;
    if (quoteStore.isConfigured()) {
        try {
            serverQuote = await quoteStore.getQuote(orderID);
            // Read the idempotency marker up front too: a successful secure
            // capture DELETES its quote, so a retry/duplicate POST arrives
            // looking quote-less. Answering it here keeps that retry on the
            // friendly "already processed" path instead of the guard below.
            processedRecord = await quoteStore.getProcessedRecord(orderID);
        } catch (e) {
            quoteLookupFailed = true;
            console.error('⚠️ Failed to load server quote:', e.message);
        }
    } else {
        quoteLookupFailed = true;
        console.warn('⚠️ Quote store not configured — cannot verify server-priced orders.');
    }

    if (processedRecord) {
        console.warn(`⚠️ (Redis) PayPal order ${orderID} already processed as ${processedRecord.internalOrderNumber}`);
        return res.status(200).json({
            success: true,
            message: 'Order already processed',
            duplicate: true,
            orderNumber: processedRecord.internalOrderNumber,
            paypalOrderID: orderID,
        });
    }

    if (serverQuote) {
        secureFlow = true;
        console.log(`🔒 SECURE server-priced flow for order ${orderID} (charge A$${serverQuote.amountValue})`);
        const rebuilt = rebuildOrdersFromQuote(serverQuote, attachments);
        websiteProducts = rebuilt.websiteProducts;
        pwaOrders = rebuilt.pwaOrders;
        trac360Orders = rebuilt.trac360Orders;
        function360Orders = rebuilt.function360Orders;
        tube360Orders = rebuilt.tube360Orders;
        totals = rebuilt.totals; // server-authoritative breakdown
    } else if (clientPricedPayload) {
        // ========================================================================
        // LEGACY CLIENT-PRICED FALLBACK — CLOSED (price tampering fix).
        // ------------------------------------------------------------------------
        // No server quote backs this orderID, yet the caller is supplying its own
        // line items/totals. Capturing here would bank whatever amount the caller
        // had PayPal authorise (they can create an order for any amount with the
        // public client id) while we fulfil, decrement stock and invoice against
        // their numbers. Refuse: a CAPTURE-intent order simply expires uncaptured,
        // so nothing is charged.
        // ========================================================================
        if (quoteLookupFailed) {
            // We could not READ the quote — don't punish a genuine buyer for an
            // infrastructure blip, and don't capture something we can't verify.
            console.error(`🚨 Cannot verify price for ${orderID} (quote store unreachable). Refusing to capture.`);
            return res.status(503).json({
                success: false,
                error: 'We could not verify your order total just now. Your payment was NOT taken — please try again in a moment.',
            });
        }
        console.error(`🚨 REJECTED client-priced capture for ${orderID}: no server quote exists for this order. Payload origin: ${req.headers.origin || 'none'}`);
        return res.status(400).json({
            success: false,
            error: 'This order could not be verified against a server-calculated price. Your payment was NOT taken. Please start the checkout again.',
        });
    } else {
        // Price-less legacy caller (the standalone HOSE360 PWA, which creates and
        // captures its own PayPal order and sends no line items or totals).
        console.log(`ℹ️ No server quote for ${orderID} — price-less legacy capture path.`);
    }

    // NEW: Log order composition
    console.log('📊 Order Composition:');
    console.log(`   Website products: ${websiteProducts.length}`);
    console.log(`   PWA orders: ${pwaOrders.length}`);
    console.log(`   Trac 360 orders: ${trac360Orders.length}`);
    console.log(`   Function 360 orders: ${function360Orders.length}`)
    console.log(`   Tube 360 orders: ${tube360Orders.length}`)

    try {
        // ============================================================================
        // STEP 1: Check for duplicate processing
        // ============================================================================

        // NOTE: the Redis-backed idempotency check (which survives serverless
        // instances) now runs earlier, alongside the quote lookup — a successful
        // secure capture deletes its quote, so the duplicate must be recognised
        // before the client-priced guard sees a quote-less payload.

        if (isPayPalOrderProcessed(orderID)) {
            const existingOrder = processedPayPalOrders.get(orderID);
            console.warn(`⚠️ PayPal order ${orderID} already processed as ${existingOrder.internalOrderNumber}`);
            
            return res.status(200).json({
                success: true,
                message: 'Order already processed',
                duplicate: true,
                orderNumber: existingOrder.internalOrderNumber,
                paypalOrderID: orderID
            });
        }

        // ============================================================================
        // STEP 2: Initialize order status tracking
        // ============================================================================
        
        console.log(`📊 Initializing order status for ${orderNumber}`);
        setOrderStatus(orderNumber, 'pending', {
            paypalOrderID: orderID,
            payerID: payerID,
            createdAt: new Date().toISOString()
        });

        // ============================================================================
        // STEP 3: Capture payment from PayPal
        // ============================================================================
        
        console.log(`💳 Capturing PayPal order: ${orderID}`);
        const accessToken = await getPayPalAccessToken(PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_API_BASE);

        // ============================================================================
        // SECURE FLOW: reconcile the PayPal order amount against the server quote
        // BEFORE capturing. Since we created the order for quote.amountValue, the
        // authorized amount must equal it — a mismatch means something is wrong, so
        // we refuse to capture (a CAPTURE-intent order simply expires uncaptured).
        // ============================================================================
        if (secureFlow) {
            const orderRes = await fetch(`${PAYPAL_API_BASE}/v2/checkout/orders/${orderID}`, {
                headers: { 'Authorization': `Bearer ${accessToken}` },
            });
            const orderData = await orderRes.json().catch(() => ({}));
            const authorizedValue = orderData?.purchase_units?.[0]?.amount?.value;

            if (!orderRes.ok || authorizedValue === undefined) {
                console.error(`❌ Could not read PayPal order ${orderID} for reconciliation`, orderData);
                setOrderStatus(orderNumber, 'failed', { error: 'Could not verify order amount before capture' });
                return res.status(502).json({ success: false, error: 'Could not verify order amount. Payment not captured.' });
            }

            if (!equalToCent(authorizedValue, serverQuote.amountValue)) {
                console.error(`🚨 AMOUNT MISMATCH for ${orderID}: PayPal=${authorizedValue} quote=${serverQuote.amountValue}. Refusing to capture.`);
                setOrderStatus(orderNumber, 'failed', {
                    error: 'Order amount does not match server price',
                    paypalAmount: authorizedValue,
                    quoteAmount: serverQuote.amountValue,
                });
                return res.status(400).json({
                    success: false,
                    error: 'Order amount does not match the server-calculated price. Payment was not taken.',
                });
            }
            console.log(`✅ Pre-capture reconciliation OK: A$${authorizedValue} == quote A$${serverQuote.amountValue}`);
        }

        const captureUrl = `${PAYPAL_API_BASE}/v2/checkout/orders/${orderID}/capture`;
        const captureResponse = await fetch(captureUrl, {
            method: 'POST',
            headers: { 
                'Authorization': `Bearer ${accessToken}`, 
                'Content-Type': 'application/json', 
            }
        });

        const captureData = await captureResponse.json().catch(async () => ({ 
            error_text: await captureResponse.text() 
        }));

        if (!captureResponse.ok) {
            console.error(`❌ PayPal capture failed: ${captureResponse.status}`, captureData);
            
            const errorMessage = captureData?.details?.[0]?.description || 
                                captureData?.message || 
                                captureData?.error_text || 
                                'Payment capture failed.';
            
            if (captureData.name === 'ORDER_ALREADY_CAPTURED' || 
                (captureData?.details?.[0]?.issue === 'ORDER_ALREADY_CAPTURED')) {
                console.warn(`⚠️ Order ${orderID} already captured`);
                
                markPayPalOrderProcessed(orderID, orderNumber);
                
                return res.status(200).json({ 
                    success: true, 
                    message: 'Order already captured', 
                    paypalStatus: 'COMPLETED', 
                    duplicate: true
                });
            }
            
            setOrderStatus(orderNumber, 'failed', {
                error: errorMessage,
                paypalStatus: captureResponse.status
            });
            
            return res.status(captureResponse.status >= 500 ? 502 : 400).json({ 
                success: false, 
                error: errorMessage 
            });
        }

        console.log(`✅ PayPal order captured: ${orderID}`);

        let finalCaptureStatus = captureData.status;
        let captureId = null;

        if (captureData.purchase_units?.[0]?.payments?.captures?.[0]) {
            finalCaptureStatus = captureData.purchase_units[0].payments.captures[0].status;
            captureId = captureData.purchase_units[0].payments.captures[0].id;
            console.log(`📋 Capture ID: ${captureId}, Status: ${finalCaptureStatus}`);
        }

        if (finalCaptureStatus !== 'COMPLETED' && finalCaptureStatus !== 'PENDING') {
            console.warn(`⚠️ Unexpected capture status: ${finalCaptureStatus}`);
            setOrderStatus(orderNumber, 'failed', {
                error: `Payment status is ${finalCaptureStatus}`,
                paypalCaptureStatus: finalCaptureStatus
            });
            
            return res.status(400).json({ 
                success: false, 
                error: `Payment status is ${finalCaptureStatus}` 
            });
        }

        // ============================================================================
        // SECURE FLOW: belt-and-suspenders — verify the CAPTURED amount equals the
        // quote. (It will, since we reconciled pre-capture, but this catches any
        // PayPal-side surprise before we fulfil.) On mismatch, best-effort refund.
        // ============================================================================
        if (secureFlow) {
            const capturedValue = captureData.purchase_units?.[0]?.payments?.captures?.[0]?.amount?.value;
            if (capturedValue === undefined || !equalToCent(capturedValue, serverQuote.amountValue)) {
                console.error(`🚨 POST-CAPTURE MISMATCH for ${orderID}: captured=${capturedValue} quote=${serverQuote.amountValue}`);
                let refundSucceeded = false;
                let refundErrorDetail = 'no capture ID available to refund';
                if (captureId) {
                    try {
                        const refundResponse = await fetch(`${PAYPAL_API_BASE}/v2/payments/captures/${captureId}/refund`, {
                            method: 'POST',
                            headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
                        });
                        if (refundResponse.ok) {
                            refundSucceeded = true;
                            console.log(`↩️ Refund issued for mismatched capture ${captureId}`);
                        } else {
                            refundErrorDetail = `PayPal refund request failed: ${refundResponse.status} ${await refundResponse.text()}`;
                            console.error('❌ Refund attempt failed:', refundErrorDetail);
                        }
                    } catch (refundErr) {
                        refundErrorDetail = refundErr.message;
                        console.error('❌ Refund attempt failed:', refundErr.message);
                    }
                }
                setOrderStatus(orderNumber, 'failed', {
                    error: refundSucceeded
                        ? 'Captured amount did not match server price; refund issued'
                        : 'Captured amount did not match server price; refund ALSO failed',
                    capturedAmount: capturedValue,
                    quoteAmount: serverQuote.amountValue,
                    refundSucceeded,
                });

                if (refundSucceeded) {
                    await notifyBusiness(
                        `⚠️ PayPal post-capture amount mismatch (order ${orderNumber || orderID})\n\n` +
                        `Captured: ${capturedValue}\nExpected (server quote): ${serverQuote.amountValue}\n\n` +
                        `The charge was refunded automatically - no customer follow-up needed for the payment ` +
                        `itself, but this points at a pricing bug or tampering attempt worth investigating.`
                    );
                } else {
                    await notifyBusiness(
                        `\u{1F6A8}\u{1F6A8} URGENT: PayPal post-capture mismatch AND the auto-refund ALSO failed ` +
                        `(order ${orderNumber || orderID})\n\n` +
                        `Captured: ${capturedValue}\nExpected (server quote): ${serverQuote.amountValue}\n` +
                        `Refund error: ${refundErrorDetail}\n\n` +
                        `The customer has been charged with NO order created and NO refund issued. ` +
                        `Please refund manually via the PayPal dashboard and follow up with the customer.`
                    );
                }

                return res.status(500).json({ success: false, error: refundSucceeded
                    ? 'Payment amount mismatch detected; the charge has been refunded.'
                    : 'Payment amount mismatch detected; automatic refund failed. Please contact support.' });
            }
        }

        // ============================================================================
        // STEP 4: Mark order as processed
        // ============================================================================

        markPayPalOrderProcessed(orderID, orderNumber);
        if (secureFlow) {
            try {
                await quoteStore.markOrderProcessed(orderID, orderNumber);
                await quoteStore.deleteQuote(orderID); // one-time use
            } catch (e) {
                console.error('⚠️ Failed to persist Redis idempotency marker:', e.message);
            }
            // Single-use "save cart for later" link: now that this cart has been
            // paid, invalidate its saved-cart token so the 30-day email link can
            // no longer be used to check out — and re-charge — the same cart.
            // Best-effort: never fail a completed order over this cleanup.
            if (serverQuote && serverQuote.savedCartToken) {
                try {
                    await quoteStore.markSavedCartPurchased(serverQuote.savedCartToken, orderNumber);
                    console.log(`🔒 Saved-cart link consumed after purchase (…${String(serverQuote.savedCartToken).slice(-6)})`);
                } catch (e) {
                    console.error('⚠️ Failed to invalidate saved-cart link:', e.message);
                }
            }
        }

        // ============================================================================
        // STEP 5: Update inventory for all product types
        // ============================================================================
        
        let inventoryResult = { success: true };
        
        // Update website product inventory
        if (websiteProducts && websiteProducts.length > 0) {
            console.log(`📦 Updating inventory for ${websiteProducts.length} website products...`);
            inventoryResult = await updateSwellInventory(websiteProducts, captureId);
            console.log(`✅ Website inventory update result:`, inventoryResult.success);
        }
        
        // NEW: Update Trac 360 inventory
        if (trac360Orders && trac360Orders.length > 0) {
            console.log(`🚜 Processing inventory for ${trac360Orders.length} Trac 360 orders...`);
            
            // Extract Swell product IDs from tractor configurations
            const trac360Products = trac360Orders.flatMap(order => {
                const productIds = order.tractorConfig?.productIds || [];
                return productIds.map(productId => ({
                    id: productId,
                    quantity: 1,  // Each tractor config uses 1 of each component
                    name: `${order.name} - ${productId}`
                }));
            });
            
            if (trac360Products.length > 0) {
                console.log(`📦 Updating inventory for ${trac360Products.length} Trac 360 components...`);
                const trac360InventoryResult = await updateSwellInventory(trac360Products, captureId);
                console.log(`✅ Trac 360 inventory update result:`, trac360InventoryResult.success);
                
                updateOrderStatus(orderNumber, { 
                    trac360InventoryUpdated: trac360InventoryResult.success 
                });
            }
        }

        // NEW: Update Function 360 inventory
        if (function360Orders && function360Orders.length > 0) {
            console.log(`🔧 Processing inventory for ${function360Orders.length} Function 360 orders...`);
            
            // Extract Swell product IDs from configuration
            const function360Products = function360Orders.flatMap(order => {
            const productIds = order.configuration?.swellProductIds || [];
            return productIds.map(productId => ({
                id: productId,
                quantity: 1,
                name: `${order.name} - ${productId}`
            }));
            });
            
            if (function360Products.length > 0) {
            console.log(`📦 Updating inventory for ${function360Products.length} Function 360 components...`);
            const function360InventoryResult = await updateSwellInventory(function360Products, captureId);
            console.log(`✅ Function 360 inventory update result:`, function360InventoryResult.success);
            
            updateOrderStatus(orderNumber, { 
                function360InventoryUpdated: function360InventoryResult.success 
            });
            }
        }

        // TUBE360: intentionally no inventory update - Tube360 does not decrement Swell stock.

        updateOrderStatus(orderNumber, {
            inventoryUpdated: inventoryResult.success
        });

        // Order sheet: one row per order. Started now, awaited just before the
        // response; it never fails the order (a Telegram alert asks for the row
        // to be typed in by hand instead).
        const testOrder = TESTING_MODE || PAYPAL_API_BASE.includes('sandbox');
        const sheetWrite = recordOrderInSheet({
            orderNumber, userDetails, totals, paypalCaptureID: captureId,
            fulfilment: serverQuote && serverQuote.fulfilment === 'pickup' ? 'pickup' : 'delivery',
            websiteProducts, pwaOrders, trac360Orders, function360Orders, tube360Orders,
        }, testOrder);

        // ============================================================================
        // STEP 5.5: Generate invoice PDF for all order types
        // ============================================================================

        // Determine callback URL and local mode early (needed by STEP 5.5 and STEP 6)
        const callbackUrl = getBackendCallbackUrl('/api/send-email');

        // "Pick up from our store": read ONLY from the server quote that
        // create-order priced (no freight was charged). Never from this
        // request's body, so a delivery order can't be relabelled as pickup.
        const fulfilment = serverQuote && serverQuote.fulfilment === 'pickup' ? 'pickup' : 'delivery';
        if (fulfilment === 'pickup') console.log(`🏬 Order ${orderNumber} is a PICKUP order (no freight)`);

        const isLocalMode = callbackUrl.includes('localhost') || callbackUrl.includes('127.0.0.1');

        let invoiceBlobUrl = null;
        // Local mode has no Blob upload: the invoice rides in the email payload.
        let localInvoiceAttachment = null;

        try {
            console.log('📄 Generating invoice PDF for order...');

            // PayPal's actual captured amount (authoritative total)
            const paypalCapturedAmount = parseFloat(
                captureData.purchase_units?.[0]?.payments?.captures?.[0]?.amount?.value ?? '0'
            );

            const today = new Date().toISOString().split('T')[0];

            // Build line items from all order types
            const invoiceLineItems = [
                // Website products
                ...websiteProducts.map(item => ({
                    id: item.id,
                    name: item.name,
                    quantity: item.quantity,
                    unitPrice: item.price,
                    subtotal: item.price * item.quantity,
                })),
                // HOSE360 orders
                ...pwaOrders.map(item => ({
                    id: item.id || 'hose360',
                    name: item.name || 'HOSE360 Custom Order',
                    quantity: 1,
                    unitPrice: item.totalPrice,
                    subtotal: item.totalPrice,
                })),
                // TRAC360 orders
                ...trac360Orders.map(item => ({
                    id: item.id || 'trac360',
                    name: item.name || 'TRAC360 Custom Order',
                    quantity: 1,
                    unitPrice: item.totalPrice,
                    subtotal: item.totalPrice,
                })),
                // FUNCTION360 orders
                ...function360Orders.map(item => ({
                    id: item.id || 'function360',
                    name: item.name || 'FUNCTION360 Custom Order',
                    quantity: 1,
                    unitPrice: item.totalPrice,
                    subtotal: item.totalPrice,
                })),
                // TUBE360 orders
                ...tube360Orders.map(item => ({
                    id: item.id || 'tube360',
                    name: item.name || 'TUBE360 Custom Order',
                    quantity: 1,
                    unitPrice: item.totalPrice,
                    subtotal: item.totalPrice,
                })),
            ];

            const invoiceData = {
                invoiceNumber: `INV-${orderNumber}`,
                invoiceDate: today,
                dueDate: today,
                poNumber: 'N/A',
                paymentTerms: 'Paid',
                discount: 0,
                discountAmount: 0,
                notes: '',
                customer: {
                    name: `${userDetails.firstName} ${userDetails.lastName}`.trim(),
                    company: userDetails.companyName || '',
                    email: userDetails.email,
                    phone: userDetails.phone || '',
                    address: userDetails.address || '',
                    suburb: userDetails.city || '',
                    state: userDetails.state || '',
                    postcode: userDetails.postcode || '',
                },
                shippingAddress: null,
                fulfilment,
                items: invoiceLineItems,
                subtotal: totals.subtotal || 0,
                shippingCharge: totals.shipping || 0,
                gst: totals.gst || 0,
                total: paypalCapturedAmount,
            };

            const invoicePDF = generateInvoicePDF(invoiceData, captureId);
            const invoicePDFBase64 = invoicePDF.output('datauristring');
            const base64Data = invoicePDFBase64.split(',')[1];
            const invoiceBuffer = Buffer.from(base64Data, 'base64');

            if (!isLocalMode) {
                const invoiceBlob = await put(
                    `invoices/INV-${orderNumber}.pdf`,
                    invoiceBuffer,
                    { access: 'public', contentType: 'application/pdf' }
                );
                invoiceBlobUrl = { url: invoiceBlob.url, name: `INV-${orderNumber}.pdf`, filename: `INV-${orderNumber}.pdf`, type: 'invoice' };
                console.log(`✅ Invoice PDF uploaded: ${invoiceBlob.url}`);
            } else {
                localInvoiceAttachment = { name: `INV-${orderNumber}.pdf`, contentBytes: base64Data };
                console.log('📎 LOCAL MODE: Skipping invoice PDF Blob upload, attaching it directly');
            }

        } catch (invoiceError) {
            // Non-fatal: log but don't block order — invoice simply won't attach
            console.error('⚠️ Invoice PDF generation failed (order still processed):', invoiceError);
        }

        // ============================================================================
        // STEP 6: Upload PDFs to Vercel Blob (handles both PWA and Trac 360)
        // ============================================================================
        
        let blobUrls = [];
        
        // Prepend invoice blob if generated
        if (invoiceBlobUrl) {
            blobUrls.push(invoiceBlobUrl);
        }
        
        // NEW: Combine both order types for PDF upload
        const allOrdersWithPDFs = [
            ...pwaOrders,
            ...trac360Orders,
            ...function360Orders,
            ...tube360Orders
        ].filter(order => order.pdfDataUrl);

        console.log('🔍 Orders before Blob upload:', allOrdersWithPDFs.map(o => ({
            type: o.type,
            cartId: o.cartId,
            hasType: !!o.type
        })));

        // callbackUrl and isLocalMode declared in STEP 5.5 above
        
        if (allOrdersWithPDFs.length > 0) {
            if (isLocalMode) {
                // Local mode: Skip Blob upload, PDFs will be attached directly
                console.log(`📎 LOCAL MODE: Skipping Blob upload for ${allOrdersWithPDFs.length} PDF(s)`);
                console.log(`📎 PDFs will be attached directly to emails from base64 data`);
            } else {
                // Production mode: Upload to Vercel Blob
                console.log(`📤 Uploading ${allOrdersWithPDFs.length} PDF(s) to Vercel Blob...`);
                const uploadedBlobs = await uploadPDFsToBlob(allOrdersWithPDFs, orderNumber);
                blobUrls = [...blobUrls, ...uploadedBlobs];
                console.log(`✅ Uploaded ${uploadedBlobs.length} PDF(s) to Blob, total blobs: ${blobUrls.length}`);
            }
        }

        // ============================================================================
        // STEP 7: Push to QStash for background email processing
        // ============================================================================
        
        console.log(`📧 Preparing order ${orderNumber} for QStash...`);
        
        // Keep a small record for the business email's button (90 days) and
        // build its signed link: "Mark ready for pickup" or "Mark despatched".
        // Non-fatal: if this fails the emails still go out, without the button.
        let pickupReadyUrl = '';
        let despatchUrl = '';
        try {
            await quoteStore.savePickupOrder(orderNumber, {
                fulfilment,
                testOrder,
                customerName: `${userDetails.firstName || ''} ${userDetails.lastName || ''}`.trim(),
                customerEmail: userDetails.email || '',
                phone: userDetails.phone || '',
                company: userDetails.companyName || '',
                address: fulfilment === 'pickup' ? '' : [userDetails.address, userDetails.city, `${userDetails.state || ''} ${userDetails.postcode || ''}`.trim()].filter(Boolean).join(', '),
                total: totals.total || 0,
                paypalCaptureID: captureId,
                testingMode: TESTING_MODE,
            });
            if (fulfilment === 'pickup') pickupReadyUrl = buildPickupReadyUrl(orderNumber);
            else despatchUrl = buildDespatchUrl(orderNumber);
            if (!pickupReadyUrl && !despatchUrl) console.warn('⚠️ PICKUP_LINK_SECRET not set: business email will have no button');
        } catch (recordErr) {
            console.error('⚠️ Could not save the order record (emails still sent, no button):', recordErr.message);
        }

        // Generate email templates (updated to include trac360Orders)
        console.log('📧 Generating email templates...');
        const emailTemplates = generateEmailTemplates(
            orderNumber,
            userDetails,
            websiteProducts,
            pwaOrders,
            trac360Orders,
            function360Orders,
            totals,
            captureId,
            TESTING_MODE,
            tube360Orders,
            { fulfilment, pickupReadyUrl, despatchUrl }
        );
        
        console.log('✅ Email templates generated:', {
            hasCustomerEmail: !!emailTemplates.customerEmailContent,
            hasBusinessEmail: !!emailTemplates.businessEmailContent,
            customerLength: emailTemplates.customerEmailContent?.length || 0,
            businessLength: emailTemplates.businessEmailContent?.length || 0
        });

        const sanitizedPwaOrders = isLocalMode 
            ? pwaOrders  // Keep PDFs in local mode
            : pwaOrders.map(({ pdfDataUrl, ...rest }) => rest);  // Strip in production

        const sanitizedTrac360Orders = isLocalMode 
            ? trac360Orders  // Keep PDFs in local mode
            : trac360Orders.map(({ pdfDataUrl, ...rest }) => rest);  // Strip in production

        const sanitizedFunction360Orders = isLocalMode
            ? function360Orders  // Keep PDFs in local mode
            : function360Orders.map(({ pdfDataUrl, ...rest }) => rest);  // Strip in production

        const sanitizedTube360Orders = isLocalMode
            ? tube360Orders  // Keep PDFs in local mode
            : tube360Orders.map(({ pdfDataUrl, ...rest }) => rest);  // Strip in production

        console.log(`📎 PDF sanitization - Local mode: ${isLocalMode}, PDFs ${isLocalMode ? 'KEPT' : 'STRIPPED'}`);
        
        // NEW: Prepare email data with Trac 360 orders
        const emailData = {
            orderNumber,
            paypalCaptureID: captureId,
            userDetails,
            websiteProducts,
            pwaOrders: sanitizedPwaOrders,
            trac360Orders: sanitizedTrac360Orders,
            function360Orders: sanitizedFunction360Orders,
            tube360Orders: sanitizedTube360Orders,
            blobUrls,
            ...(localInvoiceAttachment && { localInvoiceAttachment }),
            totals,
            fulfilment,
            pickupReadyUrl,
            despatchUrl,
            testingMode: TESTING_MODE,
            emailTemplates: emailTemplates
        };

        const payloadSize = JSON.stringify(emailData).length;
        const sizeMB = (payloadSize / 1024 / 1024).toFixed(2);
        console.log(`📊 Email payload size: ${sizeMB}MB (with Blob URLs)`);
        
        console.log(`🔍 QStash will call: ${callbackUrl}`);
        console.log(`📍 Deployment: ${process.env.VERCEL_URL || 'local/custom'}`);

        // ============================================================================
        // 🆕 LOCAL MODE: Bypass QStash and send emails directly
        // ============================================================================

        await sheetWrite;

        if (isLocalMode) {
            console.log('📧 LOCAL MODE: Bypassing QStash, calling send-email directly...');
            
            try {
                // Call our own email API directly
                const emailResponse = await fetch(callbackUrl, {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'x-server-key': process.env.VALID_SERVER_KEY  // ADD THIS LINE
                    },
                    body: JSON.stringify(emailData)  // Use emailData, not emailPayload
                });
                
                if (emailResponse.ok) {
                    const emailResult = await emailResponse.json();
                    console.log('✅ Emails sent successfully in local mode:', emailResult);
                    
                    // Update order status
                    updateOrderStatus(orderNumber, { 
                        emailsSent: true,
                        sentDirectly: true,
                        sentAt: new Date().toISOString()
                    });
                } else {
                    const errorText = await emailResponse.text();
                    console.error('❌ Email sending failed:', errorText);
                    
                    updateOrderStatus(orderNumber, { 
                        emailsSent: false,
                        emailError: errorText
                    });
                }
            } catch (emailError) {
                console.error('❌ Error calling email API:', emailError);
                updateOrderStatus(orderNumber, { 
                    emailsSent: false,
                    emailError: emailError.message
                });
            }
            
            // Mark order as completed
            console.log(`✅ Order ${orderNumber} processed successfully (local mode)`);
            setOrderStatus(orderNumber, 'processing', {
                paymentCaptured: true,
                inventoryUpdated: inventoryResult.success,
                emailsSent: true,
                completedAt: new Date().toISOString()
            });
            
            return res.status(200).json({
                success: true,
                message: 'Payment captured and emails sent directly (local mode).',
                paypalOrderStatus: captureData.status,
                paypalCaptureStatus: finalCaptureStatus,
                paypalCaptureID: captureId,
                orderNumber: orderNumber,
                emailsSent: true,
                localMode: true
            });
            
        } else {
            // Production mode - use QStash as normal
            console.log('🚀 PRODUCTION MODE: Using QStash...');
            
            const qstashResult = await pushToQStash(emailData, callbackUrl);

            if (qstashResult.success) {
                console.log(`✅ Order ${orderNumber} email processing initiated`);
                updateOrderStatus(orderNumber, { 
                    emailsQueued: true,
                    qstashMessageId: qstashResult.messageId,
                    blobUrls: blobUrls.length > 0 ? blobUrls.map(b => b.url) : [],
                    queuedAt: new Date().toISOString()
                });
            } else {
                console.error(`❌ Failed to process order ${orderNumber} emails:`, qstashResult.error);
                updateOrderStatus(orderNumber, {
                    emailsQueued: false,
                    qstashError: qstashResult.error
                });

                // QStash unreachable: run the email route directly once, so the
                // customer still gets an email (Graph or Postmark) and the
                // business still gets its copy (Graph or Telegram). Slower for
                // the customer on this rare path, but nothing is lost.
                try {
                    console.log('📧 QStash failed - calling send-email directly as a fallback...');
                    const directResponse = await fetch(callbackUrl, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'x-server-key': process.env.VALID_SERVER_KEY
                        },
                        body: JSON.stringify(emailData)
                    });
                    const directText = await directResponse.text();
                    console.log(`📧 Direct send-email result: HTTP ${directResponse.status} ${directText.slice(0, 300)}`);
                    updateOrderStatus(orderNumber, { emailsSent: directResponse.ok, sentDirectly: true });
                    if (!directResponse.ok) {
                        await notifyBusiness(
                            `\u{1F6A8} Order ${orderNumber}: email queue (QStash) failed AND the direct email attempt failed.\n\n` +
                            `Customer: ${userDetails.firstName || ''} ${userDetails.lastName || ''} <${userDetails.email || 'no email'}>\n` +
                            `PayPal capture: ${captureId}\nCheck the PayPal dashboard and contact the customer.`
                        );
                    }
                } catch (directError) {
                    console.error('❌ Direct send-email fallback failed:', directError.message);
                    await notifyBusiness(
                        `\u{1F6A8} Order ${orderNumber}: email queue (QStash) failed and the direct email attempt errored (${directError.message}).\n\n` +
                        `Customer: ${userDetails.firstName || ''} ${userDetails.lastName || ''} <${userDetails.email || 'no email'}>\n` +
                        `PayPal capture: ${captureId}\nCheck the PayPal dashboard and contact the customer.`
                    );
                }
            }
            
            // Mark as completed
            console.log(`✅ Order ${orderNumber} processed successfully`);
            setOrderStatus(orderNumber, 'processing', {
                paymentCaptured: true,
                inventoryUpdated: inventoryResult.success,
                emailsQueued: qstashResult.success,
                completedAt: new Date().toISOString()
            });

            console.log(`✅ Returning success response for ${orderNumber}`);
            return res.status(200).json({
                success: true,
                message: 'Payment captured and order queued for email processing via QStash.',
                paypalOrderStatus: captureData.status,
                paypalCaptureStatus: finalCaptureStatus,
                paypalCaptureID: captureId,
                orderNumber: orderNumber,
                emailsQueued: qstashResult.success
            });
        }

    } catch (error) {
        console.error(`❌ Unhandled error for order ${orderID}:`, error);

        if (orderNumber) {
            setOrderStatus(orderNumber, 'failed', {
                error: error.message,
                failedAt: new Date().toISOString()
            });
        }

        await notifyBusiness(
            `\u{1F6A8} Unhandled error during PayPal capture (order ${orderNumber || orderID || 'unknown'})\n\n` +
            `${error.message || 'Internal server error'}\n\n` +
            `This is the catch-all for anything unexpected in the capture flow - check Vercel logs for the ` +
            `full stack trace. The customer may or may not have been charged; verify in the PayPal dashboard.`
        );

        return res.status(500).json({
            success: false,
            error: error.message || 'Internal server error'
        });
    }
}

export const config = {
    api: {
        bodyParser: {
            sizeLimit: '10mb',
        },
    },
};