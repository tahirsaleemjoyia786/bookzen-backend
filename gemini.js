// BookZen Kaam 2 — Gemini helper (backend only).
// The key comes only from Railway's GEMINI_API_KEY secret. It is never
// sent to the app, chat, GitHub or logs. Gemini only understands a
// difficult customer message and drafts a business reply from saved
// shop facts. It cannot book: booking.js still checks the real slot
// and the customer must reply YES before anything is booked.

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const INTENTS = ['info', 'booking_request', 'greeting', 'identity', 'off_topic', 'unclear'];

function redactPhones(value) {
  return String(value || '').replace(/\+?\d[\d\s-]{6,}\d/g, '[number hidden]');
}

function cleanHistory(history, currentText) {
  const rows = Array.isArray(history) ? history.slice(-9) : [];
  // WhatsApp/server save the customer message before calling booking.js,
  // so the last history row is usually the current message again.
  if (rows.length && rows[rows.length - 1].from === 'customer'
      && rows[rows.length - 1].text === currentText) rows.pop();
  return rows.slice(-8).map((m) => ({
    from: m.from === 'bot' ? 'assistant' : 'customer',
    text: redactPhones(m.text).slice(0, 500),
  })).filter((m) => m.text.trim());
}

function allowedAmounts(services) {
  const amounts = new Set();
  for (const service of services || []) {
    const label = String(service.priceLabel || '');
    if (!label || label.toUpperCase() === 'DEMO PRICE') continue;
    for (const match of label.matchAll(/\d[\d,]*/g)) {
      amounts.add(match[0].replace(/,/g, ''));
    }
  }
  return amounts;
}

// Last safety net before a Gemini reply reaches a customer. The prompt
// already forbids these, but a model reply is never trusted blindly.
function replyIsSafe(reply, services) {
  if (!reply || reply.length > 700) return false;
  if (/https?:\/\/|www\./i.test(reply)) return false;
  if (/\+?\d[\d\s-]{8,}\d/.test(reply)) return false; // phone-like number
  if (/\b(booked|booking confirm|confirm ho gayi|booking ho gayi)\b/i.test(reply)) return false;
  if (/%|percent/i.test(reply)) return false; // no saved offers/discounts
  // Gemini does not know live slot state, so it must not claim a time
  // is free or booked. booking.js checks that from the database.
  if (/\b(khali|free|available|booked|bhara)\b/i.test(reply)
      && /\b\d{1,2}(?::\d{2})?\s*(am|pm|baje)?\b/i.test(reply)) return false;
  const allowed = allowedAmounts(services);
  const mentioned = [
    ...reply.matchAll(/(?:rs\.?|pkr|rupees?)\s*(\d[\d,]*)/gi),
    ...reply.matchAll(/(\d[\d,]*)\s*(?:rs\.?|pkr|rupees?)\b/gi),
  ];
  return mentioned.every((m) => allowed.has(m[1].replace(/,/g, '')));
}

function buildPrompt({ business, services, staff, text, history, today }) {
  const facts = {
    shopName: business.name,
    shopType: business.type || 'barbershop',
    address: null, // not saved in BookZen yet; never invent one
    workingHours: business.workingHours || {},
    services: (services || []).map((s) => ({
      name: s.name,
      durationMin: s.durationMin,
      price: s.priceLabel && String(s.priceLabel).toUpperCase() !== 'DEMO PRICE'
        ? s.priceLabel : null,
    })),
    staffNames: (staff || []).map((s) => s.name),
    today: today.toISOString().slice(0, 10),
  };
  return [
    'You are the booking assistant for this one shop on WhatsApp.',
    'Understand the customer in ANY language or script they use: Roman Urdu, Urdu script, English, Punjabi, Pashto, Sindhi, Arabic, Hindi, or any other language, including mixed language and spelling mistakes. Always reply in the same language and script as the customer message. Keep it short, warm and natural.',
    'Answer every shop-related question: shop, services, saved prices, timings, staff and booking. Only if the message is completely outside the shop, politely bring the customer back to shop services/booking in their own language, without answering the outside topic.',
    'Never claim to be human. If asked, clearly say you are the shop booking assistant.',
    'Use ONLY the saved facts below. Never invent a price, discount, offer, address, staff member, service, or free/booked slot. If a fact is missing, say it is not saved yet.',
    'Honest persuasion only: you may explain a saved service/price and invite the customer to choose a service, day and time. No lies, fake urgency, pressure or invented discount. Negotiation: do not lower a saved price; politely keep the saved price and offer a cheaper saved service only if one exists in facts.',
    'You cannot book or confirm anything. If the customer clearly wants to book, set intent=booking_request and extract serviceName (exact saved service name), date (YYYY-MM-DD) and time (HH:MM, 24-hour) when present; use null for anything missing. BookZen code will check the real slot and ask YES separately.',
    'For other messages set serviceName, date and time to null unless the customer clearly gave them for a booking.',
    'Recent conversation is only this customer at this shop. Use it for context; never mention another customer.',
    `Saved shop facts: ${JSON.stringify(facts)}`,
    `Recent conversation: ${JSON.stringify(cleanHistory(history, text))}`,
    `Customer message: ${JSON.stringify(redactPhones(text).slice(0, 1000))}`,
  ].join('\n');
}

async function askGemini({
  business, services, staff, text, history = [], today = new Date(),
  fetchFn, apiKey, model, timeoutMs = 8000,
}) {
  const key = apiKey === undefined ? process.env.GEMINI_API_KEY : apiKey;
  if (!key) return null;
  const doFetch = fetchFn || globalThis.fetch;
  if (typeof doFetch !== 'function') return null;
  const chosenModel = /^[a-z0-9._-]+$/i.test(model || process.env.GEMINI_MODEL || '')
    ? (model || process.env.GEMINI_MODEL) : DEFAULT_MODEL;

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    let response;
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await doFetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${chosenModel}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        signal: controller ? controller.signal : undefined,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: buildPrompt({ business, services, staff, text, history, today }) }] }],
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 400,
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: {
                intent: { type: 'STRING', enum: INTENTS },
                reply: { type: 'STRING' },
                serviceName: { type: 'STRING', nullable: true },
                date: { type: 'STRING', nullable: true },
                time: { type: 'STRING', nullable: true },
              },
              required: ['intent', 'reply'],
            },
          },
        }),
      }
    );
    // Google kabhi kabhi ek lamhay ke liye 503 deta hai. Sirf ek
    // dafa dobara try karo, phir rules fallback.
    if (!response || response.status !== 503 || attempt === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 700));
    }
    if (!response || !response.ok) {
      // Quota/error: rules fallback in booking.js. Never log the key
      // or Google's response body.
      console.log(`[gemini] request failed with status ${response ? response.status : 'unknown'}; using rules fallback.`);
      return null;
    }
    const data = await response.json();
    const parts = data && data.candidates && data.candidates[0]
      && data.candidates[0].content && data.candidates[0].content.parts;
    const raw = Array.isArray(parts) ? parts.map((p) => p.text || '').join('') : '';
    const parsed = JSON.parse(raw);
    if (!parsed || !INTENTS.includes(parsed.intent)
        || typeof parsed.reply !== 'string' || !parsed.reply.trim()
        || !replyIsSafe(parsed.reply.trim(), services)) return null;
    return {
      intent: parsed.intent,
      reply: parsed.reply.trim(),
      serviceName: typeof parsed.serviceName === 'string' ? parsed.serviceName : null,
      date: typeof parsed.date === 'string' ? parsed.date : null,
      time: typeof parsed.time === 'string' ? parsed.time : null,
    };
  } catch (e) {
    console.log('[gemini] request unavailable; using rules fallback.');
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = { askGemini, replyIsSafe, DEFAULT_MODEL };
