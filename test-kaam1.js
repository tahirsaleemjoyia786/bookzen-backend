// BookZen Kaam 1 tests (2026-12-16) — assistant copy only.
// Fixed date: Wednesday 2026-12-16. No live database or WhatsApp.
const { createStore } = require('./store');
const { handleBookingMessage, parseIntent } = require('./booking');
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

async function main() {
  const store = createStore();
  const send = (customerPhone, text, businessId = BIZ) => handleBookingMessage(store, {
    businessId, customerPhone, customerName: 'Kaam 1 Test', text, today,
  });
  const count = async (businessId = BIZ) => (await store.getAppointments(businessId)).length;

  // Both demo barbers are already booked tomorrow at 12:00.
  const staff = await store.getStaff(BIZ);
  for (const person of staff) {
    await store.addAppointment({
      businessId: BIZ, serviceId: 'svc_2', serviceName: 'Demo Beard Trim',
      staffId: person.id, staffName: person.name, customerPhone: 'seed',
      customerName: 'Seed', date: '2026-12-17', startMin: 720, endMin: 740,
      source: 'kaam1-test',
    });
  }
  const seeded = await count();

  let r = await send('k1-price', 'Price kitni hai');
  check('price question asks service or all', r.error === 'info' && /sab ki price/.test(r.info), r.info);
  r = await send('k1-price', 'All ki alag alag');
  check('all prices and durations from saved services',
    /Rs 500, 30 minute/.test(r.info) && /Rs 300, 20 minute/.test(r.info) && /Rs 700, 40 minute/.test(r.info), r.info);
  check('price list creates no booking', await count() === seeded);

  r = await send('k1-context', 'Haircut ki price kia hai');
  check('single saved price', /Demo Haircut — Rs 500, 30 minute service/.test(r.info), r.info);
  r = await send('k1-context', 'Beard trim');
  check('bare service keeps price context', /Demo Beard Trim — Rs 300, 20 minute service/.test(r.info), r.info);

  r = await send('k1-services', 'Services kya hain?');
  check('services question lists saved services', /Demo Haircut/.test(r.info) && /Demo Skin Fade/.test(r.info), r.info);
  r = await send('k1-timing', 'Kal timing kya hai?');
  check('tomorrow timing from working hours', /2026-12-17 \(thursday\) timing 09:00-19:00/.test(r.info), r.info);
  r = await send('k1-free', 'Kal konsa time khali hai');
  check('free times exclude full 12:00', /11:00/.test(r.info) && /13:00/.test(r.info) && !/12:00/.test(r.info), r.info);
  r = await send('k1-booked', 'Kal konsa time booked hai');
  check('booked times show full 12:00', /12:00/.test(r.info), r.info);
  r = await send('k1-english', 'What times are available tomorrow?');
  check('English availability question', r.error === 'info' && /2026-12-17/.test(r.info) && !/12:00/.test(r.info), r.info);
  r = await send('k1-direct', 'Beard trim kal 12 baje khali hai?');
  check('direct full-slot question gives nearest free time', /12:00 bhara hai/.test(r.info) && /13:00/.test(r.info), r.info);
  r = await send('k1-today-free', 'Aaj konsa time khali hai');
  check('today free times exclude past hours', !/09:00|10:00/.test(r.info) && /11:00/.test(r.info), r.info);
  r = await send('k1-much', 'How much is a haircut?');
  check('English price question', /Rs 500/.test(r.info), r.info);
  check('information questions create no bookings', await count() === seeded);

  r = await send('k1-full', 'beard trim kal 12 baje');
  check('full slot rejected before YES with nearest free time',
    /^DOUBLE_BOOKED:/.test(r.error || '') && /13:00/.test(r.suggestion || '') && !/YES/.test(replyTextFor(r)),
    replyTextFor(r));
  r = await send('k1-full', 'YES');
  check('YES after full slot books nothing', r.ok === false && await count() === seeded, r.error);

  r = await send('k1-outside', 'haircut kal 8 baje');
  check('outside hours rejected before YES', /Outside working hours/.test(r.error || ''), r.error);

  r = await send('k1-three', 'Skin fade 3 din baad 2 baje');
  check('3 din baad asks YES for correct date/time',
    r.ok === 'pending' && r.dateStr === '2026-12-19' && r.startMin === 840, replyTextFor(r));
  check('no booking before YES', await count() === seeded);
  r = await send('k1-three', 'YES');
  check('YES books 3-days-ahead request', r.ok === true && r.appointment.date === '2026-12-19', replyTextFor(r));

  const services = await store.getServices(BIZ);
  const parson = parseIntent('haircut parson 11 baje', services, today);
  const weekday = parseIntent('haircut monday 11am', services, today);
  const romanWeekday = parseIntent('haircut jumma 11 baje', services, today);
  const iso = parseIntent('haircut 2026-12-21 11am', services, today);
  const slash = parseIntent('haircut 21/12/2026 11am', services, today);
  const named = parseIntent('haircut 21 December 2026 11am', services, today);
  check('parson date', parson.dateStr === '2026-12-18', parson.dateStr);
  check('English weekday date', weekday.dateStr === '2026-12-21', weekday.dateStr);
  check('Roman Urdu weekday date', romanWeekday.dateStr === '2026-12-18', romanWeekday.dateStr);
  check('clear ISO, slash and named dates',
    iso.dateStr === '2026-12-21' && slash.dateStr === '2026-12-21' && named.dateStr === '2026-12-21');

  // A shop whose saved price is still DEMO PRICE must not get an invented price.
  const { business } = await store.signupBusiness({
    name: 'Price Missing Test Shop', type: 'barbershop',
    ownerName: 'Test Owner', ownerPhone: '+920000000300',
  });
  await store.approveBusiness({ adminUserId: 'user_admin', businessId: business.id, plan: 'GROWTH' });
  await store.addService({ businessId: business.id, name: 'Beard Trim', durationMin: 20 });
  r = await send('k1-missing', 'Beard trim ki price kya hai?', business.id);
  check('missing price is not invented', /price abhi save nahi hai/.test(r.info) && !/Rs\s*\d/.test(r.info), r.info);

  // Same phone had price context at demo; it must not leak to another shop.
  r = await send('k1-context', 'Beard trim', business.id);
  check('price context stays per shop', r.error === 'info' && /Maaf karein/.test(r.info) && !/Rs\s*\d/.test(r.info), r.info);

  console.log(`\n${passed}/${total} Kaam 1 tests passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
