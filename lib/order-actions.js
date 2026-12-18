// lib/order-actions.js
// ============================================================================
// Shared by the two buttons in the business order email
// (pages/api/orders/ready-for-pickup.js and despatch.js): the small HTML page
// they show, and sending the customer email (Microsoft Graph, then Postmark).
// ============================================================================

import { businessEmail, isMailConfigured, getGraphAccessToken, sendGraphMail, TESTING_MODE } from './graph-mail';
import { sendPostmarkEmail, isPostmarkConfigured } from './email/postmark';

export const esc = (v) =>
    String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

export const melbourne = (iso) => {
    try {
        return new Date(iso).toLocaleString('en-AU', {
            timeZone: 'Australia/Melbourne',
            day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
        });
    } catch {
        return iso || '';
    }
};

export function page(res, status, title, bodyHtml) {
    res.status(status);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style>
  body { margin: 0; font-family: Arial, sans-serif; background: #f4f4f4; color: #222; }
  .card { max-width: 520px; margin: 32px auto; background: #fff; border-radius: 14px; overflow: hidden; box-shadow: 0 2px 10px rgba(0,0,0,.08); }
  .head { background: #111; color: #ECB444; padding: 22px 24px; font-size: 20px; font-weight: bold; }
  .body { padding: 22px 24px; line-height: 1.5; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 6px 14px; margin: 16px 0; }
  dt { color: #666; } dd { margin: 0; font-weight: bold; }
  label { display: block; margin: 14px 0 4px; font-weight: bold; }
  input, select, textarea { box-sizing: border-box; width: 100%; padding: 11px; font-size: 16px; font-family: inherit; border: 1px solid #bbb; border-radius: 8px; background: #fff; }
  .hint { color: #666; font-size: 13px; margin: 4px 0 0; }
  button { font-size: 16px; font-weight: bold; border: 0; border-radius: 999px; padding: 13px 26px; cursor: pointer; width: 100%; margin-top: 18px; }
  .primary { background: #ECB444; color: #111; } .secondary { background: #e5e5e5; color: #111; }
  .ok { background: #d4edda; border-left: 4px solid #28a745; padding: 12px 14px; border-radius: 6px; }
  .note { background: #fff3cd; border-left: 4px solid #ECB444; padding: 12px 14px; border-radius: 6px; }
  .err { background: #f8d7da; border-left: 4px solid #dc3545; padding: 12px 14px; border-radius: 6px; margin-bottom: 8px; }
</style>
</head>
<body>
  <div class="card">
    <div class="head">${esc(title)}</div>
    <div class="body">${bodyHtml}</div>
  </div>
</body>
</html>`);
}

/** Send a customer email, Graph first then Postmark. Throws if both fail. */
export async function sendCustomerEmail({ to, subject, html, tag }) {
    const replyTo = businessEmail();
    const errors = [];

    if (isMailConfigured()) {
        try {
            const token = await getGraphAccessToken();
            await sendGraphMail(token, { to, subject, html, replyTo });
            return { via: 'graph' };
        } catch (err) {
            console.error(`⚠️ ${tag} email via Graph failed:`, err.message);
            errors.push(`graph: ${err.message}`);
        }
    } else {
        errors.push('graph: not configured');
    }

    if (isPostmarkConfigured()) {
        try {
            await sendPostmarkEmail({ to, subject: TESTING_MODE ? `[TEST] ${subject}` : subject, html, replyTo, tag });
            return { via: 'postmark' };
        } catch (err) {
            console.error(`❌ ${tag} email via Postmark failed:`, err.message);
            errors.push(`postmark: ${err.message}`);
        }
    } else {
        errors.push('postmark: not configured');
    }
    throw new Error(errors.join('; '));
}
