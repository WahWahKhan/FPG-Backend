// lib/pickup-link.js
// ============================================================================
// Signed "Mark ready for pickup" link for the business order email.
// ----------------------------------------------------------------------------
// The link carries the order number plus an HMAC-SHA256 signature made with
// PICKUP_LINK_SECRET (backend env var, server-only). Without the secret the
// link cannot be forged, so only someone holding the business email can use
// it. If PICKUP_LINK_SECRET is not set, no link is made and the endpoint
// refuses every request (fails closed).
//
// Link base, first one set wins:
//   1. PICKUP_LINK_BASE_URL - optional manual override.
//   2. VERCEL_PROJECT_PRODUCTION_URL - set automatically by Vercel: the
//      project's production address (e.g. fpg-backend.vercel.app). It always
//      serves the NEWEST backend, so buttons in old emails keep working after
//      later deploys. Preferred over VERCEL_URL, which is one fixed deployment.
//   3. VERCEL_URL - this exact deployment (also automatic on Vercel).
//   4. API_BASE_URL / lib/backend-url.js fallbacks - local development.
// ============================================================================

const crypto = require('crypto');
const { getBackendCallbackUrl } = require('./backend-url');

const ENDPOINT = '/api/orders/ready-for-pickup';
const DESPATCH_ENDPOINT = '/api/orders/despatch'; // delivery orders, same secret

function isPickupLinkConfigured() {
  return Boolean(process.env.PICKUP_LINK_SECRET);
}

// The purpose is part of the signature, so one button's link can't open the other.
function sign(purpose, orderNumber) {
  return crypto
    .createHmac('sha256', process.env.PICKUP_LINK_SECRET || '')
    .update(`${purpose}:${String(orderNumber)}`)
    .digest('hex');
}

function signPickupOrder(orderNumber) {
  return sign('pickup-ready', orderNumber);
}

function verify(purpose, orderNumber, sig) {
  if (!isPickupLinkConfigured() || typeof orderNumber !== 'string' || typeof sig !== 'string') return false;
  const expected = Buffer.from(sign(purpose, orderNumber), 'hex');
  const given = Buffer.from(sig, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const verifyPickupSignature = (orderNumber, sig) => verify('pickup-ready', orderNumber, sig);
const verifyDespatchSignature = (orderNumber, sig) => verify('despatch', orderNumber, sig);

// Accepts "host", "host/" or "https://host" and returns "https://host".
function asOrigin(value) {
  const v = String(value || '').trim().replace(/\/+$/, '');
  if (!v) return '';
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

function linkBase(endpoint) {
  const base =
    asOrigin(process.env.PICKUP_LINK_BASE_URL) ||
    asOrigin(process.env.VERCEL_PROJECT_PRODUCTION_URL) ||
    asOrigin(process.env.VERCEL_URL) ||
    (process.env.API_BASE_URL || '').replace(/\/+$/, '');
  return base ? `${base}${endpoint}` : getBackendCallbackUrl(endpoint);
}

/** Full signed URL, or '' when PICKUP_LINK_SECRET is not set. */
function buildPickupReadyUrl(orderNumber) {
  if (!isPickupLinkConfigured() || !orderNumber) return '';
  const qs = new URLSearchParams({ order: String(orderNumber), sig: signPickupOrder(orderNumber) });
  return `${linkBase(ENDPOINT)}?${qs.toString()}`;
}

/** Full signed "Mark despatched" URL, or '' when PICKUP_LINK_SECRET is not set. */
function buildDespatchUrl(orderNumber) {
  if (!isPickupLinkConfigured() || !orderNumber) return '';
  const qs = new URLSearchParams({ order: String(orderNumber), sig: sign('despatch', orderNumber) });
  return `${linkBase(DESPATCH_ENDPOINT)}?${qs.toString()}`;
}

module.exports = {
  isPickupLinkConfigured, signPickupOrder, verifyPickupSignature, verifyDespatchSignature,
  buildPickupReadyUrl, buildDespatchUrl,
};
