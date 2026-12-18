// lib/sheets/orders-sheet.js
// ============================================================================
// Website orders in the Invoice Tracker spreadsheet, one row per order.
//   "Website Orders"        real orders
//   "Website Orders (Test)" sandbox PayPal / TESTING_MODE orders
// Both tabs and their headings are created on first use. Columns are matched by
// HEADING TEXT, so columns can be moved or extra ones added in the sheet; only
// renaming a heading breaks its column.
//
// Plain Google Sheets REST calls with a service-account token (no extra npm
// package). Env: INVOICE_SHEET_ID, GOOGLE_PROJECT_ID, GOOGLE_PRIVATE_KEY,
// GOOGLE_CLIENT_EMAIL (same service account as the frontend's invoice tracker).
//
// Values are written RAW so nothing a customer types can run as a formula.
// ============================================================================

const crypto = require('crypto');

const TAB_LIVE = 'Website Orders';
const TAB_TEST = 'Website Orders (Test)';
const TIMEOUT_MS = 8000;

const COLUMNS = [
  'Order number', 'Date and time', 'Invoice number',
  'Name', 'Company', 'Email', 'Phone',
  'Items', 'Quantity', 'Products', 'Hose360', 'Trac360', 'Function360', 'Tube360',
  'Delivery', 'Pickup',
  'Subtotal', 'Shipping', 'GST', 'Total paid', 'PayPal transaction ID',
  'Date despatched', 'Courier', 'Tracking number', 'Ready for pickup',
  'Notes',
];

function isOrdersSheetConfigured() {
  return Boolean(
    process.env.INVOICE_SHEET_ID && process.env.GOOGLE_CLIENT_EMAIL && process.env.GOOGLE_PRIVATE_KEY
  );
}

/** "2026-12-16 14:05" Melbourne time: sorts correctly as text. */
function sheetTimestamp(date = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne' }).format(date);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Australia/Melbourne', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
  return `${day} ${time}`;
}

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** One order -> { heading: value }. */
function buildOrderRow({
  orderNumber, userDetails = {}, fulfilment, totals = {}, paypalCaptureID,
  websiteProducts = [], pwaOrders = [], trac360Orders = [], function360Orders = [], tube360Orders = [],
}) {
  const u = userDetails;
  const isPickup = fulfilment === 'pickup';
  const quantities = websiteProducts.map((p) => Number(p.quantity) || 1);
  const units = quantities.reduce((sum, q) => sum + q, 0);
  const address = [u.address, u.city, [u.state, u.postcode].filter(Boolean).join(' '), u.country]
    .filter(Boolean).join(', ');
  return {
    'Order number': String(orderNumber),
    'Date and time': sheetTimestamp(),
    'Invoice number': `INV-${orderNumber}`,
    'Name': [u.firstName, u.lastName].filter(Boolean).join(' '),
    'Company': u.companyName || '',
    'Email': u.email || '',
    'Phone': String(u.phone || ''),
    // Website products only; Quantity lists theirs in the same order.
    'Items': websiteProducts.map((p) => p.name).join(', '),
    'Quantity': quantities.length === 1 ? quantities[0] : quantities.join(', '),
    'Products': units || '',
    'Hose360': pwaOrders.length || '',
    'Trac360': trac360Orders.length || '',
    'Function360': function360Orders.length || '',
    'Tube360': tube360Orders.length || '',
    'Delivery': isPickup ? '' : address,
    'Pickup': isPickup ? 'Yes' : '',
    'Subtotal': money(totals.subtotal),
    'Shipping': money(totals.shipping),
    'GST': money(totals.gst),
    'Total paid': money(totals.total),
    'PayPal transaction ID': paypalCaptureID || '',
  };
}

// ---- Google REST -----------------------------------------------------------

let cachedToken = null;

async function getToken() {
  if (cachedToken && cachedToken.expires > Date.now()) return cachedToken.value;
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: process.env.GOOGLE_CLIENT_EMAIL,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const key = process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n');
  const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(`Google sign-in failed: ${data.error_description || res.status}`);
  cachedToken = { value: data.access_token, expires: Date.now() + 50 * 60 * 1000 };
  return cachedToken.value;
}

async function sheetsApi(path, { method = 'GET', body } = {}) {
  const token = await getToken();
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${process.env.INVOICE_SHEET_ID}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google Sheets ${res.status}: ${data.error?.message || 'request failed'}`);
  return data;
}

const range = (tab, a1) => encodeURIComponent(a1 ? `'${tab}'!${a1}` : `'${tab}'`);

function columnLetter(index) {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Create the tab and headings if needed; returns all rows (headings first). */
async function readTab(tab) {
  const meta = await sheetsApi('?fields=sheets.properties.title');
  if (!(meta.sheets || []).some((s) => s.properties.title === tab)) {
    try {
      await sheetsApi(':batchUpdate', {
        method: 'POST',
        body: { requests: [{ addSheet: { properties: { title: tab, gridProperties: { frozenRowCount: 1, columnCount: 30 } } } }] },
      });
    } catch (err) {
      if (!/already exists/i.test(err.message)) throw err; // two first orders at once
    }
  }
  const rows = (await sheetsApi(`/values/${range(tab)}`)).values || [];
  const headings = (rows[0] || []).map((h) => String(h).trim());
  const missing = COLUMNS.filter((c) => !headings.includes(c));
  if (missing.length) {
    const all = [...headings, ...missing];
    await sheetsApi(`/values/${range(tab, 'A1')}?valueInputOption=RAW`, { method: 'PUT', body: { values: [all] } });
    rows[0] = all;
  } else {
    rows[0] = headings;
  }
  return rows;
}

function findRow(rows, orderNumber) {
  const col = rows[0].indexOf('Order number');
  return rows.findIndex((r, i) => i > 0 && String(r[col] || '').trim() === String(orderNumber));
}

/** Add the order's row (once: a repeated call for the same order does nothing). */
async function appendOrderRow(row, { test }) {
  const tab = test ? TAB_TEST : TAB_LIVE;
  const rows = await readTab(tab);
  if (findRow(rows, row['Order number']) > 0) return;
  await sheetsApi(`/values/${range(tab, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: 'POST',
    body: { values: [rows[0].map((h) => row[h] ?? '')] },
  });
}

/** Set some cells of an existing order's row. Throws if the order has no row. */
async function updateOrderRow(orderNumber, values, { test }) {
  const tab = test ? TAB_TEST : TAB_LIVE;
  const rows = await readTab(tab);
  const index = findRow(rows, orderNumber);
  if (index < 1) throw new Error(`Order ${orderNumber} has no row in "${tab}"`);
  const data = Object.entries(values).map(([heading, value]) => ({
    range: `'${tab}'!${columnLetter(rows[0].indexOf(heading))}${index + 1}`,
    values: [[value]],
  }));
  await sheetsApi('/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW', data } });
}

module.exports = {
  COLUMNS, TAB_LIVE, TAB_TEST,
  isOrdersSheetConfigured, sheetTimestamp, buildOrderRow, appendOrderRow, updateOrderRow,
};
