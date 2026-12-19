// BookZen WhatsApp Cloud API helper (Phase 4) — zero dependencies,
// uses Node's built-in https module. No keys in this file: the token
// and phone number id come from environment variables set in Railway:
//   WHATSAPP_TOKEN            (permanent System User token, secret)
//   WHATSAPP_PHONE_NUMBER_ID  (test number id, e.g. 1362775043595891)
// Without them, sending is skipped (logged) so the booking logic can
// still be tested end to end — the booking is always recorded first.

const https = require('https');
const { handleBookingMessage, fmtMin } = require('./booking');

// Meta retries deliveries, so the same message id can arrive twice.
// Remember processed ids (in memory) and skip repeats.
const seenMessageIds = new Set();

function replyTextFor(result) {
  if (result.ok === true) {
    const a = result.appointment;
    if (result.language === 'roman') {
      return `Shukriya! Booking confirm ho gayi hai: ${a.serviceName}, ${a.staffName} ke sath, ${a.date} ko ${fmtMin(a.startMin)} par.`;
    }
    if (result.language === 'urdu') {
      return `شکریہ! آپ کی بکنگ کنفرم ہو گئی ہے: ${a.serviceName}، ${a.staffName} کے ساتھ، ${a.date} کو ${fmtMin(a.startMin)} پر۔`;
    }
    return `Thank you! Your booking is confirmed: ${a.serviceName} with ${a.staffName} on ${a.date} at ${fmtMin(a.startMin)}.`;
  }
  if (result.ok === 'pending') {
    if (result.language === 'roman') {
      return `${result.service.name}, ${result.dateStr} ko ${fmtMin(result.startMin)} par. Confirm karne ke liye HAN likh kar bhejein, cancel karne ke liye NAHI.`;
    }
    if (result.language === 'urdu') {
      return `${result.service.name}، ${result.dateStr} کو ${fmtMin(result.startMin)} پر۔ کنفرم کرنے کے لیے ہاں لکھ کر بھیجیں، کینسل کرنے کے لیے نہیں۔`;
    }
    return `${result.service.name} on ${result.dateStr} at ${fmtMin(result.startMin)}. Reply YES to confirm, or NO to cancel.`;
  }
  if (result.ok === 'awaiting') {
    if (result.language === 'roman') {
      return `Aap ki ${result.service.name} ${result.dateStr} ko ${fmtMin(result.startMin)} par abhi confirm nahi hui. Confirm karne ke liye HAN, cancel karne ke liye NAHI bhejein.`;
    }
    return `Your ${result.service.name} on ${result.dateStr} at ${fmtMin(result.startMin)} is not confirmed yet. Reply YES to confirm, or NO to cancel.`;
  }
  if (result.error === 'info') return result.info;
  if (result.error && result.error.startsWith('DOUBLE_BOOKED:')) {
    return `Sorry, all our barbers are busy at that time. ${result.suggestion || ''}`.trim();
  }
  if (result.suggestion) return `${result.error} ${result.suggestion}`;
  return result.error;
}

function sendWhatsAppText(to, text, fromPhoneNumberId) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneNumberId = fromPhoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) {
    console.log('[whatsapp] WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID not set — reply not sent (booking still recorded).');
    return Promise.resolve(false);
  }
  const payload = JSON.stringify({
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { body: text },
  });
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: 'graph.facebook.com',
        path: `/v25.0/${phoneNumberId}/messages`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(true);
          } else {
            console.log(`[whatsapp] Graph API error ${res.statusCode}: ${data}`);
            resolve(false);
          }
        });
      }
    );
    req.on('error', (e) => {
      console.log(`[whatsapp] send failed: ${e.message}`);
      resolve(false);
    });
    req.write(payload);
    req.end();
  });
}
// Send an approved Meta template message (reminders). Templates are
// required outside the 24h customer-service window. The shop's own
// phone_number_id is required (per-shop routing) — there is no env
// fallback here, so one shop's reminder can never leave from another
// shop's number. Resolves { ok: true } or { ok: false, error };
// never logs the token or the customer's number.
async function sendWhatsAppTemplate(to, templateName, params, fromPhoneNumberId, options = {}) {
  const token = options.token || process.env.WHATSAPP_TOKEN;
  if (!token || !fromPhoneNumberId) {
    return { ok: false, error: 'WhatsApp token or shop phone number id not set.' };
  }
  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: options.languageCode || 'en' },
      components: [{
        type: 'body',
        parameters: (params || []).map((p) => ({ type: 'text', text: String(p) })),
      }],
    },
  };
  const fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return { ok: false, error: 'fetch is not available on this Node version.' };
  let timer = null;
  try {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) timer = setTimeout(() => controller.abort(), options.timeoutMs || 10000);
    const res = await fetchFn(
      `https://graph.facebook.com/v25.0/${fromPhoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller ? controller.signal : undefined,
      }
    );
    if (res.status >= 200 && res.status < 300) return { ok: true };
    let detail = '';
    try { detail = await res.text(); } catch (e) { /* status alone is enough */ }
    const safe = String(detail || '')
      .replace(/\+?\d[\d\s-]{6,}\d/g, '[number]')
      .slice(0, 300);
    return { ok: false, error: `Graph API ${res.status}: ${safe}` };
  } catch (e) {
    return { ok: false, error: `template send failed: ${e && e.message ? e.message : e}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
// Handle one Meta webhook payload (POST /webhook, object =
// 'whatsapp_business_account'). Answers every incoming TEXT message
// with the same booking logic as the simulated webhook, against the
// demo business. Always resolves — the route must answer Meta 200
// even when a single message fails, or Meta keeps retrying.
async function handleMetaWebhook(store, body) {
  const entries = Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change.value || {};
      // Status updates (sent/delivered/read) carry no messages.
      const messages = Array.isArray(value.messages) ? value.messages : [];
      if (!messages.length) continue;
      const phoneNumberId = value.metadata && value.metadata.phone_number_id;
      const businesses = await store.listBusinesses();
      const business = businesses.find(
        (b) => phoneNumberId && String(b.whatsappPhoneNumberId || '') === String(phoneNumberId)
      );
      if (!business) {
        console.log(`[whatsapp] unknown phone_number_id ${phoneNumberId || '(missing)'} — message ignored.`);
        continue;
      }
      const contacts = Array.isArray(value.contacts) ? value.contacts : [];
      const nameByWaId = {};
      for (const c of contacts) {
        if (c.wa_id && c.profile && c.profile.name) nameByWaId[c.wa_id] = c.profile.name;
      }
      for (const msg of messages) {
        try {
          if (msg.id && seenMessageIds.has(msg.id)) continue;
          if (msg.id) seenMessageIds.add(msg.id);
          if (msg.type !== 'text' || !msg.text || !msg.text.body) continue;
          const customerPhone = msg.from;
          const customerName = nameByWaId[msg.from] || undefined;
          const text = msg.text.body;
          const businessId = business.id;
          const chat = await store.getOrCreateChat({ businessId, customerPhone, customerName });
          await store.addMessage(chat, { from: 'customer', text });
          const result = await handleBookingMessage(store, { businessId, customerPhone, customerName, text, history: chat.messages });
          const reply = replyTextFor(result);
          await store.addMessage(chat, { from: 'bot', text: reply });
         await sendWhatsAppText(customerPhone, reply, phoneNumberId);
        } catch (e) {
          console.log(`[whatsapp] message handling failed: ${e && e.message ? e.message : e}`);
        }
      }
    }
  }
}

module.exports = { handleMetaWebhook, sendWhatsAppText, sendWhatsAppTemplate, replyTextFor };
