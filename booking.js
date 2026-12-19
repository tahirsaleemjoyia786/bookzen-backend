// BookZen MVP — simple booking-intent parser + slot checker.
// This is a DEMO parser, not a real AI model. It only understands a small set
// of English and Roman Urdu phrases, on purpose, so the MVP stays testable.
// Examples it understands:
//   "haircut tomorrow 5pm"
//   "book a beard trim kal 5 baje"
//   "skin fade tomorrow 17:00"
//   "haircut 2026-11-02 5pm"
const { askGemini } = require('./gemini');
const { scheduleRemindersForAppointment } = require('./reminders');
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_ALIASES = [
  [0, /\b(sunday|itwar|aitwar)\b/],
  [1, /\b(monday|peer|pir)\b/],
  [2, /\b(tuesday|mangal)\b/],
  [3, /\b(wednesday|budh)\b/],
  [4, /\b(thursday|jumeraat|jumerat)\b/],
  [5, /\b(friday|jumma|juma)\b/],
  [6, /\b(saturday|hafta|sanichar)\b/],
];
const MONTHS = {
  january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2,
  april: 3, apr: 3, may: 4, june: 5, jun: 5, july: 6, jul: 6,
  august: 7, aug: 7, september: 8, sep: 8, sept: 8, october: 9,
  oct: 9, november: 10, nov: 10, december: 11, dec: 11,
};
const MONTH_PATTERN = Object.keys(MONTHS).join('|');

function pad(n) { return String(n).padStart(2, '0'); }
function toDateStr(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function toMin(h, m) { return h * 60 + m; }
function parseClock(str) {
  // "09:00" -> minutes since midnight
  const [h, m] = str.split(':').map(Number);
  return toMin(h, m || 0);
}
function validDate(year, month, day) {
  const d = new Date(year, month, day);
  return d.getFullYear() === year && d.getMonth() === month && d.getDate() === day ? d : null;
}

function resolveDate(text, today) {
  const t = text.toLowerCase();
  const d = new Date(today);
  d.setHours(0, 0, 0, 0);

  // "3 din baad", "in 3 days" or "3 days later".
  const relative = t.match(/\b(\d{1,2})\s*(?:din|days?)\s*(?:baad|later|after)\b/)
    || t.match(/\bin\s+(\d{1,2})\s+days?\b/);
  if (relative) {
    d.setDate(d.getDate() + parseInt(relative[1], 10));
    return d;
  }

  const iso = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) return validDate(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));

  // Clear Pakistan-style date: 19/12/2026.
  const slash = t.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (slash) return validDate(Number(slash[3]), Number(slash[2]) - 1, Number(slash[1]));

  // Clear named dates: 19 December 2026 or December 19, 2026.
  let named = t.match(new RegExp(`\\b(\\d{1,2})\\s+(${MONTH_PATTERN})\\s+(\\d{4})\\b`));
  if (named) return validDate(Number(named[3]), MONTHS[named[2]], Number(named[1]));
  named = t.match(new RegExp(`\\b(${MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`));
  if (named) return validDate(Number(named[3]), MONTHS[named[1]], Number(named[2]));

  // Parson must be checked before tomorrow: "day after tomorrow"
  // contains the word "tomorrow".
  if (/\bparson\b|day after tomorrow/.test(t)) { d.setDate(d.getDate() + 2); return d; }
  if (/\btoday\b|\baaj\b/.test(t)) return d;
  if (/\btomorrow\b|\bkal\b/.test(t)) { d.setDate(d.getDate() + 1); return d; }

  // Weekday name -> next occurrence of that weekday (never today).
  for (const [day, pattern] of WEEKDAY_ALIASES) {
    if (pattern.test(t)) {
      const delta = ((day - d.getDay()) + 7) % 7 || 7;
      d.setDate(d.getDate() + delta);
      return d;
    }
  }
  return null;
}

function resolveTime(text) {
  // Remove the date first, so "3" in "3 din baad 2 baje" and the year
  // in a clear date are never mistaken for the booking time.
  const t = text.toLowerCase()
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, '')
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/g, '')
    .replace(new RegExp(`\\b\\d{1,2}\\s+(?:${MONTH_PATTERN})\\s+\\d{4}\\b`, 'g'), '')
    .replace(new RegExp(`\\b(?:${MONTH_PATTERN})\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b`, 'g'), '')
    .replace(/\b\d{1,2}\s*(?:din|days?)\s*(?:baad|later|after)\b/g, '')
    .replace(/\bin\s+\d{1,2}\s+days?\b/g, '');
  // 17:00 or 5:30pm or 5pm or "5 baje"
  const m = t.match(/(?<!\d)(\d{1,2})(?::(\d{2}))?\s*(pm|am|baje)?(?!\d)/);
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const suffix = m[3];
  if (hour > 23 || min > 59) return null;
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  // Roman Urdu "5 baje" with no am/pm: barbershop demo hours are daytime/evening,
  // so 1-7 baje is treated as PM, 8-11 as AM. This assumption is documented
  // in the README and only applies to this demo parser.
  if (suffix === 'baje' && hour >= 1 && hour <= 7) hour += 12;
  return toMin(hour, min);
}

function matchService(text, services) {
  const t = text.toLowerCase();
  // A saved service name from this shop wins first. "Demo" may be left
  // out by the customer, so "beard trim" still finds "Demo Beard Trim".
  const byName = [...services]
    .sort((a, b) => b.name.length - a.name.length)
    .find((s) => {
      const full = s.name.toLowerCase();
      const short = full.replace(/^demo\s+/, '');
      return t.includes(full) || (short.length > 2 && t.includes(short));
    });
  if (byName) return byName;
  // Common barbershop words. Check skin fade before generic cut.
  if (/skin\s*fade|fade/.test(t)) {
    return services.find((s) => /fade/i.test(s.name)) || null;
  }
  if (/beard|dari|daari/.test(t)) {
    return services.find((s) => /beard/i.test(s.name)) || null;
  }
  if (/haircut|hair\s*cut|cut|baal/.test(t)) {
    return services.find((s) => /haircut/i.test(s.name)) || null;
  }
  return null;
}

// Parse a customer message into a booking request. Returns
// { ok: true, service, dateStr, startMin, endMin } or { ok: false, error }.
function parseIntent(text, services, today = new Date()) {
  if (!text || typeof text !== 'string') return { ok: false, error: 'Empty message.' };
  const service = matchService(text, services);
  if (!service) {
    return {
      ok: false,
      error: 'Could not understand the service. Try: haircut, beard trim, or skin fade.',
    };
  }
  const date = resolveDate(text, today);
  if (!date) {
    return {
      ok: false,
      error: 'Could not understand the day. Try: today, tomorrow, kal, or a date like 2026-11-02.',
    };
  }
  const startMin = resolveTime(text);
  if (startMin === null) {
    return { ok: false, error: 'Could not understand the time. Try: 5pm, 17:00, or 5 baje.' };
  }
  return {
    ok: true,
    service,
    dateStr: toDateStr(date),
    dayName: DAY_NAMES[date.getDay()],
    startMin,
    endMin: startMin + service.durationMin,
  };
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && aEnd > bStart;
}

// --- Confirmation flow (2026-12-07) ---
// The bot never books on the first message. A message with service +
// day + time only creates a PENDING request; the customer must reply
// YES (han / confirm / ok) before tryBook runs. This stops false
// bookings from people who only wanted information (e.g. "beard trim
// kal 12 baje kitne ki hai?").
// A pending request expires after 15 minutes.

const PENDING_TTL_MS = 15 * 60 * 1000;
const pendingConfirmations = new Map(); // customerPhone -> { businessId, text, parsed, createdAt }

const YES_WORDS = ['yes', 'y', 'han', 'haan', 'hn', 'confirm', 'ok', 'okay', 'theek', 'ji', 'done', 'ہاں', 'جی'];
const NO_WORDS = ['no', 'nahi', 'nhi', 'cancel', 'mat karo', 'rehne do', 'نہیں'];
const INFO_WORDS = ['kitne', 'kitna', 'kitni', 'price', 'rate', 'rates', 'charges', 'cost', 'fee', 'fees', 'kya hai', 'kia hai', 'timing', 'timings', 'kahan', 'location', 'address', 'khulta', 'khula', 'band'];
const PRICE_WORDS = ['kitne', 'kitna', 'kitni', 'price', 'rate', 'rates', 'charges', 'cost', 'fee', 'fees', 'paisay', 'paise', 'much'];
const conversationContexts = new Map(); // businessId:customerPhone -> { topic, createdAt }

function hasAnyWord(text, words) {
  const t = (text || '').toLowerCase();
  return words.some((w) => new RegExp(`\\b${w}\\b`).test(t));
}

function getConversationContext(key) {
  const context = conversationContexts.get(key) || null;
  if (context && Date.now() - context.createdAt > PENDING_TTL_MS) {
    conversationContexts.delete(key);
    return null;
  }
  return context;
}

function setConversationContext(key, topic) {
  conversationContexts.set(key, { topic, createdAt: Date.now() });
}

function savedPrice(service) {
  const price = String((service && service.priceLabel) || '').trim();
  return price && price.toUpperCase() !== 'DEMO PRICE' ? price : null;
}

function serviceLine(service) {
  const price = savedPrice(service);
  return price
    ? `${service.name} — ${price}, ${service.durationMin} minute service`
    : `${service.name} — price abhi save nahi hai, ${service.durationMin} minute service`;
}

function allServicesReply(services) {
  if (!services.length) return 'Is dukaan ki services abhi save nahi hain.';
  return `Services:\n${services.map((s) => `- ${serviceLine(s)}`).join('\n')}`;
}

function isAllServicesQuestion(text, context) {
  const t = text.toLowerCase();
  if (/\balag\s+alag\b|\bprice\s+list\b/.test(t)) return true;
  if (/\b(sab|all|tamam|saari|sari)\b/.test(t)
      && /\b(price|rate|rates|service|services|kitne|kitni)\b/.test(t)) return true;
  return !!(context && context.topic === 'price' && /\b(all|sab|tamam)\b/.test(t));
}

function isServicesQuestion(text) {
  const t = text.toLowerCase();
  return /\b(services?|menu)\b/.test(t)
    && /\b(kya|kia|kis|konsi|kaunsi|kaun|what|list|batao|batayen|hain|hai|hn)\b/.test(t);
}

function isTimingQuestion(text) {
  return /\b(timing|timings|hours|khulta|khulti|khula|band|open|close|opening|closing)\b/i.test(text);
}

function isAvailabilityQuestion(text) {
  return /\b(khali|free|available|availability|booked|bhara|slots?)\b/i.test(text);
}

async function slotState(store, business, date, durationMin, now = null) {
  const dateStr = toDateStr(date);
  const dayName = DAY_NAMES[date.getDay()];
  const hours = business.workingHours[dayName];
  if (!hours) return { dateStr, dayName, hours: null, free: [], full: [] };
  const openMin = parseClock(hours.open);
  const closeMin = parseClock(hours.close);
  const staffList = await store.getStaff(business.id);
  const appointments = (await store.getAppointments(business.id))
    .filter((a) => a.date === dateStr && a.status === 'CONFIRMED');
  const free = [];
  const full = [];
  const nowMin = now && dateStr === toDateStr(now) ? now.getHours() * 60 + now.getMinutes() : -1;
  for (let start = openMin; start + durationMin <= closeMin; start += 60) {
    if (start <= nowMin) continue;
    const someoneFree = staffList.some((s) => !appointments.some(
      (a) => a.staffId === s.id && overlaps(start, start + durationMin, a.startMin, a.endMin)
    ));
    (someoneFree ? free : full).push(start);
  }
  return { dateStr, dayName, hours, openMin, closeMin, staffList, appointments, free, full };
}

async function availabilityReply(store, business, service, date, text, now = null) {
  const durationMin = service ? service.durationMin : 30;
  const state = await slotState(store, business, date, durationMin, now);
  if (!state.hours) return `${state.dateStr} ko dukaan ki timing save nahi hai.`;
  const wantsBooked = /\b(booked|bhara)\b/i.test(text) && !/\b(khali|free|available)\b/i.test(text);
  const times = wantsBooked ? state.full : state.free;
  const label = wantsBooked ? 'bhara/booked time' : 'khali time';
  const serviceText = service ? ` ${service.name} ke liye` : '';
  return times.length
    ? `${state.dateStr} ko${serviceText} ${label}: ${times.map(fmtMin).join(', ')}.`
    : `${state.dateStr} ko${serviceText} koi ${label} nahi hai.`;
}

async function checkSlotBeforeYes(store, business, parsed, now = null) {
  const date = new Date(`${parsed.dateStr}T00:00:00`);
  const state = await slotState(store, business, date, parsed.service.durationMin, now);
  if (!state.hours) return { ok: false, error: `No working hours for ${parsed.dayName}.` };
  if (now && (parsed.dateStr < toDateStr(now)
      || (parsed.dateStr === toDateStr(now) && parsed.startMin <= now.getHours() * 60 + now.getMinutes()))) {
    return { ok: false, error: 'Ye din ya time guzar chuka hai. Aage ka time bhejein.' };
  }
  if (parsed.startMin < state.openMin || parsed.endMin > state.closeMin) {
    return {
      ok: false,
      error: `Outside working hours (${state.hours.open}-${state.hours.close} on ${parsed.dayName}).`,
    };
  }
  const someoneFree = state.staffList.some((s) => !state.appointments.some(
    (a) => a.staffId === s.id && overlaps(parsed.startMin, parsed.endMin, a.startMin, a.endMin)
  ));
  if (someoneFree) return { ok: true };
  const nearest = [...state.free].sort((a, b) => {
    const distance = Math.abs(a - parsed.startMin) - Math.abs(b - parsed.startMin);
    return distance || b - a; // same distance: later time first
  })[0];
  return {
    ok: false,
    error: 'DOUBLE_BOOKED: all staff are busy at that time.',
    suggestion: nearest == null
      ? 'No free slot left that day.'
      : `Qareebi khali time ${fmtMin(nearest)} hai ${parsed.dateStr} ko.`,
  };
}

// Customer jis language mein baat kare, confirm wala jawab bhi usi
// language mein: han = Roman Urdu, yes = English, Urdu script = Urdu.
function detectLanguage(text) {
  const t = String(text || '');
  if (/[\u0600-\u06FF]/.test(t)) return 'urdu';
  if (/\b(han|haan|hn|theek|ji|kal|aaj|parson|baje|karwana|chahiye|mujhe|mera|meri|hai|hain|nahi|nhi)\b/i.test(t)) return 'roman';
  return 'english';
}

function pendingSummary(parsed, language) {
  return {
    ok: 'pending',
    language: language || 'english',
    service: parsed.service,
    dateStr: parsed.dateStr,
    dayName: parsed.dayName,
    startMin: parsed.startMin,
  };
}

// The full WhatsApp message flow: info answers, confirmation, then booking.
// tryBook stays the low-level "book now" primitive used after confirmation.
async function handleBookingMessage(store, { businessId, customerPhone, customerName, text, today = new Date(), history = [], geminiFetch, geminiApiKey, geminiModel }) {
  const business = await store.getBusiness(businessId);
  if (!business) return { ok: false, error: 'Business not found.' };
  if (business.status !== 'ACTIVE') {
    return { ok: false, error: `Business is ${business.status}, not ACTIVE. Booking blocked until Super Admin approval.` };
  }
  if (business.planExpiresAt && business.planExpiresAt < toDateStr(today)) {
    return { ok: false, error: 'Bookings are paused for this shop right now. Please call the shop to book.' };
  }
  const services = await store.getServices(businessId);
  const pendingKey = `${businessId}:${customerPhone}`;
  const context = getConversationContext(pendingKey);
  const service = matchService(text, services);
  const info = (reply) => ({ ok: false, error: 'info', info: reply });
  // Kaam 2: rules above/below always run first. Gemini is asked only
  // for a message the rules cannot answer well. Even then it cannot
  // book: a complete extracted request goes through the same real
  // slot check and becomes only a pending YES/NO confirmation.
  async function geminiResult() {
    const staff = await store.getStaff(businessId);
    const ai = await askGemini({
      business, services, staff, text, history, today,
      fetchFn: geminiFetch, apiKey: geminiApiKey, model: geminiModel,
    });
    if (!ai) return null;
    if (ai.intent === 'booking_request' && ai.serviceName && ai.date && ai.time) {
      const canonical = `${ai.serviceName} ${ai.date} ${ai.time}`;
      const parsedAi = parseIntent(canonical, services, today);
      if (parsedAi.ok) {
        const slot = await checkSlotBeforeYes(store, business, parsedAi, today);
        if (!slot.ok) return slot;
        pendingConfirmations.set(pendingKey, {
          businessId, text: canonical, parsed: parsedAi, createdAt: Date.now(),
        });
        return pendingSummary(parsedAi, detectLanguage(text));
      }
    }
    return info(ai.reply);
  }

  // 1) Information first. None of these replies creates a pending
  // booking, even when the message also contains a day or time.
  if (isAllServicesQuestion(text, context)) {
    setConversationContext(pendingKey, 'price');
    return info(allServicesReply(services));
  }
  if (isAvailabilityQuestion(text)) {
    const date = resolveDate(text, today) || today;
    const startMin = resolveTime(text);
    if (startMin !== null) {
      const askedService = service || { durationMin: 30 };
      const slot = await checkSlotBeforeYes(store, business, {
        service: askedService, dateStr: toDateStr(date), dayName: DAY_NAMES[date.getDay()],
        startMin, endMin: startMin + askedService.durationMin,
      }, today);
      if (slot.ok) return info(`${toDateStr(date)} ko ${fmtMin(startMin)} khali hai.`);
      if (/^DOUBLE_BOOKED:/.test(slot.error || '')) {
        return info(`${toDateStr(date)} ko ${fmtMin(startMin)} bhara hai. ${slot.suggestion || ''}`.trim());
      }
      return info(slot.error);
    }
    return info(await availabilityReply(store, business, service, date, text, today));
  }
  if (isTimingQuestion(text)) {
    const date = resolveDate(text, today) || today;
    const dayName = DAY_NAMES[date.getDay()];
    const hours = business.workingHours[dayName];
    return info(hours
      ? `${toDateStr(date)} (${dayName}) timing ${hours.open}-${hours.close} hai.`
      : `${toDateStr(date)} ko dukaan ki timing save nahi hai.`);
  }
  if (isServicesQuestion(text)) {
    setConversationContext(pendingKey, 'price');
    return info(allServicesReply(services));
  }
  if (hasAnyWord(text, PRICE_WORDS)) {
    setConversationContext(pendingKey, 'price');
    if (service) return info(`${serviceLine(service)}.`);
    const names = services.map((s) => s.name.replace(/^Demo\s+/i, '')).join(', ');
    return info(`Kis service ki price? ${names}. Ya 'sab ki price' likh dein.`);
  }
  if (/\b(kahan|location|address)\b/i.test(text)) {
    return info('Dukaan ka address abhi BookZen mein save nahi hai.');
  }
  // "Haircut ki price?" ke baad sirf "Beard trim" aaye to baat abhi
  // price ki hi hai. Context shop + customer ke saath alag rehta hai.
  if (context && context.topic === 'price' && service
      && !resolveDate(text, today) && resolveTime(text) === null) {
    setConversationContext(pendingKey, 'price');
    return info(`${serviceLine(service)}.`);
  }
  if (hasAnyWord(text, INFO_WORDS)) {
    const ai = await geminiResult();
    if (ai) return ai;
    if (service) return info(`${serviceLine(service)}.`);
    return info(allServicesReply(services));
  }

  // 2) Is there a pending confirmation for this customer at THIS shop?
  // The shop id is part of the key, so one customer can safely have a
  // separate pending booking at another shop at the same time.
  let pending = pendingConfirmations.get(pendingKey) || null;
  if (pending && Date.now() - pending.createdAt > PENDING_TTL_MS) {
    pendingConfirmations.delete(pendingKey);
    pending = null;
    if (hasAnyWord(text, YES_WORDS)) {
      return { ok: false, error: 'That booking request expired (15 minutes). Please send the service, day and time again.' };
    }
  }
  if (pending) {
    // A fresh complete and free request replaces the old pending one.
    const fresh = parseIntent(text, services, today);
    if (fresh.ok) {
      const slot = await checkSlotBeforeYes(store, business, fresh, today);
      if (!slot.ok) return slot;
      pendingConfirmations.set(pendingKey, { businessId, text, parsed: fresh, createdAt: Date.now() });
      return pendingSummary(fresh, detectLanguage(text));
      }
      if (hasAnyWord(text, YES_WORDS)) {
      pendingConfirmations.delete(pendingKey);
      const booked = await tryBook(store, { businessId, customerPhone, customerName, text: pending.text, today });
      // han kaha to Roman Urdu shukriya, yes kaha to English thank you.
      booked.language = detectLanguage(text);
      return booked;
      }
    if (hasAnyWord(text, NO_WORDS)) {
      pendingConfirmations.delete(pendingKey);
      return { ok: false, error: 'OK, no booking made. Send the service, day and time again whenever you want to book.' };
    }
    const ai = await geminiResult();
    const p = pending.parsed;
    if (ai && ai.error === 'info') {
      return info(`${ai.info}\n\nAap ki ${p.service.name} ${p.dateStr} ${fmtMin(p.startMin)} wali booking abhi confirm nahi hui. Confirm karne ke liye YES, cancel karne ke liye NO bhejein.`);
    }
    if (ai && ai.ok === 'pending') return ai;
    return { ok: 'awaiting', language: detectLanguage(text), service: p.service, dateStr: p.dateStr, dayName: p.dayName, startMin: p.startMin };
  }

  // 3) No pending: check the real slot before asking YES. A full or
  // outside-hours time never becomes a pending booking.
  const parsed = parseIntent(text, services, today);
  if (!parsed.ok) {
    // A lone YES/NO with nothing pending stays a rules answer.
    if (hasAnyWord(text, YES_WORDS) || hasAnyWord(text, NO_WORDS)) return parsed;
    const ai = await geminiResult();
    if (ai) return ai;
    // Gemini band ho ya jawab na de to bhi customer ko angrezi
    // "Could not understand" nahi bhejna. Roman Urdu mein services
    // bata kar booking ka asaan tareeqa de do.
    return info(`Maaf karein, baat samajh nahi aayi.\n${allServicesReply(services)}\nBooking ke liye service, din aur time likh dein, maslan: haircut kal 12 baje.`);
    }
    const slot = await checkSlotBeforeYes(store, business, parsed, today);
    if (!slot.ok) return slot;
    pendingConfirmations.set(pendingKey, { businessId, text, parsed, createdAt: Date.now() });
    return pendingSummary(parsed, detectLanguage(text));
}
// Try to book. Returns { ok: true, appointment } or
// { ok: false, error, suggestion } where suggestion is a free time string.
// Async since Phase 1: the store (in-memory or Postgres) is async.
async function tryBook(store, { businessId, customerPhone, customerName, text, today = new Date() }) {
  const business = await store.getBusiness(businessId);
  if (!business) return { ok: false, error: 'Business not found.' };
  if (business.status !== 'ACTIVE') {
    return { ok: false, error: `Business is ${business.status}, not ACTIVE. Booking blocked until Super Admin approval.` };
  }
  // Phase 5: if the shop's plan expiry date has passed, the bot stops
  // taking bookings until the Super Admin records a new payment.
  // planExpiresAt = null (DEMO) never expires.
  if (business.planExpiresAt && business.planExpiresAt < toDateStr(today)) {
    return { ok: false, error: 'Bookings are paused for this shop right now. Please call the shop to book.' };
  }
  const services = await store.getServices(businessId);
  const parsed = parseIntent(text, services, today);
  if (!parsed.ok) return parsed;

  const hours = business.workingHours[parsed.dayName];
  if (!hours) return { ok: false, error: `No working hours for ${parsed.dayName}.` };
  const openMin = parseClock(hours.open);
  const closeMin = parseClock(hours.close);
  if (parsed.startMin < openMin || parsed.endMin > closeMin) {
    return {
      ok: false,
      error: `Outside working hours (${hours.open}-${hours.close} on ${parsed.dayName}).`,
    };
  }

  const staffList = await store.getStaff(businessId);
  const todays = (await store.getAppointments(businessId))
    .filter((a) => a.date === parsed.dateStr && a.status === 'CONFIRMED');

  // Pick the first staff member with no overlapping booking.
  let chosenStaff = null;
  for (const s of staffList) {
    const clash = todays.some(
      (a) => a.staffId === s.id && overlaps(parsed.startMin, parsed.endMin, a.startMin, a.endMin)
    );
    if (!clash) { chosenStaff = s; break; }
  }
  if (!chosenStaff) {
    // Suggest the next free hour on the same day, for any staff member.
    let suggestion = null;
    for (let t = parsed.startMin + 60; t + parsed.service.durationMin <= closeMin; t += 60) {
      const free = staffList.some((s) => !todays.some(
        (a) => a.staffId === s.id && overlaps(t, t + parsed.service.durationMin, a.startMin, a.endMin)
      ));
      if (free) { suggestion = `${pad(Math.floor(t / 60))}:${pad(t % 60)}`; break; }
    }
    return {
      ok: false,
      error: 'DOUBLE_BOOKED: all staff are busy at that time.',
      suggestion: suggestion ? `Try ${suggestion} on ${parsed.dateStr}.` : 'No free slot left that day.',
    };
  }

  const appointment = await store.addAppointment({
    businessId,
    serviceId: parsed.service.id,
    serviceName: parsed.service.name,
    staffId: chosenStaff.id,
    staffName: chosenStaff.name,
    customerPhone,
    customerName: customerName || 'Demo Customer',
    date: parsed.dateStr,
    startMin: parsed.startMin,
    endMin: parsed.endMin,
    source: 'simulated-whatsapp',
  });
  // Customer reminders (Growth/Pro, DEMO for testing). Scheduling
  // must never fail the booking itself: if the reminders table is
  // not migrated yet, the booking still stands and only the
  // reminder is lost.
  try {
    await scheduleRemindersForAppointment(store, business, appointment, today);
  } catch (e) {
    console.log(`[reminders] could not schedule for appointment ${appointment.id}: ${e && e.message ? e.message : e}`);
  }
  return { ok: true, appointment };
}

function fmtMin(min) { return `${pad(Math.floor(min / 60))}:${pad(min % 60)}`; }

module.exports = { parseIntent, tryBook, handleBookingMessage, fmtMin, toDateStr };
