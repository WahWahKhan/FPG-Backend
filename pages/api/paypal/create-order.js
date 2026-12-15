// pages/api/paypal/create-order.js
// ============================================================================
// SERVER-AUTHORITY create-order (price tampering fix).
// ============================================================================
// The browser sends ONLY price-less identifiers/configurator selections. This
// endpoint recomputes every price from trusted data (Swell + server-held rule
// tables), creates the PayPal order for ITS OWN total, and persists that total
// as a "quote" in Upstash Redis keyed by the PayPal orderID. capture-order then
// reconciles PayPal's amount against this quote before banking anything.
//
// The legacy behaviour (trusting a client `amount`) has been REMOVED — that was
// the vulnerability. Requests must use the new { items } contract.
// ============================================================================

import fetch from 'node-fetch';
import { priceCart, totalsFromLines, normalizeFulfilment, PricingError } from '../../../lib/pricing';
import { resolveDevPricing } from '../../../lib/pricing/dev-pricing';
import * as quoteStore from '../../../lib/quote-store';
import { applyPayPalCors, resolvePayPalCredentials } from '../../../lib/paypal/env';

// --- PayPal environment selection ---
// Resolved once at module load (fixed for the life of a serverless instance,
// same as before) via the shared resolver so create-order/capture-order can
// never disagree about which PayPal app owns a given order.
const { clientId: PAYPAL_CLIENT_ID, clientSecret: PAYPAL_CLIENT_SECRET, apiBase: PAYPAL_API_BASE } = resolvePayPalCredentials();

// --- Saved-cart price-hold helpers (slice-2) ---
const PRICE_HOLD_MS = 7 * 24 * 60 * 60 * 1000; // honour the saved price for 7 days

// Deterministic signature of a price-less item list, so we can verify the cart
// being checked out is exactly the one that was saved (order/key-order agnostic).
function stableStringify(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
function itemsSignature(items) {
    const arr = Array.isArray(items) ? items : [];
    return JSON.stringify(arr.map(stableStringify).sort());
}

// PayPal access tokens last hours. Reuse one per warm serverless instance instead of logging in on
// every checkout click (saves ~0.5-1s). Kept in memory only; refreshed 2 minutes before expiry, and
// dropped if PayPal ever rejects it (see the 401 retry in the handler).
let cachedToken = null; // { token, expiresAt, key }
function tokenCacheKey() { return `${PAYPAL_API_BASE}|${PAYPAL_CLIENT_ID}`; }
async function getPayPalAccessToken() {
    const now = Date.now();
    if (cachedToken && cachedToken.key === tokenCacheKey() && cachedToken.expiresAt > now) {
        return cachedToken.token;
    }
    const { token, expiresInSec } = await fetchPayPalAccessToken();
    cachedToken = { token, key: tokenCacheKey(), expiresAt: now + Math.max(0, (expiresInSec || 0) - 120) * 1000 };
    return token;
}

async function fetchPayPalAccessToken() {
    const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64');
    const url = `${PAYPAL_API_BASE}/v1/oauth2/token`;
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
    });
    const responseText = await response.text();
    let data;
    try {
        data = JSON.parse(responseText);
    } catch (parseError) {
        throw new Error(`Non-JSON response from PayPal: ${responseText}`);
    }
    if (!response.ok) {
        throw new Error(`Failed to get PayPal access token. Status: ${response.status}, Message: ${data.error_description || data.error || 'Unknown error'}`);
    }
    if (!data.access_token) {
        throw new Error('PayPal response missing access token');
    }
    return { token: data.access_token, expiresInSec: Number(data.expires_in) || 0 };
}

export default async function handler(req, res) {
    // --- CORS (shared allowlist, see lib/paypal/env.js) ---
    if (applyPayPalCors(req, res, { methods: ['GET', 'POST'], optionsStatus: 204 })) return;
    if (req.method !== 'POST') {
        res.setHeader('Allow', ['POST', 'OPTIONS']);
        return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
    }

    console.log('Received request to /api/paypal/create-order (server-authority)');

    const { items, shipping, devMode, orderNumber, savedCartToken } = req.body || {};
    // "Pick up from our store" (no freight) or delivery. Stored in the quote
    // below; capture-order reads it ONLY from there, never from its own request.
    const fulfilment = normalizeFulfilment(req.body && req.body.fulfilment);

    // Reject the legacy client-priced contract outright — this closes the hole.
    if (!Array.isArray(items)) {
        if (req.body && req.body.amount !== undefined) {
            return res.status(400).json({
                error: 'This endpoint no longer accepts a client-supplied amount. Send the price-less { items } contract; the server computes the price.',
            });
        }
        return res.status(400).json({ error: 'Missing required "items" array.' });
    }

    // The quote MUST be persisted for capture-time reconciliation. If Redis is
    // not configured, fail closed rather than fall back to an unverifiable order.
    if (!quoteStore.isConfigured()) {
        console.error('❌ Quote store (Upstash Redis) not configured — cannot create a verifiable order.');
        return res.status(503).json({ error: 'Checkout temporarily unavailable (pricing store not configured).' });
    }

    if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
        console.error('❌ Missing PayPal credentials');
        return res.status(500).json({ error: 'PayPal configuration error' });
    }

    try {
        // Start the PayPal login now so it runs in parallel with pricing (it is needed in step 3).
        // The no-op catch only prevents an "unhandled rejection" if pricing throws first; the real
        // error still surfaces when step 3 awaits it.
        const accessTokenPromise = getPayPalAccessToken();
        accessTokenPromise.catch(() => {});

        // --- 1. Recompute every price from trusted data. ---
        const currentPricing = await priceCart(items, { fulfilment });
        console.log(`🧾 Server-computed total: A$${currentPricing.amountValue} (subtotal ${currentPricing.subtotal}, gst ${currentPricing.gst})`);

        // --- 1b. Saved-cart 7-day price hold (slice-2). ---------------------
        // If this checkout was resumed from a "save cart for later" link, honour
        // the price quoted when it was saved — but ONLY if the token is valid,
        // within 7 days, and the cart is byte-for-byte unchanged. We charge the
        // LOWER of held vs current (never overcharge; pass on any price drop).
        // Everything is verified server-side against our own stored quote, so a
        // tampered/forged token can never lower the price.
        let pricing = currentPricing;
        let priceHoldApplied = false;
        if (savedCartToken) {
            try {
                const saved = await quoteStore.getSavedCart(savedCartToken);
                if (saved && saved.quote && saved.quote.amountValue && saved.savedAt) {
                    const within7d = (Date.now() - new Date(saved.savedAt).getTime()) <= PRICE_HOLD_MS;
                    const unchanged = itemsSignature(saved.serverItems) === itemsSignature(items);
                    // The hold covers ITEM prices only. Re-total the held lines for
                    // the delivery method chosen now, so a cart saved with delivery
                    // and paid as pickup (or the other way round) is never charged
                    // the wrong freight.
                    const held = Array.isArray(saved.quote.lines) && saved.quote.lines.length > 0
                        ? totalsFromLines(saved.quote.lines, fulfilment)
                        : null;
                    if (within7d && unchanged && held) {
                        const heldIsLower = parseFloat(held.amountValue) <= parseFloat(currentPricing.amountValue);
                        pricing = heldIsLower ? held : currentPricing;
                        priceHoldApplied = true;
                        console.log(`🔒 Price hold applied (${fulfilment}): held A$${held.amountValue}, current A$${currentPricing.amountValue} → charging A$${pricing.amountValue}`);
                    } else {
                        console.log(`ℹ️ Price hold NOT applied (within7d=${within7d}, cartUnchanged=${unchanged}); using current price.`);
                    }
                }
            } catch (holdErr) {
                console.warn('⚠️ Price-hold lookup failed; using current price:', holdErr.message);
            }
        }

        // --- 2. Server-gated developer/test pricing (never client-forced). ---
        const dev = resolveDevPricing(devMode);
        const chargeValue = dev.active ? dev.amountValue : pricing.amountValue;
        if (dev.active) {
            console.log(`🔧 Server-gated test pricing applied: charging A$${chargeValue} (real total A$${pricing.amountValue})`);
        } else if (devMode && devMode.requested) {
            console.warn(`⚠️ Developer pricing requested but not honoured (${dev.reason || 'no'}). Charging full price.`);
        }

        // --- 3. Create the PayPal order for the SERVER amount. ---
        let accessToken = await accessTokenPromise;
        const orderPayload = {
            intent: 'CAPTURE',
            purchase_units: [{
                amount: { currency_code: pricing.currency, value: chargeValue },
                description: dev.active
                    ? `FluidPower Order - SERVER TEST - A$${chargeValue}`
                    : `FluidPower Group Order - A$${chargeValue}`,
            }],
            application_context: {
                brand_name: 'FluidPower Group',
                shipping_preference: 'NO_SHIPPING',
                user_action: 'PAY_NOW',
                landing_page: 'BILLING',
            },
        };

        const requestId = `fpg-${Date.now()}`;
        const createOrderCall = (token) => fetch(`${PAYPAL_API_BASE}/v2/checkout/orders`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json',
                'PayPal-Request-Id': requestId, // same id on retry, so PayPal can never create two orders
            },
            body: JSON.stringify(orderPayload),
        });
        let response = await createOrderCall(accessToken);
        if (response.status === 401) {
            // Cached token was rejected (revoked/expired early): log in fresh and try once more.
            console.warn('⚠️ PayPal rejected the cached token; refreshing and retrying once.');
            cachedToken = null;
            accessToken = await getPayPalAccessToken();
            response = await createOrderCall(accessToken);
        }

        const responseText = await response.text();
        let responseData;
        try {
            responseData = JSON.parse(responseText);
        } catch (parseError) {
            throw new Error(`Non-JSON response from PayPal Create Order: ${responseText}`);
        }
        if (!response.ok) {
            const errorMessage = responseData?.details?.[0]?.description || responseData?.message || `PayPal error: ${response.status}`;
            throw new Error(errorMessage);
        }

        const orderID = responseData.id;
        console.log('✅ PayPal order created:', orderID);

        // --- 4. Persist the quote (the authoritative record for capture). ---
        await quoteStore.saveQuote(orderID, {
            amountValue: chargeValue,        // what PayPal will be asked to capture
            currency: pricing.currency,
            devApplied: dev.active,
            priceHoldApplied,
            realAmountValue: pricing.amountValue,
            fulfilment,
            pricing: {
                subtotal: pricing.subtotal,
                shipping: pricing.shipping,
                gst: pricing.gst,
                total: pricing.total,
                lines: pricing.lines,
            },
            shippingAddress: fulfilment === 'pickup' ? null : (shipping || null),
            internalOrderNumber: orderNumber || null,
            // Carried so capture-order can single-use-invalidate the saved-cart
            // link once this order is successfully paid (prevents re-paying the
            // same cart via the 30-day email link).
            savedCartToken: savedCartToken || null,
            createdAt: new Date().toISOString(),
        });

        // --- 5. Return the orderID + amount + breakdown for display. ---
        return res.status(200).json({
            orderID,
            id: orderID, // legacy alias
            status: responseData.status,
            amount: { currency: pricing.currency, value: chargeValue },
            breakdown: {
                currency: pricing.currency,
                fulfilment,
                subtotal: pricing.subtotal,
                shipping: pricing.shipping,
                gst: pricing.gst,
                total: pricing.total,
                lines: pricing.lines.map((l) => ({ cartId: l.cartId, kind: l.kind, amount: l.amount, name: l.name })),
            },
        });

    } catch (error) {
        if (error instanceof PricingError) {
            console.error('❌ Pricing rejected order:', error.message, error.details || '');
            return res.status(400).json({ error: `Could not price your order: ${error.message}` });
        }
        console.error('Error in /api/paypal/create-order:', error);
        return res.status(500).json({
            error: error.message || 'Internal server error creating order.',
            timestamp: new Date().toISOString(),
        });
    }
}
