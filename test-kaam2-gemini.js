// BookZen Kaam 2 tests (2026-12-17) — fake Gemini only, no real key,
// no live database or WhatsApp. Fixed date: Wednesday 2026-12-16.
const { createStore } = require('./store');
const { handleBookingMessage } = require('./booking');
const { replyTextFor } = require('./whatsapp');

const today = new Date('2026-12-16T10:00:00');
const BIZ = 'biz_demo_barbershop';
let passed = 0;
let total = 0;
function check(name, ok, detail = '') {
  total += 1;
  if (ok) passed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}${detail ? ` — ${detail}` : ''}`);
}

function fakeGemini(payload, calls, status = 200) {
  return async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
      }),
    };
  };
}

async function main() {
  const store = createStore();
  const count = async () => (await store.getAppointments(BIZ)).length;
  const send = (customerPhone, text, extra = {}) => handleBookingMessage(store, {
    businessId: BIZ, customerPhone, customerName: 'Kaam 2 Test', text, today,
    geminiApiKey: 'fake-test-key', ...extra,
  });

  // 1) Rules first: a normal price question must not call Gemini.
  let calls = [];
  let r = await send('k2-rules', 'Haircut ki price kya hai?', {
    geminiFetch: fakeGemini({ intent: 'info', reply: 'wrong' }, calls),
  });
  check('rules answer price without Gemini', calls.length === 0 && /Rs 500/.test(r.info), r.info);

  // 2) Natural greeting/identity goes to Gemini; request shape and
  // privacy: header key, default model, schema, no customer phone.
  calls = [];
  r = await send('k2-identity', 'Assalamualaikum, aap insaan hain ya assistant? Mera number 03001234567 hai', {
    history: [
      { from: 'customer', text: 'Pehle haircut ki price poochi thi' },
      { from: 'bot', text: 'Demo Haircut — Rs 500' },
    ],
    geminiFetch: fakeGemini({
      intent: 'identity',
      reply: 'Walaikum assalam! Main is dukaan ka booking assistant hun. Haircut ya beard trim book karna hai?',
      serviceName: null, date: null, time: null,
    }, calls),
  });
  const sent = JSON.stringify(calls[0].body);
  check('Gemini identity reply used', r.error === 'info' && /booking assistant/.test(r.info), r.info);
  check('Gemini URL/model/header/schema shape',
    /gemini-3\.5-flash-lite:generateContent$/.test(calls[0].url)
      && calls[0].options.headers['x-goog-api-key'] === 'fake-test-key'
      && calls[0].body.generationConfig.responseMimeType === 'application/json'
      && calls[0].body.generationConfig.responseSchema.required.includes('intent'));
  check('no customer phone sent to Gemini', !sent.includes('03001234567') && !sent.includes('k2-identity'));
  check('recent same-customer history sent', sent.includes('Pehle haircut ki price poochi thi'));
  check('any-language instruction sent', /ANY language/.test(sent) && /same language and script/.test(sent));
  check('greeting creates no booking', await count() === 0);

  // 3) Difficult date: Gemini extracts, rules check slot, only pending.
  calls = [];
  r = await send('k2-date', 'Bhai 21 December ko 11 baje haircut karwana hai', {
    geminiFetch: fakeGemini({
      intent: 'booking_request', reply: 'Theek hai.',
      serviceName: 'Demo Haircut', date: '2026-12-21', time: '11:00',
    }, calls),
  });
  check('Gemini date becomes pending only', r.ok === 'pending' && r.dateStr === '2026-12-21' && r.startMin === 660, replyTextFor(r));
  check('no booking before YES', await count() === 0);
  r = await send('k2-date', 'YES', { geminiFetch: fakeGemini({ intent: 'info', reply: 'wrong' }, calls) });
  check('existing YES flow books', r.ok === true && r.appointment.date === '2026-12-21', replyTextFor(r));
  check('YES gets English thank you', /^Thank you! Your booking is confirmed/.test(replyTextFor(r)), replyTextFor(r));
  r = await send('k2-han', 'beard trim kal 1 baje');
  check('Roman request gets HAN prompt', /HAN likh kar bhejein/.test(replyTextFor(r)), replyTextFor(r));
  r = await send('k2-han', 'han');
  check('han gets Roman shukriya', /^Shukriya! Booking confirm/.test(replyTextFor(r)), replyTextFor(r));

  // 4) Invented discount/price from Gemini is rejected; rules fallback.
  calls = [];
  const before = await count();
  r = await send('k2-discount', 'Haircut 400 mein kar do, discount de do', {
    geminiFetch: fakeGemini({
      intent: 'info', reply: 'Theek hai, haircut Rs 400 mein ho jayega.',
      serviceName: null, date: null, time: null,
    }, calls),
  });
  check('invented Gemini price rejected', !/400/.test(r.info || r.error || ''), r.info || r.error);
  check('discount talk creates no booking', await count() === before);

  // 5) Quota/error and missing key both fall back to rules error.
  r = await send('k2-quota', 'Kuch ajeeb si baat hai', {
    geminiFetch: fakeGemini({ intent: 'info', reply: 'x' }, [], 429),
  });
  check('Gemini 429 friendly Roman fallback', r.error === 'info' && /Maaf karein/.test(r.info) && !/Could not/.test(r.info), r.info);
  r = await send('k2-nokey', 'Kuch ajeeb si baat hai', { geminiApiKey: '' });
  check('no key friendly Roman fallback', r.error === 'info' && /Maaf karein/.test(r.info) && !/Could not/.test(r.info), r.info);
  let tries = 0;
  r = await send('k2-503', 'Tusi kehri service di gal kar rahe ho?', {
    geminiFetch: async (url, options) => {
      tries += 1;
      if (tries === 1) return { ok: false, status: 503, json: async () => ({}) };
      return fakeGemini({
        intent: 'info', reply: 'Assi haircut, beard trim te skin fade di gal kar rahe haan.',
        serviceName: null, date: null, time: null,
      }, [])(url, options);
    },
  });
  check('Gemini 503 retries once', tries === 2 && /Assi haircut/.test(r.info || ''), r.info);
  r = await send('k2-kis-service', 'Kis service ki ap bat kar ri hn', { geminiApiKey: '' });
  check('kis service question lists services', r.error === 'info' && /Haircut/.test(r.info) && !/Could not/.test(r.info), r.info);

  // 6) Question while pending: Gemini answers, pending survives.
  r = await send('k2-pending', 'beard trim kal 12 baje');
  check('pending created by rules', r.ok === 'pending', replyTextFor(r));
  r = await send('k2-pending', 'Barber ache hain na?', {
    geminiFetch: fakeGemini({
      intent: 'info', reply: 'Ji, Demo Barber A aur Demo Barber B hain.',
      serviceName: null, date: null, time: null,
    }, []),
  });
  check('pending question answered with YES reminder',
    r.error === 'info' && /Demo Barber A/.test(r.info) && /YES/.test(r.info), r.info);
  r = await send('k2-pending', 'YES');
  check('pending still books after question', r.ok === true && /Beard Trim/.test(r.appointment.serviceName), replyTextFor(r));

  console.log(`\n${passed}/${total} Kaam 2 tests passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
