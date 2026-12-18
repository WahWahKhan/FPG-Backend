// pages/api/orders/ready-for-pickup.js
// ============================================================================
// "Mark ready for pickup" — opened from the button in the business order email
// of a "Pick up from our store" website order.
// ----------------------------------------------------------------------------
//   GET  ?order=&sig=   shows a confirm page ONLY. It never sends anything:
//                       mail scanners (e.g. Outlook Safe Links) open links in
//                       emails automatically, and that must not email the
//                       customer.
//   POST order, sig     (the confirm page's button) emails the customer that
//                       the order is ready and marks the record ready.
//                       A second press says "already sent" unless the
//                       "send again" button is used (resend=1).
//
// Protected by the HMAC signature in the link (lib/pickup-link.js). The order
// record is written by capture-order.js (lib/quote-store.js, 90-day TTL).
// Mail: Microsoft Graph first, Postmark backup (same order as order emails).
// ============================================================================

import { verifyPickupSignature, isPickupLinkConfigured } from '../../../lib/pickup-link';
import * as quoteStore from '../../../lib/quote-store';
import { generatePickupReadyEmailTemplate } from '../../../lib/qstash-helper';
import { page, esc, melbourne, sendCustomerEmail } from '../../../lib/order-actions';
import { TESTING_MODE } from '../../../lib/graph-mail';
import { isOrdersSheetConfigured, updateOrderRow, sheetTimestamp } from '../../../lib/sheets/orders-sheet';

function orderDetailsHtml(record) {
    return `<dl>
  <dt>Order</dt><dd>#${esc(record.orderNumber)}</dd>
  <dt>Customer</dt><dd>${esc(record.customerName || '-')}</dd>
  ${record.company ? `<dt>Company</dt><dd>${esc(record.company)}</dd>` : ''}
  <dt>Email</dt><dd>${esc(record.customerEmail || '-')}</dd>
  ${record.phone ? `<dt>Phone</dt><dd>${esc(record.phone)}</dd>` : ''}
  <dt>Total paid</dt><dd>A$${esc(Number(record.total || 0).toFixed(2))}</dd>
</dl>`;
}

function confirmForm(orderNumber, sig, { resend = false, label }) {
    return `<form method="POST">
  <input type="hidden" name="order" value="${esc(orderNumber)}">
  <input type="hidden" name="sig" value="${esc(sig)}">
  ${resend ? '<input type="hidden" name="resend" value="1">' : ''}
  <button type="submit" class="${resend ? 'secondary' : 'primary'}">${esc(label)}</button>
</form>`;
}

async function sendReadyEmail(record) {
    const { subject, html } = generatePickupReadyEmailTemplate({
        orderNumber: record.orderNumber,
        customerName: record.customerName,
        testingMode: TESTING_MODE,
    });
    return sendCustomerEmail({ to: record.customerEmail, subject, html, tag: 'pickup-ready' });
}

export default async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader('Allow', ['GET', 'POST']);
        return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
    }

    const src = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    const orderNumber = typeof src.order === 'string' ? src.order.trim() : '';
    const sig = typeof src.sig === 'string' ? src.sig.trim() : '';

    if (!isPickupLinkConfigured()) {
        return page(res, 503, 'Not set up', '<div class="err">The ready-for-pickup button is not set up on the server yet (PICKUP_LINK_SECRET is missing). Please email the customer directly.</div>');
    }
    if (!orderNumber || !sig || !verifyPickupSignature(orderNumber, sig)) {
        return page(res, 403, 'Link not valid', '<div class="err">This link is not valid. Use the "Mark ready for pickup" button in the order email.</div>');
    }
    if (!quoteStore.isConfigured()) {
        return page(res, 503, 'Temporarily unavailable', '<div class="err">The order store is not available right now. Please try again shortly, or email the customer directly.</div>');
    }

    let record;
    try {
        record = await quoteStore.getPickupOrder(orderNumber);
    } catch (err) {
        console.error('❌ Pickup record lookup failed:', err.message);
        return page(res, 503, 'Temporarily unavailable', '<div class="err">Could not load the order just now. Please try again shortly.</div>');
    }
    if (!record || record.fulfilment === 'delivery') {
        return page(res, 404, 'Order not found', `<div class="err">No pickup record was found for order #${esc(orderNumber)}. Records are kept for 90 days. Please email the customer directly.</div>`);
    }
    if (!record.customerEmail) {
        return page(res, 422, 'No customer email', `${orderDetailsHtml(record)}<div class="err">This order has no customer email address. Please phone the customer.</div>`);
    }

    const alreadySent = record.status === 'ready';

    // ---- GET: confirm page only (never sends) -----------------------------
    if (req.method === 'GET') {
        if (alreadySent) {
            return page(res, 200, 'Already marked ready', `${orderDetailsHtml(record)}
<div class="ok">The customer was emailed that this order is ready on ${esc(melbourne(record.readyAt))}.</div>
${confirmForm(orderNumber, sig, { resend: true, label: 'Send the ready email again' })}`);
        }
        return page(res, 200, 'Mark ready for pickup', `${orderDetailsHtml(record)}
<div class="note">Pressing the button emails the customer that the order is ready to collect, with our address and opening hours.</div>
${confirmForm(orderNumber, sig, { label: 'Send "ready for pickup" email' })}`);
    }

    // ---- POST: send ----------------------------------------------------------
    const resend = src.resend === '1' || src.resend === 1 || src.resend === true;
    if (alreadySent && !resend) {
        return page(res, 200, 'Already marked ready', `${orderDetailsHtml(record)}
<div class="ok">Nothing sent: the customer was already emailed on ${esc(melbourne(record.readyAt))}.</div>
${confirmForm(orderNumber, sig, { resend: true, label: 'Send the ready email again' })}`);
    }

    let locked = false;
    try {
        locked = await quoteStore.acquirePickupSendLock(orderNumber);
    } catch (err) {
        console.error('❌ Pickup send lock failed:', err.message);
    }
    if (!locked) {
        return page(res, 409, 'Already sending', '<div class="note">This email is already being sent (the button was pressed twice). Refresh this page in a minute to check.</div>');
    }

    try {
        const { via } = await sendReadyEmail(record);
        const updated = await quoteStore.markPickupReady(orderNumber, { readyEmailVia: via });
        console.log(`✅ Ready-for-pickup email sent for ${orderNumber} via ${via}`);
        let sheetNote = '';
        if (isOrdersSheetConfigured()) {
            const readyTime = sheetTimestamp(new Date(updated.readyAt));
            try {
                await updateOrderRow(orderNumber, { 'Ready for pickup': readyTime }, { test: updated.testOrder });
                sheetNote = '<p>The order sheet has been updated.</p>';
            } catch (sheetErr) {
                console.error(`⚠️ Ready time not written to the sheet for ${orderNumber}:`, sheetErr.message);
                sheetNote = `<div class="note">The order sheet could not be updated. Please type ${esc(readyTime)} into the "Ready for pickup" column of its row.</div>`;
            }
        }
        return page(res, 200, 'Customer emailed', `${orderDetailsHtml(updated)}
<div class="ok">Done. ${esc(record.customerEmail)} has been emailed that order #${esc(orderNumber)} is ready to collect.</div>
<p>When they collect, check the order number or their confirmation email.</p>
${sheetNote}`);
    } catch (err) {
        console.error(`❌ Ready-for-pickup email failed for ${orderNumber}:`, err.message);
        return page(res, 502, 'Email not sent', `${orderDetailsHtml(record)}
<div class="err">The email could not be sent just now. Nothing was marked ready. Please try again, or email the customer directly.</div>
${confirmForm(orderNumber, sig, { resend: alreadySent, label: 'Try again' })}`);
    } finally {
        try { await quoteStore.releasePickupSendLock(orderNumber); } catch { /* lock expires in 60s anyway */ }
    }
}
