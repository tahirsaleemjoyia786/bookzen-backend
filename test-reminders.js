// Reminder tests: fake store + fake template sender only.
// No real WhatsApp message, no real key, no database.
const assert = require('assert');
const { createStore } = require('./store');
const {
  appointmentStartUtc, reminderKindsForLead, remindersAllowedForBusiness,
  scheduleRemindersForAppointment, templateForReminder, processDueReminders,
} = require('./reminders');
const { sendWhatsAppTemplate } = require('./whatsapp');
const { tryBook } = require('./booking');

let passed = 0;
let total = 0;
function check(name, cond, extra) {
  total += 1;
  if (cond) { passed += 1; console.log(`PASS — ${name}`); }
  else console.log(`FAIL — ${name}${extra ? ` — ${extra}` : ''}`);
}

function biz(overrides = {}) {
  return {
    id: 'biz_demo_barbershop', name: 'Demo Barbershop (DEMO ONLY — not a real business)',
    status: 'ACTIVE', plan: 'DEMO', planExpiresAt: null,
    timezone: 'Asia/Karachi', whatsappPhoneNumberId: '111222333',
    ...overrides,
  };
}
function appt(overrides = {}) {
  return {
    id: 'appt_x', businessId: 'biz_demo_barbershop', serviceName: 'Demo Haircut',
    staffName: 'Demo Barber A', customerPhone: '+920000000099', customerName: 'Test Customer',
    date: '2026-12-22', startMin: 15 * 60, endMin: 15 * 60 + 30, status: 'CONFIRMED',
    ...overrides,
  };
}

async function main() {
  // --- Schedule boundaries (lead minutes -> kinds) ---
  const cases = [
    [45 * 60, ['24h', '2h']], [24 * 60 + 1, ['24h', '2h']],
    [24 * 60, ['2h']], [8 * 60, ['2h']],
    [8 * 60 - 1, ['1h']], [2 * 60 + 1, ['1h']],
    [2 * 60, ['30m']], [45, ['30m']], [44, []], [10, []],
  ];
  for (const [lead, want] of cases) {
    assert.deepStrictEqual(reminderKindsForLead(lead), want, `lead ${lead}`);
  }
  check('schedule boundaries', true);

  // --- Timezone conversion (server may run in UTC) ---
  check('PKT 15:00 = 10:00 UTC',
    appointmentStartUtc('2026-12-20', 15 * 60, 'Asia/Karachi').toISOString() === '2026-12-20T10:00:00.000Z');
  check('London winter 15:00 = 15:00 UTC',
    appointmentStartUtc('2026-12-20', 15 * 60, 'Europe/London').toISOString() === '2026-12-20T15:00:00.000Z');
  check('London summer 15:00 = 14:00 UTC (DST)',
    appointmentStartUtc('2026-07-20', 15 * 60, 'Europe/London').toISOString() === '2026-07-20T14:00:00.000Z');
  check('bad timezone falls back to Asia/Karachi',
    appointmentStartUtc('2026-12-20', 15 * 60, 'Not/AZone').toISOString() === '2026-12-20T10:00:00.000Z');

  // --- Plan gating ---
  check('DEMO allowed', remindersAllowedForBusiness(biz(), '2026-12-22'));
  check('GROWTH allowed', remindersAllowedForBusiness(biz({ plan: 'GROWTH', planExpiresAt: '2027-01-05' }), '2026-12-22'));
  check('PRO allowed', remindersAllowedForBusiness(biz({ plan: 'PRO', planExpiresAt: '2027-01-05' }), '2026-12-22'));
  check('STARTER blocked', !remindersAllowedForBusiness(biz({ plan: 'STARTER', planExpiresAt: '2027-01-05' }), '2026-12-22'));
  check('PAUSED blocked', !remindersAllowedForBusiness(biz({ status: 'PAUSED' }), '2026-12-22'));
  check('BLOCKED blocked', !remindersAllowedForBusiness(biz({ status: 'BLOCKED' }), '2026-12-22'));
  check('expired before appointment blocked',
    !remindersAllowedForBusiness(biz({ plan: 'GROWTH', planExpiresAt: '2026-12-21' }), '2026-12-22'));

  // --- Scheduling + duplicate prevention ---
  {
    const store = createStore();
    const business = await store.getBusiness('biz_demo_barbershop');
    const seed = appt(); delete seed.id;
    const a = await store.addAppointment(seed);
    // Booked 2026-12-19 10:00 PKT (=05:00Z) for 2026-12-22 15:00 PKT.
    const now = new Date('2026-12-19T05:00:00.000Z');
    const rows = await scheduleRemindersForAppointment(store, business, a, now);
    check('>24h lead schedules 24h + 2h', rows.length === 2
      && rows[0].kind === '24h' && rows[0].sendAt === '2026-12-21T10:00:00.000Z'
      && rows[1].kind === '2h' && rows[1].sendAt === '2026-12-22T08:00:00.000Z',
      JSON.stringify(rows));
    const again = await scheduleRemindersForAppointment(store, business, a, now);
    check('repeat scheduling creates no duplicates',
      again.length === 2 && store.reminders.length === 2);
  }

  // --- tryBook schedules reminders; Starter shop gets none ---
  {
    const store = createStore();
    const today = new Date(2026, 11, 19, 10, 0); // local Sat 19 Dec 2026
    const booked = await tryBook(store, {
      businessId: 'biz_demo_barbershop', customerPhone: '+920000000099',
      customerName: 'Test Customer', text: 'haircut 2026-12-22 3pm', today,
    });
    check('booking still works and schedules reminders',
      booked.ok === true && store.reminders.length === 2, JSON.stringify(booked));
    const business = await store.getBusiness('biz_demo_barbershop');
    business.plan = 'STARTER';
    business.planExpiresAt = '2027-01-05';
    const booked2 = await tryBook(store, {
      businessId: 'biz_demo_barbershop', customerPhone: '+920000000098',
      customerName: 'Test Customer', text: 'beard trim 2026-12-22 4pm', today,
    });
    check('Starter booking gets no reminders',
      booked2.ok === true && store.reminders.length === 2);
  }

  // --- Template choice + params ---
  {
    const a = appt();
    const t24 = templateForReminder({ kind: '24h' }, biz(), a, new Date('2026-12-21T10:00:00Z'));
    check('24h uses Active booking_reminder with 5 vars',
      t24.templateName === 'booking_reminder'
      && JSON.stringify(t24.params) === JSON.stringify(
        ['Test Customer', 'Demo Barbershop', '22 December 2026', '3:00 PM', 'Demo Haircut']),
      JSON.stringify(t24));
    const soon = templateForReminder({ kind: '2h' }, biz(), a, new Date('2026-12-22T08:00:00Z'));
    check('sooner uses booking_reminder_soon with remaining time',
      soon.templateName === 'booking_reminder_soon' && soon.params.length === 6
      && soon.params[5] === 'about 2 hours', JSON.stringify(soon));
    const noName = templateForReminder({ kind: '30m' }, biz(), appt({ customerName: '' }),
      new Date('2026-12-22T09:30:00Z'));
    check('missing customer name falls back to Customer',
      noName.params[0] === 'Customer' && noName.params[5] === 'about 30 minutes');
  }

  // --- Due processing: send once, per-shop number, no duplicate ---
  async function seededStore(apptOverrides = {}, bizOverrides = {}) {
    const store = createStore();
    const business = await store.getBusiness('biz_demo_barbershop');
    Object.assign(business, bizOverrides);
    const seed = appt(apptOverrides); delete seed.id;
    const a = await store.addAppointment(seed);
    await scheduleRemindersForAppointment(store, business, a, new Date('2026-12-19T05:00:00Z'));
    return { store, business, a };
  }
  {
    const { store } = await seededStore();
    const calls = [];
    const send = async (to, name, params, from) => { calls.push({ to, name, params, from }); return { ok: true }; };
    const dueAt = new Date('2026-12-21T10:00:00Z'); // 24h reminder time
    const s1 = await processDueReminders(store, { now: dueAt, sendTemplate: send });
    const s2 = await processDueReminders(store, { now: dueAt, sendTemplate: send });
    check('due reminder sent once from shop number, restart-safe',
      s1.sent === 1 && s2.sent === 0 && calls.length === 1
      && calls[0].name === 'booking_reminder' && calls[0].from === '1362775043595891',
      JSON.stringify({ s1, s2, calls }));
  }

  // --- Cancellation / change / plan change after scheduling ---
  {
    const { store, a } = await seededStore();
    a.status = 'CANCELLED';
    let calls = 0;
    const s = await processDueReminders(store, {
      now: new Date('2026-12-21T10:00:00Z'),
      sendTemplate: async () => { calls += 1; return { ok: true }; },
    });
    check('cancelled booking gets no reminder', s.skipped === 1 && calls === 0);
  }
  {
    const { store, a } = await seededStore();
    a.startMin = 16 * 60; // rescheduled after reminder was created
    let calls = 0;
    const s = await processDueReminders(store, {
      now: new Date('2026-12-21T10:00:00Z'),
      sendTemplate: async () => { calls += 1; return { ok: true }; },
    });
    check('changed booking: stale reminder skipped', s.skipped === 1 && calls === 0);
  }
  {
    const { store, business } = await seededStore();
    business.status = 'PAUSED';
    let calls = 0;
    const s = await processDueReminders(store, {
      now: new Date('2026-12-21T10:00:00Z'),
      sendTemplate: async () => { calls += 1; return { ok: true }; },
    });
    check('paused shop gets no reminder', s.skipped === 1 && calls === 0);
  }

  // --- Late send window ---
  {
    // Server slept: 2h reminder processed 45 min before start -> send.
    const { store } = await seededStore();
    const calls = [];
    const s = await processDueReminders(store, {
      now: new Date('2026-12-22T09:15:00Z'), // 45 min before 10:00Z start
      sendTemplate: async (to, name, params) => { calls.push({ name, params }); return { ok: true }; },
    });
    check('late reminder still sent once if >10 min remain',
      s.sent === 1 && calls.length === 1 && calls[0].params[5] === 'about 45 minutes',
      JSON.stringify({ s, calls }));
  }
  {
    // Only 5 min remain / after start -> never send.
    const { store } = await seededStore();
    let calls = 0;
    const s = await processDueReminders(store, {
      now: new Date('2026-12-22T09:55:00Z'),
      sendTemplate: async () => { calls += 1; return { ok: true }; },
    });
    check('reminder skipped when <=10 min remain', calls === 0 && s.skipped === 2);
    const { store: store2 } = await seededStore();
    const s2 = await processDueReminders(store2, {
      now: new Date('2026-12-22T10:30:00Z'), // after start
      sendTemplate: async () => { calls += 1; return { ok: true }; },
    });
    check('reminder never sent after start', calls === 0 && s2.skipped === 2);
  }

  // --- Failure: bounded retry with backoff, no per-minute spam ---
  {
    const { store } = await seededStore();
    let calls = 0;
    const fail = async () => { calls += 1; return { ok: false, error: 'Graph API 400: template not found +920000000099' }; };
    const t0 = new Date('2026-12-21T10:00:00Z');
    const s1 = await processDueReminders(store, { now: t0, sendTemplate: fail });
    const row = store.reminders.find((r) => r.kind === '24h');
    check('failure schedules one backoff retry, phone redacted',
      s1.retried === 1 && row.status === 'PENDING' && row.attempts === 1
      && row.nextAttemptAt === '2026-12-21T10:05:00.000Z'
      && !String(row.lastError).includes('920000000099'),
      JSON.stringify(row));
    const s2 = await processDueReminders(store, {
      now: new Date('2026-12-21T10:01:00Z'), sendTemplate: fail,
    });
    check('no retry before backoff time', s2.retried === 0 && calls === 1);
    await processDueReminders(store, { now: new Date('2026-12-21T10:05:00Z'), sendTemplate: fail });
    const s4 = await processDueReminders(store, {
      now: new Date('2026-12-21T10:20:00Z'), sendTemplate: fail,
    });
    check('third failure is final (max 3 attempts)',
      s4.failed === 1 && row.status === 'FAILED' && row.attempts === 3 && calls === 3,
      JSON.stringify(row));
  }

  // --- Template sender payload (fake fetch) ---
  {
    let seen = null;
    const fakeFetch = async (url, opts) => {
      seen = { url, opts, body: JSON.parse(opts.body) };
      return { status: 200, text: async () => '{}' };
    };
    const ok = await sendWhatsAppTemplate('+920000000099', 'booking_reminder_soon',
      ['Test Customer', 'Demo Barbershop', 'Demo Haircut', '22 December 2026', '3:00 PM', 'about 2 hours'],
      '111222333', { fetchFn: fakeFetch, token: 'fake-test-token' });
    check('template sender builds Meta payload for shop number',
      ok.ok === true
      && seen.url === 'https://graph.facebook.com/v25.0/111222333/messages'
      && seen.body.type === 'template'
      && seen.body.template.name === 'booking_reminder_soon'
      && seen.body.template.language.code === 'en'
      && seen.body.template.components[0].parameters.length === 6
      && seen.body.template.components[0].parameters[0].text === 'Test Customer',
      JSON.stringify(seen && seen.body));
    const noShop = await sendWhatsAppTemplate('+920000000099', 'booking_reminder',
      [], null, { fetchFn: fakeFetch, token: 'fake-test-token' });
    check('template sender refuses missing shop number', noShop.ok === false);
    const err = await sendWhatsAppTemplate('+920000000099', 'booking_reminder_soon',
      [], '111222333', {
        token: 'fake-test-token',
        fetchFn: async () => ({ status: 400, text: async () => 'bad +920000000099' }),
      });
    check('template sender error is redacted',
      err.ok === false && !err.error.includes('920000000099'), err.error);
  }

  console.log(`\n${passed}/${total} reminder tests passed`);
  if (passed !== total) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
