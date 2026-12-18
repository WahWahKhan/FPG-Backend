// pages/api/orders/despatch.js
// ============================================================================
// "Mark despatched" — opened from the button in the business order email of a
// delivery website order.
//   GET  ?order=&sig=  shows the form ONLY; it never sends (mail scanners open
//                      links in emails by themselves).
//   POST               emails the customer the courier + tracking numbers and
//                      fills the order's row in the sheet. Sending again (a
//                      correction or a later parcel) needs resend=1, which only
//                      the prefilled "send updated details" form carries.
// Protected by the HMAC signature in the link (lib/pickup-link.js). The order
// record is written by capture-order.js (lib/quote-store.js, 90-day TTL).
// ============================================================================

import { verifyDespatchSignature, isPickupLinkConfigured } from '../../../lib/pickup-link';
import * as quoteStore from '../../../lib/quote-store';
import { generateDespatchEmailTemplate } from '../../../lib/qstash-helper';
import { page, esc, melbourne, sendCustomerEmail } from '../../../lib/order-actions';
import { TESTING_MODE } from '../../../lib/graph-mail';
import { isOrdersSheetConfigured, updateOrderRow } from '../../../lib/sheets/orders-sheet';

const COURIERS = ['AusPost', 'StarTrack', 'Other'];
// StarTrack consignments are tracked on Australia Post's tracker.
const TRACKING_PAGE = 'https://auspost.com.au/mypost/track/details/';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne' }).format(new Date());
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Read and check the form. Returns { values, error }. */
function readForm(body) {
    const values = {
        date: clean(body.date, 10),
        courier: clean(body.courier, 20),
        otherCourier: clean(body.otherCourier, 60),
        tracking: clean(body.tracking, 1000),
        message: clean(body.message, 600),
    };
    values.numbers = values.tracking.split(/[\n,;]+/).map((n) => n.trim()).filter(Boolean);
    let error = '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.date)) error = 'Choose the date despatched.';
    else if (!COURIERS.includes(values.courier)) error = 'Choose a courier.';
    else if (values.courier === 'Other' && !values.otherCourier) error = 'Type the courier’s name, so the customer knows who to track with.';
    else if (!values.numbers.length) error = 'Enter at least one tracking number.';
    return { values, error };
}

function orderDetailsHtml(record) {
    return `<dl>
  <dt>Order</dt><dd>#${esc(record.orderNumber)}</dd>
  <dt>Customer</dt><dd>${esc(record.customerName || '-')}</dd>
  ${record.company ? `<dt>Company</dt><dd>${esc(record.company)}</dd>` : ''}
  <dt>Email</dt><dd>${esc(record.customerEmail || '-')}</dd>
  ${record.phone ? `<dt>Phone</dt><dd>${esc(record.phone)}</dd>` : ''}
  ${record.address ? `<dt>Deliver to</dt><dd>${esc(record.address)}</dd>` : ''}
  <dt>Total paid</dt><dd>A$${esc(Number(record.total || 0).toFixed(2))}</dd>
</dl>`;
}

function despatchForm(orderNumber, sig, values = {}, { resend = false } = {}) {
    const courier = values.courier || 'AusPost';
    return `<form method="POST">
  <input type="hidden" name="order" value="${esc(orderNumber)}">
  <input type="hidden" name="sig" value="${esc(sig)}">
  ${resend ? '<input type="hidden" name="resend" value="1">' : ''}
  <label for="date">Date despatched</label>
  <input type="date" id="date" name="date" required value="${esc(values.date || today())}">
  <label for="courier">Courier</label>
  <select id="courier" name="courier">
    ${COURIERS.map((c) => `<option value="${c}"${c === courier ? ' selected' : ''}>${c}</option>`).join('')}
  </select>
  <div id="otherBox">
    <label for="otherCourier">Courier name (if Other)</label>
    <input id="otherCourier" name="otherCourier" maxlength="60" value="${esc(values.otherCourier || '')}">
  </div>
  <label for="tracking">Tracking number(s)</label>
  <textarea id="tracking" name="tracking" rows="3" required>${esc(values.tracking || '')}</textarea>
  <p class="hint">More than one parcel: put each number on its own line.</p>
  <label for="message">Message to the customer (optional)</label>
  <textarea id="message" name="message" rows="2" maxlength="600">${esc(values.message || '')}</textarea>
  <button type="submit" class="primary">${resend ? 'Send updated details' : 'Send despatch email'}</button>
</form>
<script>
  var c = document.getElementById('courier'), box = document.getElementById('otherBox');
  function toggle() { box.style.display = c.value === 'Other' ? '' : 'none'; document.getElementById('otherCourier').required = c.value === 'Other'; }
  c.addEventListener('change', toggle); toggle();
</script>`;
}

export default async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader('Allow', ['GET', 'POST']);
        return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
    }

    const src = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    const orderNumber = clean(src.order, 80);
    const sig = clean(src.sig, 128);
    const fail = (status, title, message) => page(res, status, title, `<div class="err">${message}</div>`);

    if (!isPickupLinkConfigured()) {
        return fail(503, 'Not set up', 'The despatch button is not set up on the server yet (PICKUP_LINK_SECRET is missing). Please email the customer directly.');
    }
    if (!orderNumber || !sig || !verifyDespatchSignature(orderNumber, sig)) {
        return fail(403, 'Link not valid', 'This link is not valid. Use the "Mark despatched" button in the order email.');
    }
    if (!quoteStore.isConfigured()) {
        return fail(503, 'Temporarily unavailable', 'The order store is not available right now. Please try again shortly, or email the customer directly.');
    }

    let record;
    try {
        record = await quoteStore.getPickupOrder(orderNumber);
    } catch (err) {
        console.error('❌ Order record lookup failed:', err.message);
        return fail(503, 'Temporarily unavailable', 'Could not load the order just now. Please try again shortly.');
    }
    if (!record || record.fulfilment !== 'delivery') {
        return fail(404, 'Order not found', `No delivery record was found for order #${esc(orderNumber)}. Records are kept for 90 days. Please email the customer directly.`);
    }
    if (!record.customerEmail) {
        return page(res, 422, 'No customer email', `${orderDetailsHtml(record)}<div class="err">This order has no customer email address. Please phone the customer.</div>`);
    }

    const sent = record.status === 'despatched' ? record.despatch : null;
    const alreadyBanner = sent
        ? `<div class="ok">The customer was emailed on ${esc(melbourne(record.despatchedAt))}. To correct a number or add a parcel, edit below and send again.</div>`
        : '';

    if (req.method === 'GET') {
        return page(res, 200, sent ? 'Already despatched' : 'Mark despatched',
            `${orderDetailsHtml(record)}${alreadyBanner}${despatchForm(orderNumber, sig, sent || {}, { resend: Boolean(sent) })}`);
    }

    const resend = src.resend === '1';
    if (sent && !resend) {
        return page(res, 200, 'Already despatched',
            `${orderDetailsHtml(record)}<div class="note">Nothing sent: this order was already marked despatched.</div>${alreadyBanner}${despatchForm(orderNumber, sig, sent, { resend: true })}`);
    }

    const { values, error } = readForm(src);
    if (error) {
        return page(res, 400, 'Please check the form',
            `${orderDetailsHtml(record)}<div class="err">${esc(error)}</div>${despatchForm(orderNumber, sig, values, { resend: Boolean(sent) })}`);
    }

    let locked = false;
    try {
        locked = await quoteStore.acquirePickupSendLock(orderNumber);
    } catch (err) {
        console.error('❌ Despatch send lock failed:', err.message);
    }
    if (!locked) {
        return page(res, 409, 'Already sending', '<div class="note">This email is already being sent (the button was pressed twice). Refresh this page in a minute to check.</div>');
    }

    try {
        const courierName = values.courier === 'Other' ? values.otherCourier : values.courier;
        const { subject, html } = generateDespatchEmailTemplate({
            orderNumber,
            customerName: record.customerName,
            address: record.address,
            despatchDate: values.date,
            courier: courierName,
            trackingNumbers: values.numbers,
            trackingPage: values.courier === 'Other' ? '' : TRACKING_PAGE,
            message: values.message,
            testingMode: TESTING_MODE,
        });
        const { via } = await sendCustomerEmail({ to: record.customerEmail, subject, html, tag: 'order-despatched' });

        const { numbers, ...saved } = values;
        await quoteStore.markDespatched(orderNumber, { ...saved, via });
        console.log(`✅ Despatch email sent for ${orderNumber} via ${via}`);

        let sheetNote = '';
        if (isOrdersSheetConfigured()) {
            try {
                await updateOrderRow(orderNumber, {
                    'Date despatched': values.date,
                    'Courier': courierName,
                    'Tracking number': numbers.join(', '),
                }, { test: record.testOrder });
                sheetNote = '<p>The order sheet has been updated.</p>';
            } catch (sheetErr) {
                console.error(`⚠️ Despatch details not written to the sheet for ${orderNumber}:`, sheetErr.message);
                sheetNote = `<div class="note">The order sheet could not be updated. Please type these into its row: ${esc(values.date)}, ${esc(courierName)}, ${esc(numbers.join(', '))}.</div>`;
            }
        }

        return page(res, 200, 'Customer emailed', `${orderDetailsHtml(record)}
<div class="ok">Done. ${esc(record.customerEmail)} has been sent the ${esc(courierName)} tracking ${numbers.length > 1 ? 'numbers' : 'number'} ${esc(numbers.join(', '))}.</div>
${sheetNote}`);
    } catch (err) {
        console.error(`❌ Despatch email failed for ${orderNumber}:`, err.message);
        return page(res, 502, 'Email not sent', `${orderDetailsHtml(record)}
<div class="err">The email could not be sent just now. Please try again, or email the customer directly.</div>
${despatchForm(orderNumber, sig, values, { resend: Boolean(sent) })}`);
    } finally {
        try { await quoteStore.releasePickupSendLock(orderNumber); } catch { /* lock expires in 60s anyway */ }
    }
}
