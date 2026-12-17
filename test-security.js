// BookZen M2 security tests (2026-12-16).
// Local in-memory store, fake Firebase verifier, fake Meta secret.
// No live Supabase, Railway, Meta or Firebase call is made.
// Run from backend/: node test-security.js

const { createServer } = require('./server');
const { testOptions, authHeaders, signedMetaHeaders } = require('./test-security-helper');

const results = [];
function check(name, passed, detail) {
  results.push({ name, passed });
  console.log(`${passed ? 'PASS' : 'FAIL'} — ${name}${detail ? ` — ${detail}` : ''}`);
}

async function request(base, method, path, { token, body, raw, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token) Object.assign(finalHeaders, authHeaders(token));
  let finalBody = raw;
  if (body !== undefined) {
    finalHeaders['Content-Type'] = 'application/json';
    finalBody = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, {
    method,
    headers: finalHeaders,
    body: finalBody,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, body: json, text };
}

const get = (base, path, token) => request(base, 'GET', path, { token });
const post = (base, path, body, token) => request(base, 'POST', path, { token, body });

function metaPayload(id, text) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { phone_number_id: '1362775043595891' },
          contacts: [{ profile: { name: 'Security Customer ä' }, wa_id: '923000000123' }],
          messages: [{
            from: '923000000123',
            id,
            type: 'text',
            text: { body: text },
          }],
        },
      }],
    }],
  };
}

async function main() {
  const { server, store } = createServer(undefined, testOptions());
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const demo = 'biz_demo_barbershop';
  let noSecretServer;

  try {
    // A second shop proves owner-to-owner isolation.
    const other = await store.signupBusiness({
      name: 'Other Security Shop',
      type: 'barbershop',
      ownerName: 'Other Owner',
      ownerPhone: '+920000000201',
    });
    await store.approveBusiness({
      adminUserId: 'user_admin',
      businessId: other.business.id,
      plan: 'DEMO',
    });

    let r = await get(base, '/health');
    check('health remains public', r.status === 200 && r.body.ok === true);

    r = await get(base, '/businesses');
    check('business list without token is 401', r.status === 401);
    r = await get(base, '/businesses', 'not-a-real-token');
    check('business list with bad token is 401', r.status === 401);
    r = await get(base, '/businesses', 'owner');
    check('owner cannot list all businesses', r.status === 403);
    r = await get(base, '/businesses', 'admin');
    check('Super Admin can list businesses', r.status === 200 && r.body.businesses.length >= 2);

    // Signup phone is derived from the token, not the spoofed body.
    r = await post(base, '/signup', {
      name: 'No Token Shop', ownerName: 'No Token', ownerPhone: '+920000000000',
    });
    check('signup without token is 401', r.status === 401);
    const signup = await post(base, '/signup', {
      name: 'New Security Shop',
      type: 'barbershop',
      ownerName: 'New Owner',
      ownerPhone: '+920000000000', // spoof attempt: admin placeholder
    }, 'new-owner');
    check(
      'signup ignores spoofed body phone',
      signup.status === 201
        && signup.body.owner.phone === '+920000000200'
        && signup.body.business.ownerPhone === '+920000000200'
    );
    r = await post(base, '/signup', {
      name: 'Duplicate Shop', ownerName: 'New Owner',
    }, 'new-owner');
    check('duplicate signup phone is 409', r.status === 409);

    // Body adminUserId cannot turn an owner into Super Admin.
    r = await post(base, '/admin/approve', {
      adminUserId: 'user_admin',
      businessId: signup.body.business.id,
      plan: 'DEMO',
    }, 'owner');
    check('owner plus fake adminUserId is still 403', r.status === 403);
    r = await post(base, '/admin/approve', {
      adminUserId: 'user_demo_owner', // ignored; token is admin
      businessId: signup.body.business.id,
      plan: 'DEMO',
    }, 'admin');
    check('Super Admin token approves shop', r.status === 200 && r.body.ok === true);

    r = await post(base, '/admin/status', {
      businessId: signup.body.business.id, status: 'WHATEVER',
    }, 'admin');
    check('invalid admin status is 400', r.status === 400);
    r = await post(base, '/admin/payment', {
      businessId: signup.body.business.id,
      plan: 'GROWTH', months: 1, amount: 5000, method: 'JazzCash',
    }, 'owner');
    check('owner cannot record payment', r.status === 403);
    r = await post(base, '/admin/payment', {
      businessId: signup.body.business.id,
      plan: 'GROWTH', months: 1, amount: 5000, method: 'JazzCash',
    }, 'admin');
    check('Super Admin can record payment', r.status === 200 && r.body.ok === true);
    r = await get(base, '/payments', 'owner');
    check('owner cannot list all payments', r.status === 403);
    r = await get(base, '/payments', 'admin');
    check('Super Admin can list payments', r.status === 200 && r.body.payments.length === 1);

    // /me ignores a spoofed phone query.
    r = await get(base, '/me?phone=%2B920000000000', 'owner');
    check('/me returns token account, not query account',
      r.status === 200 && r.body.user.id === 'user_demo_owner');
    r = await get(base, '/me', 'unknown');
    check('unknown verified phone has no account', r.status === 404);

    // Simulated webhook cannot bypass Meta signature publicly.
    const simulated = {
      businessId: demo,
      customerPhone: '+920000000123',
      customerName: 'Simulation Customer',
      text: 'beard trim kal 12 baje',
    };
    r = await post(base, '/webhook', simulated);
    check('simulated webhook without token is 401', r.status === 401);
    r = await post(base, '/webhook', simulated, 'staff');
    check('staff cannot simulate customer message', r.status === 403);
    r = await post(base, '/webhook', {
      ...simulated, businessId: other.business.id,
    }, 'owner');
    check('owner cannot simulate another shop', r.status === 403);
    r = await post(base, '/webhook', simulated, 'owner');
    check('owner simulation still asks YES first',
      r.status === 200 && r.body.status === 'awaiting_confirmation');
    r = await post(base, '/webhook', { ...simulated, text: 'YES' }, 'owner');
    check('owner simulation books only after YES', r.status === 200 && r.body.ok === true);

    // Private shop data.
    r = await get(base, `/bookings?businessId=${demo}`);
    check('bookings without token are 401', r.status === 401);
    r = await get(base, `/bookings?businessId=${other.business.id}`, 'owner');
    check('owner cannot read another shop bookings', r.status === 403);
    r = await get(base, '/bookings?userId=user_demo_owner', 'staff');
    check('staff cannot request another user bookings', r.status === 403);
    r = await get(base, '/bookings', 'staff');
    check('staff can read own bookings', r.status === 200 && Array.isArray(r.body.bookings));

    const privatePaths = [
      `/chats?businessId=${other.business.id}`,
      `/services?businessId=${other.business.id}`,
      `/staff?businessId=${other.business.id}`,
    ];
    let allBlocked = true;
    for (const path of privatePaths) {
      const blocked = await get(base, path, 'owner');
      if (blocked.status !== 403) allBlocked = false;
    }
    check('owner cannot read another shop chats/services/staff', allBlocked);

    r = await post(base, '/services', {
      businessId: demo, name: 'Staff Service', durationMin: 30,
    }, 'staff');
    check('staff cannot add service', r.status === 403);
    r = await post(base, '/services', {
      businessId: other.business.id, name: 'Wrong Shop Service', durationMin: 30,
    }, 'owner');
    check('owner cannot add service to another shop', r.status === 403);
    r = await post(base, '/services', {
      businessId: demo, name: 'Owner Test Service', durationMin: 30,
    }, 'owner');
    check('owner can add own service', r.status === 201 && r.body.ok === true);

    // Meta signature: exact raw bytes, including extra spaces/unicode.
    const payload = metaPayload('wamid.security.1', 'beard trim kal 11 baje');
    const raw = JSON.stringify(payload).replace('{"object"', '{  "object"');
    const chatsBefore = store.chats.length;
    r = await request(base, 'POST', '/webhook', {
      raw,
      headers: { 'Content-Type': 'application/json' },
    });
    check('Meta POST without signature is 401', r.status === 401 && store.chats.length === chatsBefore);
    r = await request(base, 'POST', '/webhook', {
      raw,
      headers: signedMetaHeaders(raw, 'wrong-local-test-secret'),
    });
    check('Meta POST with wrong signature is 401', r.status === 401 && store.chats.length === chatsBefore);
    r = await request(base, 'POST', '/webhook', {
      raw,
      headers: signedMetaHeaders(raw),
    });
    check('signed Meta raw body is accepted', r.status === 200 && store.chats.length === chatsBefore + 1);

    // Missing META_APP_SECRET fails closed instead of accepting Meta.
    const second = createServer(store, testOptions({ metaAppSecret: null }));
    noSecretServer = second.server;
    await new Promise((resolve) => noSecretServer.listen(0, resolve));
    const noSecretBase = `http://127.0.0.1:${noSecretServer.address().port}`;
    const raw2 = JSON.stringify(metaPayload('wamid.security.2', 'sab ki price'));
    r = await request(noSecretBase, 'POST', '/webhook', {
      raw: raw2,
      headers: signedMetaHeaders(raw2),
    });
    check('missing Meta secret fails closed with 503', r.status === 503);

    r = await request(base, 'POST', '/webhook', {
      raw: '{not json',
      headers: { 'Content-Type': 'application/json' },
    });
    check('invalid JSON is 400', r.status === 400);
  } finally {
    server.close();
    if (noSecretServer) noSecretServer.close();
  }

  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} security tests passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});