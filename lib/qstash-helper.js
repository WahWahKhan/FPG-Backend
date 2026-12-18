// lib/qstash-helper.js
// QStash integration for background email processing

import { COMPANY_INFO } from './invoice/invoice-config';

const QSTASH_TOKEN = process.env.QSTASH_TOKEN;

/**
 * Push order to QStash for background email processing
 * @param {Object} orderData - Complete order data
 * @param {string} callbackUrl - Your /api/send-email endpoint URL
 * @returns {Promise<Object>} QStash response
 */
export async function pushToQStash(orderData, callbackUrl) {
    if (!QSTASH_TOKEN) {
        // Returned, not thrown: the payment is already captured at this point,
        // and capture-order falls back to calling send-email directly.
        console.error('[WARN] QSTASH_TOKEN environment variable not set');
        return { success: false, error: 'QSTASH_TOKEN environment variable not set' };
    }

    try {
        if (!callbackUrl.startsWith('http://') && !callbackUrl.startsWith('https://')) {
            callbackUrl = `https://${callbackUrl}`;
        }

        // Derived from callbackUrl's own origin rather than a separate env var -
        // callbackUrl is already resolved (VERCEL_URL / API_BASE_URL / prod
        // fallback) by the caller, so this never needs the backend to know its
        // own URL a second way. Fires once QStash exhausts all 3 retries above -
        // see [[fpg-email-failure-alerting]] for why this exists and what it does.
        const failureCallbackUrl = `${new URL(callbackUrl).origin}/api/alerts/email-failure`;

        const response = await fetch(`https://qstash.upstash.io/v2/publish/${callbackUrl}`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${QSTASH_TOKEN}`,
                'Content-Type': 'application/json',
                'Upstash-Forward-x-server-key': process.env.VALID_SERVER_KEY,
                'Upstash-Retries': '3',
                'Upstash-Failure-Callback': failureCallbackUrl,
                'Upstash-Failure-Callback-Forward-x-server-key': process.env.VALID_SERVER_KEY,
            },
            body: JSON.stringify(orderData)
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`QStash push failed: ${error}`);
        }

        const result = await response.json();
        console.log(`[OK] Order ${orderData.orderNumber} pushed to QStash. Message ID: ${result.messageId}`);
        
        return {
            success: true,
            messageId: result.messageId
        };

    } catch (error) {
        console.error('[WARN] Failed to push to QStash:', error);
        return {
            success: false,
            error: error.message
        };
    }
}

/**
 * Generate email templates for customer and business
 * NOW SUPPORTS: Website Products, PWA Orders, and Trac 360 Orders
 */
// ============================================================================
// PICKUP ("Pick up from our store") helpers. Address and hours come from
// COMPANY_INFO in lib/invoice/invoice-config.ts (one source for emails + PDFs).
// ============================================================================
export function pickupAddressLines() {
    const a = COMPANY_INFO.address;
    return [COMPANY_INFO.name, a.street, `${a.suburb} ${a.state} ${a.postcode}`];
}

export function pickupLocationHtml(accent = '#e74c3c') {
    const p = COMPANY_INFO.pickup;
    return `
                    <div style="margin-top: 30px;">
                        <h3 style="color: ${accent}; font-size: 18px; margin-bottom: 10px;">Pick Up From Our Store</h3>
                        <div style="background-color: #f8f9fa; padding: 15px; border-radius: 8px;">
                            ${pickupAddressLines().map((l) => `<p style="margin: 5px 0; color: #333333;">${l}</p>`).join('')}
                            <p style="margin: 12px 0 5px 0; color: #333333;"><strong>Opening hours</strong></p>
                            ${p.hours.map((h) => `<p style="margin: 3px 0; color: #333333;">${h.days}: ${h.time}</p>`).join('')}
                            <p style="margin: 12px 0 0 0; color: #333333;">Phone: ${COMPANY_INFO.phone}</p>
                        </div>
                    </div>`;
}

/**
 * Customer email sent when staff press "Mark ready for pickup"
 * (pages/api/orders/ready-for-pickup.js).
 */
export function generatePickupReadyEmailTemplate({ orderNumber, customerName, testingMode }) {
    const first = String(customerName || '').trim().split(' ')[0] || 'there';
    const esc = (v) => String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const subject = `Your order #${orderNumber} is ready for pickup`;
    const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Ready for pickup</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #111111; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ECB444; margin: 0; font-size: 26px;">Your order is ready for pickup</h1>
                </div>
                <div style="padding: 30px 20px;">
                    <p style="font-size: 16px; color: #333333;">Hi ${esc(first)},</p>
                    <p style="font-size: 16px; color: #333333;">Good news: your order is packed and ready to collect from our store.</p>
                    <div style="background-color: #fff8e6; border-left: 4px solid #ECB444; padding: 15px; margin: 20px 0;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Order Number:</strong> #${esc(orderNumber)}</p>
                        <p style="margin: 5px 0; color: #333333;">Please bring this order number or your order confirmation email when you collect.</p>
                    </div>
                    ${pickupLocationHtml('#111111')}
                    <div style="margin-top: 30px; text-align: center; color: #666666; font-size: 14px;">
                        <p>Questions? Call ${COMPANY_INFO.phone} or email ${COMPANY_INFO.email}</p>
                    </div>
                </div>
                <div style="background-color: #333333; color: #ffffff; padding: 20px; text-align: center; font-size: 12px;">
                    <p style="margin: 0;">&copy; ${new Date().getFullYear()} FluidPower Group. All rights reserved.</p>
                    ${testingMode ? '<p style="margin: 10px 0 0 0; color: #ffc107;">&#x26A0;&#xFE0F; TEST MODE - This is a test order</p>' : ''}
                </div>
            </div>
        </body>
        </html>
    `;
    return { subject, html };
}

/**
 * Customer email sent when staff submit "Mark despatched"
 * (pages/api/orders/despatch.js). trackingPage is '' for other couriers.
 */
export function generateDespatchEmailTemplate({
    orderNumber, customerName, address, despatchDate, courier, trackingNumbers, trackingPage, message, testingMode,
}) {
    const first = String(customerName || '').trim().split(' ')[0] || 'there';
    const esc = (v) => String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const [y, m, d] = String(despatchDate).split('-').map(Number);
    const dateText = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const subject = `Your order #${orderNumber} has been despatched`;
    const numbers = trackingNumbers.map((n) => (trackingPage
        ? `<p style="margin: 8px 0; font-size: 16px;"><strong>${esc(n)}</strong> &nbsp; <a href="${trackingPage}${encodeURIComponent(n)}" style="color: #b45309; font-weight: bold;">Track this parcel</a></p>`
        : `<p style="margin: 8px 0; font-size: 16px;"><strong>${esc(n)}</strong></p>`)).join('');
    const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Order despatched</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #111111; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ECB444; margin: 0; font-size: 26px;">Your order is on its way</h1>
                </div>
                <div style="padding: 30px 20px;">
                    <p style="font-size: 16px; color: #333333;">Hi ${esc(first)},</p>
                    <p style="font-size: 16px; color: #333333;">Good news: your order #${esc(orderNumber)} has been despatched.</p>
                    <div style="background-color: #fff8e6; border-left: 4px solid #ECB444; padding: 15px; margin: 20px 0; color: #333333;">
                        <p style="margin: 5px 0;"><strong>Date despatched:</strong> ${dateText}</p>
                        <p style="margin: 5px 0;"><strong>Courier:</strong> ${esc(courier)}</p>
                        <p style="margin: 14px 0 4px 0;"><strong>Tracking number${trackingNumbers.length > 1 ? 's' : ''} (${esc(courier)}):</strong></p>
                        ${numbers}
                        <p style="margin: 10px 0 0 0; font-size: 13px; color: #666666;">Tracking can take a few hours to show after despatch.</p>
                    </div>
                    ${address ? `<p style="color: #333333;"><strong>Delivering to:</strong> ${esc(address)}</p>` : ''}
                    ${message ? `<p style="color: #333333; white-space: pre-line;">${esc(message)}</p>` : ''}
                    <div style="margin-top: 30px; text-align: center; color: #666666; font-size: 14px;">
                        <p>Questions? Call ${COMPANY_INFO.phone} or email ${COMPANY_INFO.email}</p>
                    </div>
                </div>
                <div style="background-color: #333333; color: #ffffff; padding: 20px; text-align: center; font-size: 12px;">
                    <p style="margin: 0;">&copy; ${new Date().getFullYear()} FluidPower Group. All rights reserved.</p>
                    ${testingMode ? '<p style="margin: 10px 0 0 0; color: #ffc107;">&#x26A0;&#xFE0F; TEST MODE - This is a test order</p>' : ''}
                </div>
            </div>
        </body>
        </html>
    `;
    return { subject, html };
}

export function generateEmailTemplates(
    orderNumber,
    userDetails,
    websiteProducts,
    pwaOrders,
    trac360Orders = [],
    function360Orders = [],
    totals,
    paypalCaptureID,
    TESTING_MODE,
    tube360Orders = [],
    options = {}
) {
    // "Pick up from our store" orders (options.fulfilment === 'pickup', taken
    // from the server quote in capture-order.js): no freight, no delivery
    // address, and the business email carries the signed "Mark ready for
    // pickup" button (options.pickupReadyUrl; absent if PICKUP_LINK_SECRET is
    // not set).
    const isPickup = options.fulfilment === 'pickup';
    const pickupReadyUrl = options.pickupReadyUrl || '';
    // Delivery orders get the signed "Mark despatched" button instead.
    const despatchUrl = options.despatchUrl || '';
    const currentDate = new Date().toLocaleDateString('en-AU', { 
        year: 'numeric', 
        month: 'long', 
        day: 'numeric',
        timeZone: 'Australia/Melbourne' 
    });

    const businessEmailDisplay = TESTING_MODE 
        ? process.env.BUSINESS_EMAIL_TEST || 'info@agcomponents.com.au'
        : process.env.BUSINESS_EMAIL;

    // ============================================================================
    // CUSTOMER EMAIL TEMPLATE
    // ============================================================================
    const customerEmailContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Order Confirmation</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #e74c3c; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 28px;">Thank You for Your Order!</h1>
                </div>
                <div style="padding: 30px 20px;">
                    <p style="font-size: 16px; color: #333333; margin-bottom: 20px;">
                        Hi ${userDetails.firstName} ${userDetails.lastName},
                    </p>
                    <p style="font-size: 16px; color: #333333; margin-bottom: 20px;">
                        We've received your order and will begin processing it right away. Here are your order details:
                    </p>
                    <div style="background-color: #f8f9fa; border-left: 4px solid #e74c3c; padding: 15px; margin: 20px 0;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Order Number:</strong> #${orderNumber}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Order Date:</strong> ${currentDate}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>PayPal Transaction ID:</strong> ${paypalCaptureID}</p>
                    </div>
                    
                    ${websiteProducts.length > 0 ? `
                    <h2 style="color: #e74c3c; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e74c3c; padding-bottom: 10px;">
                        Website Products
                    </h2>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <thead>
                            <tr style="background-color: #f8f9fa;">
                                <th style="padding: 12px; text-align: left; border-bottom: 2px solid #dee2e6;">Product</th>
                                <th style="padding: 12px; text-align: center; border-bottom: 2px solid #dee2e6;">Qty</th>
                                <th style="padding: 12px; text-align: right; border-bottom: 2px solid #dee2e6;">Price</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${websiteProducts.map(product => `
                                <tr>
                                    <td style="padding: 12px; border-bottom: 1px solid #dee2e6;">
                                        ${product.image ? `<img src="${product.image}" alt="${product.name}" style="width: 50px; height: 50px; object-fit: cover; margin-right: 10px; vertical-align: middle; border-radius: 4px;">` : ''}
                                        <span style="vertical-align: middle;"><strong>${product.name}<strong></span>
                                    </td>
                                    <td style="padding: 12px; text-align: center; border-bottom: 1px solid #dee2e6;">${product.quantity}</td>
                                    <td style="padding: 12px; text-align: right; border-bottom: 1px solid #dee2e6;">$${(product.price * product.quantity).toFixed(2)}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    ` : ''}
                    
                    ${pwaOrders.length > 0 ? `
                    <h2 style="color: #e74c3c; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e74c3c; padding-bottom: 10px;">
                        Custom Hose Assemblies
                    </h2>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <thead>
                            <tr style="background-color: #f8f9fa;">
                                <th style="padding: 12px; text-align: left; border-bottom: 2px solid #dee2e6;">Assembly</th>
                                <th style="padding: 12px; text-align: center; border-bottom: 2px solid #dee2e6;">Qty</th>
                                <th style="padding: 12px; text-align: right; border-bottom: 2px solid #dee2e6;">Price</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${pwaOrders.map(order => `
                                <tr>
                                    <td style="padding: 12px; border-bottom: 1px solid #dee2e6;">
                                        <img src="${order.image || 'https://cdn.swell.store/fluidpowergroup/6959b1f1b8c9d700121d9651/b54c1b05d3da6917392f6c4a7b34ec33/Hose360.png'}" alt="${order.name}" style="width: 50px; height: 50px; object-fit: contain; margin-right: 10px; vertical-align: middle; border-radius: 4px;">
                                        <span style="vertical-align: middle;"><strong>${order.name}</strong></span>
                                    </td>
                                    <td style="padding: 12px; text-align: center; border-bottom: 1px solid #dee2e6;">${order.quantity}</td>
                                    <td style="padding: 12px; text-align: right; border-bottom: 1px solid #dee2e6;">$${order.totalPrice.toFixed(2)}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    <p style="font-size: 14px; color: #666; margin-top: 10px;">
                        &#x1F4CE; Detailed specifications for your custom hose assemblies are attached to this email as PDF files.
                    </p>
                    ` : ''}
                    
                    ${trac360Orders && trac360Orders.length > 0 ? `
                    <h2 style="color: #e74c3c; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e74c3c; padding-bottom: 10px;">
                        Custom Tractor Configurations
                    </h2>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <thead>
                            <tr style="background-color: #f8f9fa;">
                                <th style="padding: 12px; text-align: left; border-bottom: 2px solid #dee2e6;">Configuration</th>
                                <th style="padding: 12px; text-align: center; border-bottom: 2px solid #dee2e6;">Model</th>
                                <th style="padding: 12px; text-align: right; border-bottom: 2px solid #dee2e6;">Price</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${trac360Orders.map(order => `
                                <tr>
                                    <td style="padding: 12px; border-bottom: 1px solid #dee2e6;">
                                        <img src="https://cdn.swell.store/fluidpowergroup/6954d8e3e8ab550012cbca57/8b530e036be3f21dcda1add5c7e592db/Trac360_Cart.png" alt="${order.name}" style="width: 50px; height: 50px; object-fit: contain; margin-right: 10px; vertical-align: middle; border-radius: 4px;">
                                        <div style="display: inline-block; vertical-align: middle;">
                                            <strong style="display: block;">${order.name}</strong>
                                            <small style="color: #666; display: block; margin-top: 4px;">
                                                ${order.tractorConfig?.driveType || ''} &#x2022; ${order.tractorConfig?.cabinType || ''}
                                            </small>
                                        </div>
                                    </td>
                                    <td style="padding: 12px; text-align: center; border-bottom: 1px solid #dee2e6;">
                                        ${order.tractorConfig?.modelNumber || 'N/A'}
                                    </td>
                                    <td style="padding: 12px; text-align: right; border-bottom: 1px solid #dee2e6;">
                                        $${order.totalPrice.toFixed(2)}
                                    </td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    <p style="font-size: 14px; color: #666; margin-top: 10px;">
                        &#x1F4CE; Detailed tractor configurations are attached to this email as PDF files.
                    </p>
                    ` : ''}

                    ${function360Orders && function360Orders.length > 0 ? `
                        <h2 style="color: #e74c3c; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e74c3c; padding-bottom: 10px;">
                          Custom Hydraulic Function Kits
                        </h2>
                        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                          <thead>
                            <tr style="background-color: #f8f9fa;">
                              <th style="padding: 12px; text-align: left; border-bottom: 2px solid #dee2e6;">Configuration</th>
                              <th style="padding: 12px; text-align: center; border-bottom: 2px solid #dee2e6;">Components</th>
                              <th style="padding: 12px; text-align: right; border-bottom: 2px solid #dee2e6;">Price</th>
                            </tr>
                          </thead>
                          <tbody>
                            ${function360Orders.map(order => `
                              <tr>
                                <td style="padding: 12px; border-bottom: 1px solid #dee2e6;">
                                  <img src="https://cdn.swell.store/fluidpowergroup/6957bb3c051b2b001230beb7/64c31c423d0e72f488e9f09c3bd687a2/Function360.png" alt="${order.name}" style="width: 50px; height: 50px; object-fit: contain; margin-right: 10px; vertical-align: middle; border-radius: 4px;">
                                  <div style="display: inline-block; vertical-align: middle;">
                                    <strong style="display: block;">${order.name}</strong>
                                    <small style="color: #666; display: block; margin-top: 4px;">
                                      ${order.configuration?.equipment?.functionType?.replace(/_/g, ' ')?.toUpperCase() || 'Custom Kit'}
                                    </small>
                                  </div>
                                </td>
                                <td style="padding: 12px; text-align: center; border-bottom: 1px solid #dee2e6;">
                                  ${Object.values(order.configuration?.selectedComponents || {}).filter(Boolean).length}
                                </td>
                                <td style="padding: 12px; text-align: right; border-bottom: 1px solid #dee2e6;">
                                  $${order.totalPrice.toFixed(2)}
                                </td>
                              </tr>
                            `).join('')}
                          </tbody>
                        </table>
                        <p style="font-size: 14px; color: #666; margin-top: 10px;">
                          &#x1F4CE; Detailed hydraulic kit configurations are attached to this email as PDF files.
                        </p>
                        ` : ''}

                    ${tube360Orders && tube360Orders.length > 0 ? `
                        <h2 style="color: #e74c3c; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e74c3c; padding-bottom: 10px;">
                          Custom Bent Tubes
                        </h2>
                        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                          <thead>
                            <tr style="background-color: #f8f9fa;">
                              <th style="padding: 12px; text-align: left; border-bottom: 2px solid #dee2e6;">Tube</th>
                              <th style="padding: 12px; text-align: left; border-bottom: 2px solid #dee2e6;">Details</th>
                              <th style="padding: 12px; text-align: right; border-bottom: 2px solid #dee2e6;">Price</th>
                            </tr>
                          </thead>
                          <tbody>
                            ${tube360Orders.map(order => `
                              <tr>
                                <td style="padding: 12px; border-bottom: 1px solid #dee2e6;">
                                  <img src="https://www.fluidpowergroup.com.au/Tube360.png" alt="${order.name}" style="width: 50px; height: 50px; object-fit: contain; margin-right: 10px; vertical-align: middle; border-radius: 4px;">
                                  <span style="vertical-align: middle;"><strong>${order.name}</strong></span>
                                </td>
                                <td style="padding: 12px; border-bottom: 1px solid #dee2e6;">
                                  ${tube360SpecSummary(order.configuration)}
                                </td>
                                <td style="padding: 12px; text-align: right; border-bottom: 1px solid #dee2e6;">
                                  $${order.totalPrice.toFixed(2)}
                                </td>
                              </tr>
                            `).join('')}
                          </tbody>
                        </table>
                        <p style="font-size: 14px; color: #666; margin-top: 10px;">
                          &#x1F4CE; Detailed tube specifications are attached to this email as PDF files.
                        </p>
                        ` : ''}

                    <div style="background-color: #f8f9fa; padding: 20px; border-radius: 8px; margin-top: 30px;">
                        <table style="width: 100%; border-collapse: collapse;">
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">Subtotal:</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.subtotal.toFixed(2)}</td>
                            </tr>
                            ${totals.discount > 0 ? `
                            <tr>
                                <td style="padding: 8px 0; color: #28a745;">Discount:</td>
                                <td style="padding: 8px 0; text-align: right; color: #28a745;">-$${totals.discount.toFixed(2)}</td>
                            </tr>
                            ` : ''}
                            ${isPickup ? `
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">Shipping:</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">Store Pickup (Free)</td>
                            </tr>
                            ` : totals.shipping > 0 ? `
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">Shipping:</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.shipping.toFixed(2)}</td>
                            </tr>
                            ` : ''}
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">GST (10%):</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.gst.toFixed(2)}</td>
                            </tr>
                            <tr style="border-top: 2px solid #dee2e6;">
                                <td style="padding: 12px 0; font-size: 18px; font-weight: bold; color: #e74c3c;">Total:</td>
                                <td style="padding: 12px 0; text-align: right; font-size: 18px; font-weight: bold; color: #e74c3c;">$${totals.total.toFixed(2)}</td>
                            </tr>
                        </table>
                    </div>
                    
                    ${isPickup ? pickupLocationHtml('#e74c3c') : `
                    <div style="margin-top: 30px;">
                        <h3 style="color: #e74c3c; font-size: 18px; margin-bottom: 10px;">Shipping Address</h3>
                        <div style="background-color: #f8f9fa; padding: 15px; border-radius: 8px;">
                            <p style="margin: 5px 0; color: #333333;">${userDetails.firstName} ${userDetails.lastName}</p>
                            ${userDetails.companyName ? `<p style="margin: 5px 0; color: #333333;">${userDetails.companyName}</p>` : ''}
                            <p style="margin: 5px 0; color: #333333;">${userDetails.address}</p>
                            <p style="margin: 5px 0; color: #333333;">${userDetails.city}, ${userDetails.state} ${userDetails.postcode}</p>
                            <p style="margin: 5px 0; color: #333333;">${userDetails.country}</p>
                        </div>
                    </div>
                    `}

                    <div style="margin-top: 30px; padding: 20px; background-color: #e8f4f8; border-radius: 8px;">
                        <h3 style="color: #e74c3c; font-size: 18px; margin-top: 0;">What's Next?</h3>
                        <ul style="color: #333333; line-height: 1.8; margin: 10px 0; padding-left: 20px;">
                            ${isPickup ? `
                            <li>We'll get your order ready for pickup</li>
                            <li><strong>Please wait for our &quot;ready for pickup&quot; email before you come in</strong></li>
                            <li>Bring your order number (#${orderNumber}) or this confirmation email</li>
                            <li>Contact us if you have any questions</li>
                            ` : `
                            <li>We'll prepare your order for shipment</li>
                            <li>You'll receive a tracking number once shipped</li>
                            <li>Contact us if you have any questions</li>
                            `}
                        </ul>
                    </div>
                    
                    <div style="margin-top: 30px; text-align: center; color: #666666; font-size: 14px;">
                        <p>Questions about your order?</p>
                        <p style="color: #e74c3c; font-weight: bold;">${businessEmailDisplay}</p>
                    </div>
                </div>
                <div style="background-color: #333333; color: #ffffff; padding: 20px; text-align: center; font-size: 12px;">
                    <p style="margin: 0;">&copy; ${new Date().getFullYear()} FluidPower Group. All rights reserved.</p>
                    ${TESTING_MODE ? '<p style="margin: 10px 0 0 0; color: #ffc107;">&#x26A0;&#xFE0F; TEST MODE - This is a test order</p>' : ''}
                </div>
            </div>
        </body>
        </html>
    `;

    // ============================================================================
    // BUSINESS EMAIL TEMPLATE
    // ============================================================================
    const businessEmailContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>New Order Notification</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #2c3e50; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 28px;">&#x1F514; New Order Received${isPickup ? ' (PICKUP)' : ''}</h1>
                    ${TESTING_MODE ? '<p style="color: #ffc107; margin: 10px 0 0 0; font-size: 16px;">&#x26A0;&#xFE0F; TEST MODE</p>' : ''}
                </div>
                <div style="padding: 30px 20px;">
                    ${isPickup ? `
                    <div style="background-color: #fff3cd; border-left: 4px solid #ECB444; padding: 15px; margin: 0 0 20px 0;">
                        <p style="margin: 0 0 8px 0; color: #333333; font-size: 16px;"><strong>PICKUP ORDER</strong> - the customer collects in store. No freight was charged and there is no delivery address.</p>
                        <p style="margin: 0 0 12px 0; color: #333333;">When the order is packed, press the button below. It opens a page where you confirm, and the customer is then emailed that the order is ready to collect.</p>
                        ${pickupReadyUrl ? `
                        <a href="${pickupReadyUrl}" style="display: inline-block; background-color: #ECB444; color: #111111; text-decoration: none; font-weight: bold; padding: 12px 22px; border-radius: 999px;">Mark ready for pickup</a>
                        ` : `
                        <p style="margin: 0; color: #856404;"><strong>The ready-for-pickup button is not set up yet (PICKUP_LINK_SECRET is missing).</strong> Email the customer yourself when the order is ready.</p>
                        `}
                    </div>
                    ` : ''}
                    ${!isPickup && despatchUrl ? `
                    <div style="background-color: #fff3cd; border-left: 4px solid #ECB444; padding: 15px; margin: 0 0 20px 0;">
                        <p style="margin: 0 0 12px 0; color: #333333;">Once the order has left, press the button below to enter the courier and tracking number. The customer is then emailed those details.</p>
                        <a href="${despatchUrl}" style="display: inline-block; background-color: #ECB444; color: #111111; text-decoration: none; font-weight: bold; padding: 12px 22px; border-radius: 999px;">Mark despatched</a>
                    </div>
                    ` : ''}
                    <div style="background-color: #e8f4f8; border-left: 4px solid #3498db; padding: 15px; margin: 20px 0;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Order Number:</strong> #${orderNumber}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Order Date:</strong> ${currentDate}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>PayPal Transaction ID:</strong> ${paypalCaptureID}</p>
                    </div>
                    
                    <h2 style="color: #2c3e50; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Customer Information
                    </h2>
                    <div style="background-color: #f8f9fa; padding: 15px; border-radius: 8px;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Name:</strong> ${userDetails.firstName} ${userDetails.lastName}</p>
                        ${userDetails.companyName ? `<p style="margin: 5px 0; color: #333333;"><strong>Company:</strong> ${userDetails.companyName}</p>` : ''}
                        <p style="margin: 5px 0; color: #333333;"><strong>Email:</strong> ${userDetails.email}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Phone:</strong> ${userDetails.phone}</p>
                        ${isPickup
                            ? '<p style="margin: 5px 0; color: #333333;"><strong>Delivery:</strong> PICKUP in store (no delivery address)</p>'
                            : `<p style="margin: 5px 0; color: #333333;"><strong>Address:</strong> ${userDetails.address}, ${userDetails.city}, ${userDetails.state} ${userDetails.postcode}, ${userDetails.country}</p>`}
                    </div>
                    
                    ${websiteProducts.length > 0 ? `
                    <h2 style="color: #2c3e50; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Website Products (${websiteProducts.length})
                    </h2>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <thead>
                            <tr style="background-color: #2c3e50; color: #ffffff;">
                                <th style="padding: 12px; text-align: left;">Product</th>
                                <th style="padding: 12px; text-align: center;">Qty</th>
                                <th style="padding: 12px; text-align: right;">Price</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${websiteProducts.map(product => `
                                <tr style="border-bottom: 1px solid #dee2e6;">
                                    <td style="padding: 12px;">
                                        ${product.image ? `<img src="${product.image}" alt="${product.name}" style="width: 50px; height: 50px; object-fit: cover; margin-right: 10px; vertical-align: middle; border-radius: 4px;">` : ''}
                                        <span style="vertical-align: middle;"><strong>${product.name}<strong></span>
                                    </td>
                                    <td style="padding: 12px; text-align: center;">${product.quantity}</td>
                                    <td style="padding: 12px; text-align: right;">$${(product.price * product.quantity).toFixed(2)}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    ` : ''}
                    
                    ${pwaOrders.length > 0 ? `
                    <h2 style="color: #2c3e50; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Custom Hose Assemblies (${pwaOrders.length})
                    </h2>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <thead>
                            <tr style="background-color: #2c3e50; color: #ffffff;">
                                <th style="padding: 12px; text-align: left;">Assembly Details</th>
                                <th style="padding: 12px; text-align: center;">Qty</th>
                                <th style="padding: 12px; text-align: right;">Price</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${pwaOrders.map(order => `
                                <tr style="border-bottom: 1px solid #dee2e6;">
                                    <td style="padding: 12px;">
                                        <img src="${order.image || 'https://cdn.swell.store/fluidpowergroup/6959b1f1b8c9d700121d9651/b54c1b05d3da6917392f6c4a7b34ec33/Hose360.png'}" alt="${order.name}" style="width: 50px; height: 50px; object-fit: contain; margin-right: 10px; vertical-align: middle; border-radius: 4px;">
                                        <div style="display: inline-block; vertical-align: middle;">
                                            <strong>${order.name}</strong><br>
                                            <small style="color: #666;">PWA Order ID: ${order.pwaOrderNumber || `PWA-${order.cartId}` || 'N/A'}</small>
                                        </div>
                                    </td>
                                    <td style="padding: 12px; text-align: center;">${order.quantity}</td>
                                    <td style="padding: 12px; text-align: right;">$${order.totalPrice.toFixed(2)}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 15px 0;">
                        <p style="margin: 0; color: #856404;">
                            &#x1F4CE; <strong>Detailed specifications attached as PDF(s)</strong><br>
                            Review the attached PDF files for complete assembly specifications.
                        </p>
                    </div>
                    ` : ''}
                    
                    ${trac360Orders && trac360Orders.length > 0 ? `
                    <h2 style="color: #2c3e50; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Custom Tractor Configurations (${trac360Orders.length})
                    </h2>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <thead>
                            <tr style="background-color: #2c3e50; color: #ffffff;">
                                <th style="padding: 12px; text-align: left;">Configuration Details</th>
                                <th style="padding: 12px; text-align: center;">Model</th>
                                <th style="padding: 12px; text-align: right;">Price</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${trac360Orders.map(order => `
                                <tr style="border-bottom: 1px solid #dee2e6;">
                                    <td style="padding: 12px;">
                                        <img src="https://cdn.swell.store/fluidpowergroup/6954d8e3e8ab550012cbca57/8b530e036be3f21dcda1add5c7e592db/Trac360_Cart.png" alt="${order.name}" style="width: 50px; height: 50px; object-fit: contain; margin-right: 10px; vertical-align: middle; border-radius: 4px;">
                                        <div style="display: inline-block; vertical-align: middle;">
                                            <strong>${order.name}</strong><br>
                                            <small style="color: #666; display: block; margin-top: 4px;">
                                                ${order.tractorConfig?.tractorType || ''} &#x2022; 
                                                ${order.tractorConfig?.driveType || ''} &#x2022; 
                                                ${order.tractorConfig?.cabinType || ''}
                                            </small>
                                            ${order.tractorConfig?.selectedOptions && order.tractorConfig.selectedOptions.length > 0 ? `
                                                <small style="color: #666; display: block; margin-top: 4px;">
                                                    Options: ${order.tractorConfig.selectedOptions.join(', ')}
                                                </small>
                                            ` : ''}
                                        </div>
                                    </td>
                                    <td style="padding: 12px; text-align: center;">
                                        ${order.tractorConfig?.modelNumber || 'N/A'}
                                    </td>
                                    <td style="padding: 12px; text-align: right;">
                                        $${order.totalPrice.toFixed(2)}
                                    </td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    <div style="background-color: #d4edda; border-left: 4px solid #28a745; padding: 15px; margin: 15px 0;">
                        <p style="margin: 0; color: #155724;">
                            &#x1F69C; <strong>Tractor configurations attached as PDF(s)</strong><br>
                            Review the attached PDF files for complete tractor specifications and selected options.
                        </p>
                    </div>
                    ` : ''}

                    ${function360Orders && function360Orders.length > 0 ? `
                        <h2 style="color: #2c3e50; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                          Custom Hydraulic Function Kits (${function360Orders.length})
                        </h2>
                        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                          <thead>
                            <tr style="background-color: #2c3e50; color: #ffffff;">
                              <th style="padding: 12px; text-align: left;">Configuration Details</th>
                              <th style="padding: 12px; text-align: center;">Components</th>
                              <th style="padding: 12px; text-align: right;">Price</th>
                            </tr>
                          </thead>
                          <tbody>
                            ${function360Orders.map(order => `
                              <tr style="border-bottom: 1px solid #dee2e6;">
                                <td style="padding: 12px;">
                                  <img src="https://cdn.swell.store/fluidpowergroup/6957bb3c051b2b001230beb7/64c31c423d0e72f488e9f09c3bd687a2/Function360.png" alt="${order.name}" style="width: 50px; height: 50px; object-fit: contain; margin-right: 10px; vertical-align: middle; border-radius: 4px;">
                                  <div style="display: inline-block; vertical-align: middle;">
                                    <strong>${order.name}</strong><br>
                                    <small style="color: #666; display: block; margin-top: 4px;">
                                      Equipment: ${order.configuration?.equipment?.horsepower?.replace(/_/g, ' ')?.toUpperCase() || 'N/A'} &#x2022;
                                      ${order.configuration?.equipment?.functionType?.replace(/_/g, ' ')?.toUpperCase() || 'N/A'}
                                    </small>
                                    ${order.configuration?.selectedComponents ? `
                                      <small style="color: #666; display: block; margin-top: 4px;">
                                        Selected: ${Object.entries(order.configuration.selectedComponents)
                                          .filter(([_, selected]) => selected)
                                          .map(([key]) => key.replace(/([A-Z])/g, ' $1').trim())
                                          .join(', ')}
                                      </small>
                                    ` : ''}
                                  </div>
                                </td>
                                <td style="padding: 12px; text-align: center;">
                                  ${Object.values(order.configuration?.selectedComponents || {}).filter(Boolean).length}
                                </td>
                                <td style="padding: 12px; text-align: right;">
                                  $${order.totalPrice.toFixed(2)}
                                </td>
                              </tr>
                            `).join('')}
                          </tbody>
                        </table>
                        <div style="background-color: #d1ecf1; border-left: 4px solid #17a2b8; padding: 15px; margin: 15px 0;">
                          <p style="margin: 0; color: #0c5460;">
                            &#x1F527; <strong>Hydraulic function kit configurations attached as PDF(s)</strong><br>
                            Review the attached PDF files for complete component specifications and customer notes.
                          </p>
                        </div>
                        ` : ''}

                    ${tube360Orders && tube360Orders.length > 0 ? `
                        <h2 style="color: #2c3e50; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                          Custom Bent Tubes (${tube360Orders.length})
                        </h2>
                        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                          <thead>
                            <tr style="background-color: #2c3e50; color: #ffffff;">
                              <th style="padding: 12px; text-align: left;">Tube</th>
                              <th style="padding: 12px; text-align: left;">Details</th>
                              <th style="padding: 12px; text-align: right;">Price</th>
                            </tr>
                          </thead>
                          <tbody>
                            ${tube360Orders.map(order => `
                              <tr style="border-bottom: 1px solid #dee2e6;">
                                <td style="padding: 12px;">
                                  <img src="https://www.fluidpowergroup.com.au/Tube360.png" alt="${order.name}" style="width: 50px; height: 50px; object-fit: contain; margin-right: 10px; vertical-align: middle; border-radius: 4px;">
                                  <strong>${order.name}</strong>
                                </td>
                                <td style="padding: 12px;">
                                  ${tube360SpecSummary(order.configuration)}
                                  ${tube360BendScheduleHtml(order.configuration)}
                                </td>
                                <td style="padding: 12px; text-align: right;">
                                  $${order.totalPrice.toFixed(2)}
                                </td>
                              </tr>
                            `).join('')}
                          </tbody>
                        </table>
                        ` : ''}
                    
                    <div style="background-color: #f8f9fa; padding: 20px; border-radius: 8px; margin-top: 30px;">
                        <h3 style="color: #2c3e50; margin-top: 0;">Order Summary</h3>
                        <table style="width: 100%; border-collapse: collapse;">
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">Subtotal:</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.subtotal.toFixed(2)}</td>
                            </tr>
                            ${totals.discount > 0 ? `
                            <tr>
                                <td style="padding: 8px 0; color: #28a745;">Discount:</td>
                                <td style="padding: 8px 0; text-align: right; color: #28a745;">-$${totals.discount.toFixed(2)}</td>
                            </tr>
                            ` : ''}
                            ${isPickup ? `
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">Shipping:</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">Store Pickup (Free)</td>
                            </tr>
                            ` : totals.shipping > 0 ? `
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">Shipping:</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.shipping.toFixed(2)}</td>
                            </tr>
                            ` : ''}
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">GST (10%):</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.gst.toFixed(2)}</td>
                            </tr>
                            <tr style="border-top: 2px solid #dee2e6;">
                                <td style="padding: 12px 0; font-size: 18px; font-weight: bold; color: #2c3e50;">Total:</td>
                                <td style="padding: 12px 0; text-align: right; font-size: 18px; font-weight: bold; color: #2c3e50;">$${totals.total.toFixed(2)}</td>
                            </tr>
                        </table>
                    </div>
                    
                    <div style="margin-top: 30px; padding: 20px; background-color: #d4edda; border-radius: 8px; border-left: 4px solid #28a745;">
                        <h3 style="color: #155724; margin-top: 0;">&#x1F4CB; Action Items</h3>
                        <ul style="margin: 10px 0; padding-left: 20px;">
                            ${websiteProducts.length > 0 ? '<li>Check inventory levels (already updated automatically)</li>' : ''}
                            ${pwaOrders.length > 0 ? '<li>Review custom hose assembly specifications in attached PDF(s)</li>' : ''}
                            ${trac360Orders && trac360Orders.length > 0 ? '<li>Review custom tractor configurations in attached PDF(s)</li>' : ''}
                            ${isPickup ? `
                            <li>Prepare items for pickup (customer collects in store)</li>
                            <li>Press &quot;Mark ready for pickup&quot; above when the order is packed</li>
                            <li>On collection, check the order number #${orderNumber} or the customer's confirmation email</li>
                            ` : `
                            <li>Prepare items for shipping</li>
                            <li>${despatchUrl ? 'Press &quot;Mark despatched&quot; above once it has left' : 'Send tracking information to customer'}</li>
                            `}
                        </ul>
                    </div>
                </div>
            </div>
        </body>
        </html>
    `;

    return {
        customerEmailContent,
        businessEmailContent
    };
}

/**
 * Generate email templates for CART ASSISTANCE REQUESTS
 * Similar to generateEmailTemplates but with different wording
 */
export function generateCartEmailTemplates(
    cartNumber,
    userDetails,
    websiteProducts,
    pwaOrders,
    trac360Orders = [],
    function360Orders = [],
    totals,
    customerMessage = '',
    sendCopyToCustomer = false,
    tube360Orders = []
) {
    const currentDate = new Date().toLocaleDateString('en-AU', { 
        year: 'numeric', 
        month: 'long', 
        day: 'numeric',
        timeZone: 'Australia/Melbourne' 
    });

    const TESTING_MODE = process.env.TESTING_MODE === 'true';
    const businessEmailDisplay = TESTING_MODE 
        ? process.env.BUSINESS_EMAIL_TEST || 'info@agcomponents.com.au'
        : process.env.BUSINESS_EMAIL;

    // ============================================================================
    // CUSTOMER EMAIL TEMPLATE (Only if sendCopyToCustomer is true)
    // ============================================================================
    const customerEmailContent = sendCopyToCustomer ? `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Cart Assistance Request</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #3498db; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 28px;">Cart Sent Successfully!</h1>
                </div>
                <div style="padding: 30px 20px;">
                    <p style="font-size: 16px; color: #333333; margin-bottom: 20px;">
                        Hi ${userDetails.firstName} ${userDetails.lastName},
                    </p>
                    <p style="font-size: 16px; color: #333333; margin-bottom: 20px;">
                        Thank you for reaching out! We've received your cart and will review it shortly. Here's a copy for your records:
                    </p>
                    <div style="background-color: #e8f4f8; border-left: 4px solid #3498db; padding: 15px; margin: 20px 0;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Request Number:</strong> #${cartNumber}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Request Date:</strong> ${currentDate}</p>
                    </div>
                    
                    ${customerMessage ? `
                    <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
                        <p style="margin: 0 0 5px 0; color: #856404; font-weight: bold;">Your Message:</p>
                        <p style="margin: 0; color: #856404;">${customerMessage}</p>
                    </div>
                    ` : ''}
                    
                    ${websiteProducts.length > 0 ? `
                    <h2 style="color: #3498db; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Website Products
                    </h2>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <thead>
                            <tr style="background-color: #f8f9fa;">
                                <th style="padding: 12px; text-align: left; border-bottom: 2px solid #dee2e6;">Product</th>
                                <th style="padding: 12px; text-align: center; border-bottom: 2px solid #dee2e6;">Qty</th>
                                <th style="padding: 12px; text-align: right; border-bottom: 2px solid #dee2e6;">Price</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${websiteProducts.map(product => `
                                <tr>
                                    <td style="padding: 12px; border-bottom: 1px solid #dee2e6;">
                                        ${product.image ? `<img src="${product.image}" alt="${product.name}" style="width: 50px; height: 50px; object-fit: cover; margin-right: 10px; vertical-align: middle; border-radius: 4px;">` : ''}
                                        <span style="vertical-align: middle;"><strong>${product.name}</strong></span>
                                    </td>
                                    <td style="padding: 12px; text-align: center; border-bottom: 1px solid #dee2e6;">${product.quantity}</td>
                                    <td style="padding: 12px; text-align: right; border-bottom: 1px solid #dee2e6;">$${(product.price * product.quantity).toFixed(2)}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    ` : ''}
                    
                    ${pwaOrders.length > 0 ? `
                    <h2 style="color: #3498db; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Custom Hose Assemblies
                    </h2>
                    <p style="font-size: 14px; color: #666;">&#x1F4CE; Detailed specifications attached as PDF files.</p>
                    ` : ''}
                    
                    ${trac360Orders && trac360Orders.length > 0 ? `
                    <h2 style="color: #3498db; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Custom Tractor Configurations
                    </h2>
                    <p style="font-size: 14px; color: #666;">&#x1F4CE; Detailed configurations attached as PDF files.</p>
                    ` : ''}

                    ${function360Orders && function360Orders.length > 0 ? `
                    <h2 style="color: #3498db; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Custom Hydraulic Function Kits
                    </h2>
                    <p style="font-size: 14px; color: #666;">&#x1F4CE; Detailed kit configurations attached as PDF files.</p>
                    ` : ''}

                    ${tube360Orders && tube360Orders.length > 0 ? `
                    <h2 style="color: #3498db; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #3498db; padding-bottom: 10px;">
                        Custom Bent Tubes
                    </h2>
                    <p style="font-size: 14px; color: #666;">&#x1F4CE; Detailed tube specifications attached as PDF files.</p>
                    ` : ''}

                    <div style="background-color: #f8f9fa; padding: 20px; border-radius: 8px; margin-top: 30px;">
                        <table style="width: 100%; border-collapse: collapse;">
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">Subtotal:</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.subtotal.toFixed(2)}</td>
                            </tr>
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">GST (10%):</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.gst.toFixed(2)}</td>
                            </tr>
                            <tr style="border-top: 2px solid #dee2e6;">
                                <td style="padding: 12px 0; font-size: 18px; font-weight: bold; color: #3498db;">Estimated Total:</td>
                                <td style="padding: 12px 0; text-align: right; font-size: 18px; font-weight: bold; color: #3498db;">$${totals.total.toFixed(2)}</td>
                            </tr>
                        </table>
                    </div>

                    <div style="margin-top: 30px; padding: 20px; background-color: #d4edda; border-radius: 8px;">
                        <h3 style="color: #155724; font-size: 18px; margin-top: 0;">What's Next?</h3>
                        <ul style="color: #333333; line-height: 1.8; margin: 10px 0; padding-left: 20px;">
                            <li>Our team will review your cart request</li>
                            <li>We'll contact you to discuss pricing and options</li>
                            <li>Your order will be processed upon receiving payment</li>
                        </ul>
                    </div>
                    
                    <div style="margin-top: 30px; text-align: center; color: #666666; font-size: 14px;">
                        <p>Questions? Contact us:</p>
                        <p style="color: #3498db; font-weight: bold;">${businessEmailDisplay}</p>
                    </div>
                </div>
                <div style="background-color: #333333; color: #ffffff; padding: 20px; text-align: center; font-size: 12px;">
                    <p style="margin: 0;">&copy; ${new Date().getFullYear()} FluidPower Group. All rights reserved.</p>
                </div>
            </div>
        </body>
        </html>
    ` : ''; // Empty string if customer doesn't want a copy

    // ============================================================================
    // BUSINESS EMAIL TEMPLATE (Always sent)
    // ============================================================================
    const businessEmailContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Cart Assistance Request</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #e67e22; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 28px;">&#x1F6D2; Cart Assistance Request</h1>
                    ${TESTING_MODE ? '<p style="color: #ffc107; margin: 10px 0 0 0; font-size: 16px;">&#x26A0;&#xFE0F; TEST MODE</p>' : ''}
                </div>
                <div style="padding: 30px 20px;">
                    <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
                        <p style="margin: 5px 0; color: #856404;"><strong>Request Number:</strong> #${cartNumber}</p>
                        <p style="margin: 5px 0; color: #856404;"><strong>Request Date:</strong> ${currentDate}</p>
                        <p style="margin: 5px 0; color: #856404;"><strong>Customer wants copy:</strong> ${sendCopyToCustomer ? 'Yes' : 'No'}</p>
                    </div>
                    
                    <h2 style="color: #e67e22; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e67e22; padding-bottom: 10px;">
                        Customer Information
                    </h2>
                    <div style="background-color: #f8f9fa; padding: 15px; border-radius: 8px;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Name:</strong> ${userDetails.firstName} ${userDetails.lastName}</p>
                        ${userDetails.companyName ? `<p style="margin: 5px 0; color: #333333;"><strong>Company:</strong> ${userDetails.companyName}</p>` : ''}
                        <p style="margin: 5px 0; color: #333333;"><strong>Email:</strong> ${userDetails.email}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Phone:</strong> ${userDetails.phone}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Address:</strong> ${userDetails.address}, ${userDetails.city}, ${userDetails.state} ${userDetails.postcode}</p>
                    </div>
                    
                    ${customerMessage ? `
                    <h2 style="color: #e67e22; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e67e22; padding-bottom: 10px;">
                        Customer Message
                    </h2>
                    <div style="background-color: #e8f4f8; border-left: 4px solid #3498db; padding: 15px; margin: 20px 0;">
                        <p style="margin: 0; color: #2c3e50; white-space: pre-wrap;">${customerMessage}</p>
                    </div>
                    ` : ''}
                    
                    ${websiteProducts.length > 0 ? `
                    <h2 style="color: #e67e22; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e67e22; padding-bottom: 10px;">
                        Website Products (${websiteProducts.length})
                    </h2>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                        <thead>
                            <tr style="background-color: #2c3e50; color: #ffffff;">
                                <th style="padding: 12px; text-align: left;">Product</th>
                                <th style="padding: 12px; text-align: center;">Qty</th>
                                <th style="padding: 12px; text-align: right;">Price</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${websiteProducts.map(product => `
                                <tr style="border-bottom: 1px solid #dee2e6;">
                                    <td style="padding: 12px;">
                                        ${product.image ? `<img src="${product.image}" alt="${product.name}" style="width: 50px; height: 50px; object-fit: cover; margin-right: 10px; vertical-align: middle; border-radius: 4px;">` : ''}
                                        <span style="vertical-align: middle;"><strong>${product.name}</strong></span>
                                    </td>
                                    <td style="padding: 12px; text-align: center;">${product.quantity}</td>
                                    <td style="padding: 12px; text-align: right;">$${(product.price * product.quantity).toFixed(2)}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    ` : ''}
                    
                    ${pwaOrders.length > 0 ? `
                    <h2 style="color: #e67e22; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e67e22; padding-bottom: 10px;">
                        Custom Hose Assemblies (${pwaOrders.length})
                    </h2>
                    <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 15px 0;">
                        <p style="margin: 0; color: #856404;">&#x1F4CE; <strong>Detailed specifications attached as PDF(s)</strong></p>
                    </div>
                    ` : ''}
                    
                    ${trac360Orders && trac360Orders.length > 0 ? `
                    <h2 style="color: #e67e22; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e67e22; padding-bottom: 10px;">
                        Custom Tractor Configurations (${trac360Orders.length})
                    </h2>
                    <div style="background-color: #d4edda; border-left: 4px solid #28a745; padding: 15px; margin: 15px 0;">
                        <p style="margin: 0; color: #155724;">&#x1F69C; <strong>Tractor configurations attached as PDF(s)</strong></p>
                    </div>
                    ` : ''}

                    ${function360Orders && function360Orders.length > 0 ? `
                    <h2 style="color: #e67e22; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e67e22; padding-bottom: 10px;">
                        Custom Hydraulic Function Kits (${function360Orders.length})
                    </h2>
                    <div style="background-color: #d1ecf1; border-left: 4px solid #17a2b8; padding: 15px; margin: 15px 0;">
                        <p style="margin: 0; color: #0c5460;">&#x1F527; <strong>Kit configurations attached as PDF(s)</strong></p>
                    </div>
                    ` : ''}

                    ${tube360Orders && tube360Orders.length > 0 ? `
                    <h2 style="color: #e67e22; font-size: 20px; margin-top: 30px; margin-bottom: 15px; border-bottom: 2px solid #e67e22; padding-bottom: 10px;">
                        Custom Bent Tubes (${tube360Orders.length})
                    </h2>
                    ${tube360Orders.map(order => `
                    <div style="background-color: #f8f9fa; padding: 15px; border-radius: 8px; margin-bottom: 10px;">
                        <p style="margin: 0 0 8px 0; color: #333333;"><strong>${order.name}</strong> - $${order.totalPrice.toFixed(2)}</p>
                        <p style="margin: 0 0 8px 0; color: #333333;">${tube360SpecSummary(order.configuration)}</p>
                        ${tube360BendScheduleHtml(order.configuration)}
                    </div>
                    `).join('')}
                    ` : ''}

                    <div style="background-color: #f8f9fa; padding: 20px; border-radius: 8px; margin-top: 30px;">
                        <h3 style="color: #2c3e50; margin-top: 0;">Estimated Cart Total</h3>
                        <table style="width: 100%; border-collapse: collapse;">
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">Subtotal:</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.subtotal.toFixed(2)}</td>
                            </tr>
                            <tr>
                                <td style="padding: 8px 0; color: #333333;">GST (10%):</td>
                                <td style="padding: 8px 0; text-align: right; color: #333333;">$${totals.gst.toFixed(2)}</td>
                            </tr>
                            <tr style="border-top: 2px solid #dee2e6;">
                                <td style="padding: 12px 0; font-size: 18px; font-weight: bold; color: #e67e22;">Estimated Total:</td>
                                <td style="padding: 12px 0; text-align: right; font-size: 18px; font-weight: bold; color: #e67e22;">$${totals.total.toFixed(2)}</td>
                            </tr>
                        </table>
                    </div>
                    
                    <div style="margin-top: 30px; padding: 20px; background-color: #d4edda; border-radius: 8px; border-left: 4px solid #28a745;">
                        <h3 style="color: #155724; margin-top: 0;">&#x1F4CB; Action Items</h3>
                        <ul style="margin: 10px 0; padding-left: 20px;">
                            <li>Review customer message and cart details</li>
                            <li>Contact customer at ${userDetails.email} or ${userDetails.phone}</li>
                            <li>Discuss pricing, options, and next steps</li>
                            <li>Process order upon receiving payment confirmation</li>
                        </ul>
                    </div>
                </div>
            </div>
        </body>
        </html>
    `;

    return {
        customerEmailContent,
        businessEmailContent
    };
}
/**
 * Generate email templates for INVOICE DELIVERY
 * Professional invoice delivery emails for customer and business
 */
export function generateInvoiceEmailTemplates(invoiceData, customOrderPdfsCount = 0) {
    const currentDate = new Date().toLocaleDateString('en-AU', { 
        year: 'numeric', 
        month: 'long', 
        day: 'numeric',
        timeZone: 'Australia/Melbourne' 
    });

    const TESTING_MODE = process.env.TESTING_MODE === 'true';
    const businessEmailDisplay = TESTING_MODE 
        ? process.env.BUSINESS_EMAIL_TEST || 'info@agcomponents.com.au'
        : process.env.BUSINESS_EMAIL;

    // Customer Email Template
    const customerEmailContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>Invoice from FluidPower Group</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #2c3e50; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 28px;">&#x1F4C4; Invoice from FluidPower Group</h1>
                </div>
                <div style="padding: 30px 20px;">
                    <p style="font-size: 16px; color: #333333;">Dear ${invoiceData.customer.name},</p>
                    <p style="font-size: 16px; color: #333333;">Please find attached your invoice from FluidPower Group.</p>
                    
                    <div style="background-color: #e8f4f8; border-left: 4px solid #3498db; padding: 15px; margin: 20px 0;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Invoice Number:</strong> ${invoiceData.invoiceNumber}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Total Amount Due:</strong> $${invoiceData.total.toFixed(2)}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Due Date:</strong> ${new Date(invoiceData.dueDate).toLocaleDateString('en-AU')}</p>
                        ${invoiceData.fulfilment === 'pickup' ? `<p style="margin: 5px 0; color: #333333;"><strong>Delivery:</strong> Pick up from our store, ${pickupAddressLines().slice(1).join(', ')}</p>` : ''}
                    </div>
                    
                    ${customOrderPdfsCount > 0 ? `
                    <div style="background-color: #d4edda; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                        <h3 style="color: #155724; margin-top: 0;">&#x1F4CE; Attached Documents</h3>
                        <p style="margin: 5px 0; color: #155724;">This invoice includes <strong>${customOrderPdfsCount + 1} PDF attachment(s)</strong>:</p>
                        <ul style="color: #155724; margin: 10px 0; padding-left: 20px;">
                            <li>Invoice (${invoiceData.invoiceNumber}.pdf)</li>
                            <li>${customOrderPdfsCount} Custom Order Specification(s)</li>
                        </ul>
                        <p style="margin: 5px 0; color: #155724; font-size: 14px;">
                            <em>Custom order PDFs contain detailed specifications for your hose assemblies, tractor configurations, or function kits.</em>
                        </p>
                    </div>
                    ` : ''}
                    
                    <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
                        <h3 style="color: #856404; margin-top: 0;">Payment Details</h3>
                        <p style="margin: 5px 0; color: #856404;"><strong>Account:</strong> FluidPower Group Pty Ltd</p>
                        <p style="margin: 5px 0; color: #856404;"><strong>BSB:</strong> 063 531</p>
                        <p style="margin: 5px 0; color: #856404;"><strong>Account Number:</strong> 1059 0324</p>
                        <p style="margin: 10px 0 5px 0; color: #856404;"><strong>Reference:</strong> ${invoiceData.invoiceNumber}</p>
                    </div>
                    
                    <p style="font-size: 14px; color: #666666; text-align: center; margin-top: 30px;">
                        Questions? Contact us at ${businessEmailDisplay}
                    </p>
                </div>
            </div>
        </body>
        </html>
    `;

    // Business Email Template
    const businessEmailContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>Invoice Sent Confirmation</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden;">
                <div style="background-color: #28a745; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0;">&#x2705; Invoice Sent Successfully</h1>
                </div>
                <div style="padding: 30px 20px;">
                    <p><strong>Invoice Number:</strong> ${invoiceData.invoiceNumber}</p>
                    <p><strong>Customer:</strong> ${invoiceData.customer.name} (${invoiceData.customer.email})</p>
                    <p><strong>Total:</strong> $${invoiceData.total.toFixed(2)}</p>
                    
                    ${customOrderPdfsCount > 0 ? `
                    <div style="background-color: #d1ecf1; border-left: 4px solid #17a2b8; padding: 15px; margin: 20px 0;">
                        <p style="margin: 0; color: #0c5460;">
                            <strong>&#x1F4CE; Attachments:</strong> ${customOrderPdfsCount + 1} PDF file(s) sent<br>
                            <small>Invoice + ${customOrderPdfsCount} custom order specification(s)</small>
                        </p>
                    </div>
                    ` : ''}
                    
                    <p style="font-size: 14px; color: #666666; margin-top: 20px;">
                        Invoice copy attached to this email for your records.
                    </p>
                </div>
            </div>
        </body>
        </html>
    `;

    return {
        customerEmailContent,
        businessEmailContent
    };
}
/**
 * Generate email templates for QUOTATION DELIVERY
 */
export function generateQuoteEmailTemplates(quoteData) {
    const currentDate = new Date().toLocaleDateString('en-AU', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'Australia/Melbourne'
    });

    const expiryDate = new Date(quoteData.expiryDate).toLocaleDateString('en-AU', {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
    });

    const TESTING_MODE = process.env.TESTING_MODE === 'true';
    const businessEmailDisplay = TESTING_MODE
        ? process.env.BUSINESS_EMAIL_TEST || 'info@agcomponents.com.au'
        : process.env.BUSINESS_EMAIL;
    const businessPhoneDisplay = '03 4720 3323';
    const businessTextMmsDisplay = '0409 517 333';

    // Customer Email Template
    const customerEmailContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>Quotation from FluidPower Group</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #6d28d9; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 28px;">&#x1F4CB; Quotation from FluidPower Group</h1>
                </div>
                <div style="padding: 30px 20px;">
                    <p style="font-size: 16px; color: #333333;">Dear ${quoteData.customer.name},</p>
                    <p style="font-size: 16px; color: #333333;">Please find attached your quotation from FluidPower Group.</p>

                    <div style="background-color: #f3e8ff; border-left: 4px solid #7c3aed; padding: 15px; margin: 20px 0;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Quote Number:</strong> ${quoteData.quoteNumber}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Total Amount:</strong> $${quoteData.total.toFixed(2)}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Valid Until:</strong> ${expiryDate}</p>
                        ${quoteData.fulfilment === 'pickup' ? `<p style="margin: 5px 0; color: #333333;"><strong>Delivery:</strong> Pick up from our store, ${pickupAddressLines().slice(1).join(', ')}</p>` : ''}
                    </div>

                    <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
                        <h3 style="color: #856404; margin-top: 0;">To Accept This Quote</h3>
                        <p style="margin: 5px 0; color: #856404;">
                            Please reply to this email or contact us at <strong>${businessEmailDisplay}</strong> to confirm your order.
                        </p>
                        <p style="margin: 5px 0; color: #856404;">
                            Or call us on <strong><a href="tel:${businessPhoneDisplay.replace(/\s/g, '')}" style="color: #856404; text-decoration: underline;">${businessPhoneDisplay}</a></strong>.
                        </p>
                        <p style="margin: 5px 0; color: #856404; font-size: 14px;">
                            To send photos or technical details, text/MMS only: <strong><a href="sms:${businessTextMmsDisplay.replace(/\s/g, '')}" style="color: #856404; text-decoration: underline;">${businessTextMmsDisplay}</a></strong> (please do not call this number).
                        </p>
                        <p style="margin: 5px 0; color: #856404; font-size: 14px;">
                            <em>This quotation is valid until ${expiryDate}. Prices may change after this date.</em>
                        </p>
                    </div>

                    <p style="font-size: 14px; color: #666666; text-align: center; margin-top: 30px;">
                        Questions? Contact us at ${businessEmailDisplay} or <a href="tel:${businessPhoneDisplay.replace(/\s/g, '')}" style="color: #666666; text-decoration: underline;">${businessPhoneDisplay}</a>
                    </p>
                </div>
            </div>
        </body>
        </html>
    `;

    // Business Email Template (carbon copy &#x2014; matches customer email content exactly)
    const businessEmailContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>Quotation from FluidPower Group</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
            <div style="max-width: 600px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <div style="background-color: #6d28d9; padding: 30px 20px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 28px;">&#x1F4CB; Quotation from FluidPower Group</h1>
                </div>
                <div style="padding: 30px 20px;">
                    <p style="font-size: 16px; color: #333333;">Dear ${quoteData.customer.name},</p>
                    <p style="font-size: 16px; color: #333333;">Please find attached your quotation from FluidPower Group.</p>

                    <div style="background-color: #f3e8ff; border-left: 4px solid #7c3aed; padding: 15px; margin: 20px 0;">
                        <p style="margin: 5px 0; color: #333333;"><strong>Quote Number:</strong> ${quoteData.quoteNumber}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Total Amount:</strong> $${quoteData.total.toFixed(2)}</p>
                        <p style="margin: 5px 0; color: #333333;"><strong>Valid Until:</strong> ${expiryDate}</p>
                        ${quoteData.fulfilment === 'pickup' ? `<p style="margin: 5px 0; color: #333333;"><strong>Delivery:</strong> Pick up from our store, ${pickupAddressLines().slice(1).join(', ')}</p>` : ''}
                    </div>

                    <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
                        <h3 style="color: #856404; margin-top: 0;">To Accept This Quote</h3>
                        <p style="margin: 5px 0; color: #856404;">
                            Please reply to this email or contact us at <strong>${businessEmailDisplay}</strong> to confirm your order.
                        </p>
                        <p style="margin: 5px 0; color: #856404;">
                            Or call us on <strong><a href="tel:${businessPhoneDisplay.replace(/\s/g, '')}" style="color: #856404; text-decoration: underline;">${businessPhoneDisplay}</a></strong>.
                        </p>
                        <p style="margin: 5px 0; color: #856404; font-size: 14px;">
                            To send photos or technical details, text/MMS only: <strong><a href="sms:${businessTextMmsDisplay.replace(/\s/g, '')}" style="color: #856404; text-decoration: underline;">${businessTextMmsDisplay}</a></strong> (please do not call this number).
                        </p>
                        <p style="margin: 5px 0; color: #856404; font-size: 14px;">
                            <em>This quotation is valid until ${expiryDate}. Prices may change after this date.</em>
                        </p>
                    </div>

                    <p style="font-size: 14px; color: #666666; text-align: center; margin-top: 30px;">
                        Questions? Contact us at ${businessEmailDisplay} or <a href="tel:${businessPhoneDisplay.replace(/\s/g, '')}" style="color: #666666; text-decoration: underline;">${businessPhoneDisplay}</a>
                    </p>
                </div>
            </div>
        </body>
        </html>
    `;

    return {
        customerEmailContent,
        businessEmailContent
    };
}

// ============================================================================
// SAVED CART ("save cart for later") EMAIL TEMPLATES
// ============================================================================
// Symbols are ASCII HTML numeric entities on purpose (immune to source
// re-encoding / mojibake) - see the order-confirmation templates above.
export function generateSavedCartEmailTemplates(cart, options = {}) {
    const items = Array.isArray(cart && cart.items) ? cart.items : [];
    const {
        customerName = '',
        checkoutUrl = '#',
        catalogueUrl = '#',
        priceHoldUntil = '',
        businessEmailDisplay = process.env.BUSINESS_EMAIL_TEST || 'info@agcomponents.com.au',
        businessPhoneDisplay = '',
        testingMode = false,
    } = options;

    const money = (n) => `A$${(Number(n) || 0).toFixed(2)}`;
    const lineTotal = (it) =>
        (it && it.type && it.type !== 'website_product')
            ? (Number(it.totalPrice) || 0)
            : (Number(it.price) || 0) * (Number(it.quantity) || 1);
    const estimatedSubtotal = items.reduce((sum, it) => sum + lineTotal(it), 0);
    const esc = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const rows = items.map((it) => `
        <tr>
            <td style="padding: 12px; border-bottom: 1px solid #dee2e6;">${esc(it.name || 'Item')}</td>
            <td style="padding: 12px; border-bottom: 1px solid #dee2e6; text-align: center;">${Number(it.quantity) || 1}</td>
            <td style="padding: 12px; border-bottom: 1px solid #dee2e6; text-align: right;">${money(lineTotal(it))}</td>
        </tr>`).join('');

    const itemsTable = `
        <table style="width: 100%; border-collapse: collapse; margin: 8px 0 4px 0;">
            <thead>
                <tr style="background-color: #f8f9fa;">
                    <th style="padding: 12px; text-align: left; font-size: 13px; color: #333;">Item</th>
                    <th style="padding: 12px; text-align: center; font-size: 13px; color: #333;">Qty</th>
                    <th style="padding: 12px; text-align: right; font-size: 13px; color: #333;">Price</th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
        <p style="text-align: right; font-size: 16px; font-weight: bold; margin: 8px 0; color: #111;">
            Estimated subtotal: ${money(estimatedSubtotal)}
        </p>`;

    const testBanner = testingMode
        ? '<p style="margin: 10px 0 0 0; color: #ffc107; font-size: 14px;">&#x26A0;&#xFE0F; TEST MODE - This is a test cart</p>'
        : '';

    const priceNote = priceHoldUntil
        ? `We&#x2019;ll honour today&#x2019;s pricing until <strong>${esc(priceHoldUntil)}</strong>; after that, current pricing applies. Final totals (incl. GST and shipping) are calculated at checkout.`
        : `Final totals (incl. GST and shipping) are calculated at checkout.`;

    // ---- Customer email --------------------------------------------------------
    const customerEmailContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
        </head>
        <body style="margin: 0; padding: 0; background-color: #f4f4f4; font-family: Arial, Helvetica, sans-serif;">
            <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff;">
                <div style="background: linear-gradient(135deg, #1a1a1a 0%, #333333 100%); padding: 30px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 26px;">&#x1F6D2; Your cart is saved</h1>
                    ${testBanner}
                </div>
                <div style="padding: 30px;">
                    <p style="font-size: 16px; color: #333333;">Hi${customerName ? ' ' + esc(customerName) : ''},</p>
                    <p style="font-size: 15px; color: #555555; line-height: 1.6;">
                        Busy day? No problem. We&#x2019;ve saved the items below so you can pick up right where you
                        left off &#x2014; same cart, same price promise.
                    </p>

                    <h3 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 6px;">Your Saved Items</h3>
                    ${itemsTable}
                    <p style="font-size: 13px; color: #777777; line-height: 1.6;">${priceNote}</p>

                    <div style="text-align: center; margin: 32px 0 8px 0;">
                        <a href="${checkoutUrl}" style="display: inline-block; background-color: #111111; color: #ffffff; text-decoration: none; font-weight: bold; font-size: 16px; padding: 14px 34px; border-radius: 40px; margin: 6px;">Proceed to Checkout</a>
                    </div>
                    <div style="text-align: center; margin: 0 0 8px 0;">
                        <a href="${catalogueUrl}" style="display: inline-block; background-color: #facc15; color: #111111; text-decoration: none; font-weight: bold; font-size: 16px; padding: 14px 34px; border-radius: 40px; margin: 6px;">Continue Shopping</a>
                    </div>

                    <p style="font-size: 13px; color: #999999; text-align: center; margin-top: 24px; line-height: 1.6;">
                        This link will keep your cart${priceHoldUntil ? ' available for the next 30 days' : ''}. If a button doesn&#x2019;t work, copy this link into your browser:<br>
                        <span style="word-break: break-all; color: #666666;">${checkoutUrl}</span>
                    </p>
                    <p style="font-size: 13px; color: #999999; text-align: center; margin-top: 16px;">
                        Questions? Contact us at ${businessEmailDisplay}${businessPhoneDisplay ? ` or <a href="tel:${String(businessPhoneDisplay).replace(/\s/g, '')}" style="color: #666666;">${businessPhoneDisplay}</a>` : ''}.
                    </p>
                </div>
                <div style="background-color: #1a1a1a; padding: 20px; text-align: center;">
                    <p style="color: #ffffff; margin: 0; font-size: 12px;">&#xA9; ${new Date().getFullYear()} FluidPower Group. All rights reserved.</p>
                </div>
            </div>
        </body>
        </html>
    `;

    // ---- Business notification --------------------------------------------------
    const businessEmailContent = `
        <!DOCTYPE html>
        <html>
        <head><meta charset="UTF-8"></head>
        <body style="margin: 0; padding: 0; background-color: #f4f4f4; font-family: Arial, Helvetica, sans-serif;">
            <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff;">
                <div style="background: linear-gradient(135deg, #1a1a1a 0%, #333333 100%); padding: 24px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 22px;">&#x1F6D2; Cart saved for later</h1>
                    ${testBanner}
                </div>
                <div style="padding: 24px;">
                    <p style="font-size: 15px; color: #333333;">
                        <strong>${customerName ? esc(customerName) : 'A customer'}</strong> just saved items to their cart to continue later.
                    </p>
                    ${itemsTable}
                    <p style="font-size: 13px; color: #777777;">No action required &#x2014; this is a heads-up in case they reach out for help completing the order.</p>
                </div>
            </div>
        </body>
        </html>
    `;

    return { customerEmailContent, businessEmailContent };
}
// ============================================================================
// TUBE360 helpers (shared by order, cart and quote-request templates)
// ============================================================================

/** HTML-escape + convert every non-ASCII character to a numeric entity. */
export function tube360Html(value) {
    const escaped = String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    return Array.from(escaped)
        .map((ch) => {
            const cp = ch.codePointAt(0);
            return cp > 127 ? `&#x${cp.toString(16).toUpperCase()};` : ch;
        })
        .join('');
}

const TUBE360_IMAGE_URL = 'https://www.fluidpowergroup.com.au/Tube360.png';

function tube360FormatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
}

/**
 * One-line summary of a cart/order Tube360 line from its configuration
 * (= the server price breakdown: { spec, labels, bending, ... }).
 */
export function tube360SpecSummary(configuration) {
    const c = configuration || {};
    const spec = c.spec || {};
    const labels = c.labels || {};
    const bends = (c.bending && c.bending.count) || (Array.isArray(spec.anglesDeg) ? spec.anglesDeg.length : 0);
    return tube360Html(
        `${labels.material || 'Tube'} - ${labels.od || ''} x ${labels.wallMm || ''} mm wall - ` +
        `${spec.totalLengthMm || '?'} mm - ${bends} bend${bends === 1 ? '' : 's'} - Qty ${spec.quantity || 1}`
    );
}

/** Business-only: full bend schedule table for the fabricator. */
export function tube360BendScheduleHtml(configuration) {
    const c = configuration || {};
    const spec = c.spec || {};
    const labels = c.labels || {};
    const sections = Array.isArray(spec.sectionsMm) ? spec.sectionsMm : [];
    const angles = Array.isArray(spec.anglesDeg) ? spec.anglesDeg : [];
    const rows = [];
    sections.forEach((len, i) => {
        rows.push(`<tr><td style="padding: 4px 8px; border-bottom: 1px solid #eee;">Section ${i + 1}</td><td style="padding: 4px 8px; border-bottom: 1px solid #eee; text-align: right;">${tube360Html(len)} mm</td></tr>`);
        if (i < angles.length) {
            rows.push(`<tr><td style="padding: 4px 8px; border-bottom: 1px solid #eee; color: #b45309;">Bend ${i + 1}</td><td style="padding: 4px 8px; border-bottom: 1px solid #eee; text-align: right; color: #b45309;">${tube360Html(angles[i])}&#xB0;</td></tr>`);
        }
    });
    return `
        <div style="margin: 8px 0 16px 0; font-size: 13px; color: #333;">
            <div><strong>Tube:</strong> ${tube360Html(labels.material)} - ${tube360Html(labels.od)} OD x ${tube360Html(labels.wallMm)} mm wall - SKU ${tube360Html(spec.catalogId)}</div>
            <div><strong>End A:</strong> ${tube360Html(labels.endA)} &#x2022; <strong>End B:</strong> ${tube360Html(labels.endB)}</div>
            <div><strong>Total length:</strong> ${tube360Html(spec.totalLengthMm)} mm &#x2022; <strong>Quantity:</strong> ${tube360Html(spec.quantity)}
                ${angles.length ? `&#x2022; <strong>Bend radius (CLR):</strong> ${tube360Html(spec.bendRadiusMm)} mm` : ''}</div>
            <div style="color: #666; margin-top: 2px;">All bends in a single plane.</div>
            <table style="border-collapse: collapse; margin-top: 6px; min-width: 260px;">${rows.join('')}</table>
        </div>`;
}

/** Plain-text sibling of tube360SpecSummary() - NO html-entity escaping, for
 * use outside HTML (PDF line items, URLs). Same field order/logic, on purpose. */
export function tube360SpecSummaryPlain(labels, spec) {
    const l = labels || {};
    const s = spec || {};
    return `${l.material || 'Tube'} - ${l.od || ''} x ${l.wallMm || ''} mm wall - ` +
        `End A: ${l.endA || 'None'} - End B: ${l.endB || 'None'} - ` +
        `${s.totalLengthMm || '?'} mm - Qty ${s.quantity || 1}`;
}

/**
 * Build the base64url payload + full URL for the Invoice Builder's "Reply with
 * Quote" prefill (see TUBE360_PLAN/SUPPLIER_QUOTE_REPLY_PLAN.md #3). Returns
 * null if `siteBase` wasn't resolvable - callers must handle that (no button,
 * not a broken link).
 */
export function buildInvoiceBuilderQuoteLink({ siteBase, ref, contact, labels, spec, fileNames = [], notes = '' }) {
    if (!siteBase) return null;
    const filesLine = fileNames.length ? `Files: ${fileNames.join(', ')}` : '';
    const notesExcerpt = notes ? `Customer notes: ${notes.length > 200 ? notes.slice(0, 200) + '...' : notes}` : '';
    const itemDescription = [tube360SpecSummaryPlain(labels, spec), filesLine, notesExcerpt]
        .filter(Boolean)
        .join('\n');

    const payload = {
        v: 1,
        ref,
        name: contact.name || '',
        company: contact.companyName || '',
        email: contact.email || '',
        phone: contact.contactNumber || '',
        address: contact.address || '',
        suburb: contact.suburb || '',
        state: contact.state || '',
        postcode: contact.postcode || '',
        itemName: `Custom Bent Tube - Ref ${ref}`,
        itemDescription,
        quantity: Number(spec.quantity) || 1,
    };

    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${siteBase}/invoice-builder?rfq=${encoded}`;
}

// ============================================================================
// TUBE360 QUOTE REQUEST ("Upload your own file") EMAIL TEMPLATES
// ============================================================================
/**
 * @param data { ref, contact, spec: { catalogId, totalLengthMm, quantity },
 *               labels, notes, files: [{ name, size, webUrl }], folderUrl, submittedAt }
 *               (webUrl / folderUrl are SharePoint links - only signed-in staff can open them)
 * @param options { testingMode, businessEmailDisplay }
 * @returns { customerEmailContent, businessEmailContent }
 */
export function generateTube360QuoteEmailTemplates(data, options = {}) {
    const { ref, contact = {}, spec = {}, labels = {}, notes = '', files = [], folderUrl = '', submittedAt, replyQuoteUrl = '' } = data || {};
    const { testingMode = false, businessEmailDisplay = '' } = options;

    const when = tube360Html(new Date(submittedAt || Date.now()).toLocaleString('en-AU', {
        timeZone: 'Australia/Melbourne', dateStyle: 'medium', timeStyle: 'short',
    }));
    const testBanner = testingMode
        ? '<p style="margin: 10px 0 0 0; color: #ffc107; font-size: 14px;">&#x26A0;&#xFE0F; TEST MODE - This is a test quote request</p>'
        : '';

    const specRows = [
        ['Material', labels.material || ''],
        ['Size system', labels.sizeSystem],
        ['Outer diameter', labels.od],
        ['Wall thickness', `${labels.wallMm} mm`],
        ['End A', labels.endA],
        ['End B', labels.endB],
        ['Total length', `${spec.totalLengthMm} mm`],
        ['Quantity', spec.quantity],
        ['Tube SKU', spec.catalogId],
    ].map(([k, v]) => `
        <tr>
            <td style="padding: 8px 12px; border-bottom: 1px solid #dee2e6; color: #666; width: 40%;">${k}</td>
            <td style="padding: 8px 12px; border-bottom: 1px solid #dee2e6; color: #111;"><strong>${tube360Html(v)}</strong></td>
        </tr>`).join('');
    const specTable = `<table style="width: 100%; border-collapse: collapse; margin: 8px 0 16px 0;">${specRows}</table>`;

    const notesBlock = notes
        ? `<h3 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 6px;">Customer notes</h3>
           <p style="font-size: 14px; color: #333; white-space: pre-wrap; background: #fffbeb; border: 1px solid #fde68a; padding: 12px; border-radius: 6px;">${tube360Html(notes)}</p>`
        : '';

    const footer = `
        <div style="background-color: #1a1a1a; padding: 20px; text-align: center;">
            <p style="color: #ffffff; margin: 0; font-size: 12px;">&#xA9; ${new Date().getFullYear()} FluidPower Group. All rights reserved.</p>
        </div>`;

    // ---- Business email: everything, including SharePoint links ---------------
    const fileRowsBusiness = files.map((f) => `
        <tr>
            <td style="padding: 10px 12px; border-bottom: 1px solid #dee2e6;">${tube360Html(f.name)}<br><span style="color: #888; font-size: 12px;">${tube360FormatBytes(f.size)}</span></td>
            <td style="padding: 10px 12px; border-bottom: 1px solid #dee2e6; text-align: right;">
                <a href="${tube360Html(f.webUrl)}" style="display: inline-block; background-color: #facc15; color: #111111; text-decoration: none; font-weight: bold; font-size: 14px; padding: 8px 18px; border-radius: 30px;">Open</a>
            </td>
        </tr>`).join('');
    const folderButton = folderUrl
        ? `<div style="text-align: center; margin: 8px 0 12px 0;"><a href="${tube360Html(folderUrl)}" style="display: inline-block; background-color: #111111; color: #ffffff; text-decoration: none; font-weight: bold; font-size: 15px; padding: 12px 28px; border-radius: 40px;">Open quote folder in SharePoint</a></div>`
        : '';
    const replyQuoteButton = replyQuoteUrl
        ? `<p style="font-size: 12px; color: #999; margin: 0 0 4px 0; text-align: center;">Opens our quote builder pre-filled with this customer's details.</p>
           <div style="text-align: center; margin: 8px 0 20px 0;"><a href="${tube360Html(replyQuoteUrl)}" style="display: inline-block; background-color: #facc15; color: #111111; text-decoration: none; font-weight: bold; font-size: 15px; padding: 12px 28px; border-radius: 40px;">Reply with Quote &#8594;</a></div>`
        : '';

    const businessEmailContent = `
        <!DOCTYPE html>
        <html>
        <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head>
        <body style="margin: 0; padding: 0; background-color: #f4f4f4; font-family: Arial, Helvetica, sans-serif;">
            <div style="max-width: 640px; margin: 0 auto; background-color: #ffffff;">
                <div bgcolor="#1a1a1a" style="background: linear-gradient(135deg, #1a1a1a 0%, #333333 100%); background-color: #1a1a1a; padding: 26px; text-align: center;">
                    <h1 style="color: #ffffff !important; margin: 0; font-size: 22px;">&#x1F4CE; Tube360 quote request</h1>
                    <p style="color: #facc15 !important; margin: 8px 0 0 0; font-size: 16px; font-weight: bold;">${tube360Html(ref)}</p>
                    ${testBanner}
                </div>
                <div style="padding: 24px;">
                    <p style="font-size: 14px; color: #555;">Submitted ${when}. <strong>No payment has been taken.</strong> Review the drawing and reply to this email to send the customer a quote &#x2014; replies go straight to the customer.</p>

                    <h3 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 6px;">Customer</h3>
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px; font-size: 14px;">
                        <tr><td style="padding: 6px 12px; color: #666; width: 40%;">Name</td><td style="padding: 6px 12px;"><strong>${tube360Html(contact.name)}</strong></td></tr>
                        ${contact.companyName ? `<tr><td style="padding: 6px 12px; color: #666;">Company</td><td style="padding: 6px 12px;">${tube360Html(contact.companyName)}</td></tr>` : ''}
                        <tr><td style="padding: 6px 12px; color: #666;">Email</td><td style="padding: 6px 12px;"><a href="mailto:${tube360Html(contact.email)}" style="color: #2563eb;">${tube360Html(contact.email)}</a></td></tr>
                        <tr><td style="padding: 6px 12px; color: #666;">Phone</td><td style="padding: 6px 12px;"><a href="tel:${tube360Html(contact.contactNumber)}" style="color: #2563eb;">${tube360Html(contact.contactNumber)}</a></td></tr>
                        <tr><td style="padding: 6px 12px; color: #666;">Address</td><td style="padding: 6px 12px;">${tube360Html(contact.address)}, ${tube360Html(contact.suburb)} ${tube360Html(contact.state)} ${tube360Html(contact.postcode)}</td></tr>
                    </table>

                    <h3 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 6px;">Uploaded files (${files.length})</h3>
                    ${folderButton}
                    ${replyQuoteButton}
                    <table style="width: 100%; border-collapse: collapse; margin-bottom: 6px; font-size: 14px;">${fileRowsBusiness}</table>
                    <p style="font-size: 12px; color: #999; margin-top: 4px;">These links open in the business SharePoint and only work for FluidPower staff signed in to Microsoft 365. The files stay there until you delete them.</p>

                    <h3 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 6px;">Tube specification</h3>
                    ${specTable}
                    ${notesBlock}
                </div>
                ${footer}
            </div>
        </body>
        </html>`;

    // ---- Customer email: confirmation, file NAMES only (never links) ---------
    const fileRowsCustomer = files.map((f) => `
        <li style="margin: 4px 0; color: #333;">&#x2705; ${tube360Html(f.name)} <span style="color: #888; font-size: 12px;">(${tube360FormatBytes(f.size)})</span></li>`).join('');

    const customerEmailContent = `
        <!DOCTYPE html>
        <html>
        <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head>
        <body style="margin: 0; padding: 0; background-color: #f4f4f4; font-family: Arial, Helvetica, sans-serif;">
            <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff;">
                <div bgcolor="#1a1a1a" style="background: linear-gradient(135deg, #1a1a1a 0%, #333333 100%); background-color: #1a1a1a; padding: 30px; text-align: center;">
                    <img src="${TUBE360_IMAGE_URL}" alt="Tube360" style="width: 90px; height: auto; margin-bottom: 8px;">
                    <h1 style="color: #ffffff !important; margin: 0; font-size: 24px;">We&#x2019;ve received your drawing</h1>
                    ${testBanner}
                </div>
                <div style="padding: 30px;">
                    <p style="font-size: 16px; color: #333;">Hi ${tube360Html(contact.name)},</p>
                    <p style="font-size: 15px; color: #555; line-height: 1.6;">
                        Thanks for sending us your Tube360 request. Your file${files.length === 1 ? ' has' : 's have'} been uploaded successfully.
                    </p>
                    <div style="background-color: #f8f9fa; border-left: 4px solid #facc15; padding: 14px; margin: 18px 0;">
                        <p style="margin: 4px 0; color: #333;"><strong>Reference:</strong> ${tube360Html(ref)}</p>
                        <p style="margin: 4px 0; color: #333;"><strong>Submitted:</strong> ${when}</p>
                    </div>

                    <h3 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 6px;">Files received</h3>
                    <ul style="padding-left: 18px; margin: 8px 0 16px 0;">${fileRowsCustomer}</ul>

                    <h3 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 6px;">Your tube details</h3>
                    ${specTable}
                    ${notes ? `<p style="font-size: 14px; color: #555;"><strong>Your notes:</strong><br><span style="white-space: pre-wrap;">${tube360Html(notes)}</span></p>` : ''}

                    <h3 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 6px;">What happens next</h3>
                    <p style="font-size: 15px; color: #555; line-height: 1.6;">
                        Our team will review your drawing and email you a quote at <strong>${tube360Html(contact.email)}</strong>,
                        usually within <strong>1 business day</strong>. <strong>No payment has been taken</strong> &#x2014; you only pay once you&#x2019;ve accepted the quote.
                    </p>
                    <p style="font-size: 13px; color: #999; text-align: center; margin-top: 24px;">
                        Questions? Reply to this email or contact us at ${tube360Html(businessEmailDisplay)} and quote ${tube360Html(ref)}.
                    </p>
                </div>
                ${footer}
            </div>
        </body>
        </html>`;

    return { customerEmailContent, businessEmailContent };
}
