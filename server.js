// BookZen MVP backend — plain Node.js http, zero dependencies (except
// `pg`, only used when DATABASE_URL is set — see Phase 1).
// Run:  node server.js            (listens on PORT env var, default 3000)
// Test: node test-mvp.js          (starts this server on a random port)
// Database: by default the in-memory store (data resets on restart).
// Set DATABASE_URL to use the Postgres store instead (db/schema.sql must
// have been applied first — see SUPABASE-GUIDE.md).
// No real WhatsApp, no keys, no paid services. The /webhook endpoint is a
// SIMULATION: it pretends a WhatsApp message arrived and runs the same
// booking logic a real webhook would run later.

const http = require('http');
const { createStore } = require('./store');
const { handleBookingMessage, fmtMin } = require('./booking');
const { verifyIdToken } = require('./firebase_auth');
const { handleMetaWebhook, replyTextFor, sendWhatsAppTemplate } = require('./whatsapp');
const { startReminderChecker } = require('./reminders');
const { verifyMetaSignature, safeEqualText, bearerToken } = require('./security');

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Keep the exact request bytes. Meta's signature is over these bytes,
// not over JSON that was parsed and written again. Normal app requests
// are small; the webhook route allows Meta's larger batched payloads.
function readRawBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(httpError(413, 'Request body is too large.'));
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function parseJson(rawBody) {
  if (!rawBody.length) return {};
  try {
    const body = JSON.parse(rawBody.toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('JSON object required');
    }
    return body;
  } catch (_) {
    throw httpError(400, 'Invalid JSON body.');
  }
}

async function readBody(req) {
  return parseJson(await readRawBody(req));
}

function createServer(store, options = {}) {
  // Tests may inject a fake Firebase verifier / Meta secret. Production
  // passes no options, so it always uses Firebase Admin and Railway's
  // META_APP_SECRET. There is no environment-variable auth bypass.
  const verifyTokenFn = options.verifyIdToken || verifyIdToken;
  const metaAppSecret = () => (
    Object.prototype.hasOwnProperty.call(options, 'metaAppSecret')
      ? options.metaAppSecret
      : process.env.META_APP_SECRET
  );
  // Phase 1: if no store is passed and DATABASE_URL is set, use the
  // Postgres store; otherwise use the in-memory store (default, and
  // what the tests use). The pg store initialises lazily (see its
  // `ready` promise) — every handler awaits it before touching data.
  if (!store) {
    if (process.env.DATABASE_URL) {
      const { createPgStore } = require('./db/pg_store');
      store = createPgStore();
    } else {
      store = createStore();
    }
  }
  // Verify the Firebase ID token on the server, then find the BookZen
  // account by the phone inside that token. IDs, roles and phone numbers
  // sent in a request body/query are never trusted for authorization.
  async function authenticate(req, { requireAccount = true } = {}) {
    const token = bearerToken(req);
    if (!token) throw httpError(401, 'Login required.');
    let decoded;
    try {
      decoded = await verifyTokenFn(token);
    } catch (e) {
      if (e && e.code === 'NOT_CONFIGURED') {
        throw httpError(503, 'Login verification is not configured on the server.');
      }
      throw httpError(401, 'Invalid or expired login token.');
    }
    if (!decoded || !decoded.phone) {
      throw httpError(401, 'Login token has no verified phone number.');
    }
    const user = await store.getUserByPhone(decoded.phone);
    if (requireAccount && !user) {
      throw httpError(403, 'No BookZen account exists for this login.');
    }
    return { uid: decoded.uid, phone: decoded.phone, user };
  }

  async function requireSuperAdmin(req) {
    const { user } = await authenticate(req);
    if (user.role !== 'SUPER_ADMIN') {
      throw httpError(403, 'Only a Super Admin can do this.');
    }
    return user;
  }

  // A Super Admin must name the shop. An owner/staff member is always
  // limited to the shop saved on their own account.
  function authorizedBusinessId(user, requestedBusinessId) {
    if (user.role === 'SUPER_ADMIN') {
      if (!requestedBusinessId) throw httpError(400, 'businessId is required.');
      return requestedBusinessId;
    }
    if (!user.businessId) throw httpError(403, 'This account has no business.');
    if (requestedBusinessId && requestedBusinessId !== user.businessId) {
      throw httpError(403, 'You cannot access another business.');
    }
    return user.businessId;
  }
  const server = http.createServer(async (req, res) => {
    try {
      if (store.ready) await store.ready;
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;

      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, app: 'BookZen MVP (DEMO)', demoOnly: true });
      }// --- Privacy Policy page (Phase 4: Meta needs a Privacy Policy
// URL to switch the BarberZen app from Development to Live) ---
// GET /privacy -> plain HTML page. This page itself collects nothing.
if (req.method === 'GET' && path === '/privacy') {
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BookZen — Privacy Policy</title>
<style>body{font-family:Arial,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.6;color:#222}h1{font-size:24px}h2{font-size:18px;margin-top:28px}</style>
</head><body>
<h1>BookZen — Privacy Policy</h1>
<p><em>Last updated: 19 November 2026. BookZen is currently a demo / MVP.</em></p>
<h2>What BookZen does</h2>
<p>BookZen helps barbershops, salons and similar businesses take bookings
and answer customers over WhatsApp. Customers message the business's
WhatsApp number; BookZen records the booking and shows it to the business
owner and staff in the BookZen app.</p>
<h2>Data we collect</h2>
<ul>
<li>Business details: business name and type, owner name and phone number.</li>
<li>Staff details: staff names and phone numbers added by the business owner.</li>
<li>Bookings: service, staff member, date and time chosen by the customer.</li>
<li>Messages: the WhatsApp messages a customer sends to the business to make
or change a booking, and the replies sent back.</li>
<li>Phone verification: phone numbers verified by one-time code (OTP) when
an owner or staff member signs in.</li>
</ul>
<h2>How we use it</h2>
<p>Only to take and manage bookings, show them to the business owner and
staff, and reply to customers in chat. We do not sell personal data and we
do not use it for advertising.</p>
<h2>Third parties</h2>
<ul>
<li>Meta WhatsApp Cloud API — delivers the WhatsApp messages.</li>
<li>Supabase (Postgres database) — stores businesses, services, staff and bookings.</li>
<li>Firebase Authentication — verifies phone numbers by OTP at sign-in.</li>
</ul>
<p>Data is shared with these providers only as needed to run the service.</p>
<h2>Keeping and deleting data</h2>
<p>Booking data is kept while the business account is active. A customer can
ask the business they booked with to delete their booking details; a business
owner can ask the BookZen admin (through the app) to delete their business
account and its data.</p>
<h2>Children</h2>
<p>BookZen is a tool for businesses and is not directed at children under 13.
We do not knowingly collect data from children.</p>
<h2>Changes to this policy</h2>
<p>If this policy changes, the new version will be posted on this page with a
new “last updated” date.</p>
</body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  return res.end(html);
}

      // --- Meta webhook verification (Phase 4) ---
// Meta calls GET /webhook?hub.mode=subscribe&hub.verify_token=...
// &hub.challenge=... when the webhook is saved in the app
// dashboard. Answer with the challenge only when the verify
// token matches WEBHOOK_VERIFY_TOKEN (set in Railway).
if (req.method === 'GET' && path === '/webhook') {
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge');
  const expected = process.env.WEBHOOK_VERIFY_TOKEN;
  if (mode === 'subscribe' && challenge && expected && safeEqualText(token, expected)) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(challenge);
  }
  return sendJson(res, 403, { ok: false, error: 'Webhook verification failed.' });
}

// --- WhatsApp webhook ---
// Real Meta POSTs must carry a valid X-Hub-Signature-256 over the
// exact raw bytes. The app's simulated chat uses the same route,
// so it instead requires a logged-in owner (own shop) or Super
// Admin; otherwise anyone could bypass Meta's signature.
if (req.method === 'POST' && path === '/webhook') {
  const rawBody = await readRawBody(req, 3 * 1024 * 1024);
  const body = parseJson(rawBody);
  if (body.object === 'whatsapp_business_account') {
    const appSecret = metaAppSecret();
    if (!appSecret) {
      return sendJson(res, 503, { ok: false, error: 'Webhook signature verification is not configured.' });
    }
    if (!verifyMetaSignature(rawBody, req.headers['x-hub-signature-256'], appSecret)) {
      return sendJson(res, 401, { ok: false, error: 'Invalid webhook signature.' });
    }
    await handleMetaWebhook(store, body);
    return sendJson(res, 200, { ok: true });
  }

  const { user } = await authenticate(req);
  if (user.role === 'STAFF') {
    throw httpError(403, 'Staff cannot send simulated customer messages.');
  }
  const businessId = authorizedBusinessId(user, body.businessId);
  const { customerPhone, customerName, text } = body;
  if (!customerPhone || typeof text !== 'string' || !text.trim()) {
    return sendJson(res, 400, { ok: false, error: 'customerPhone and text are required.' });
  }
  const chat = await store.getOrCreateChat({ businessId, customerPhone, customerName });
  await store.addMessage(chat, { from: 'customer', text });
  const result = await handleBookingMessage(store, { businessId, customerPhone, customerName, text, history: chat.messages });
  const reply = replyTextFor(result);
  await store.addMessage(chat, { from: 'bot', text: reply });
  const status = result.ok === true ? 'booked'
    : result.ok === 'pending' || result.ok === 'awaiting' ? 'awaiting_confirmation'
    : result.error === 'info' ? 'info' : 'error';
  return sendJson(res, 200, { ok: result.ok === true, status, reply, appointment: result.appointment || null, error: result.error === 'info' ? null : (result.error || null) });
}

      // --- Business signup (always starts PENDING) ---
      // The owner phone comes from the verified Firebase token. A phone
      // in the body is accepted only so the new app also works during a
      // backend rollback; this server ignores it.
      if (req.method === 'POST' && path === '/signup') {
        const auth = await authenticate(req, { requireAccount: false });
        if (auth.user) {
          return sendJson(res, 409, { ok: false, error: 'An account already exists for this phone.' });
        }
        const body = await readBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const ownerName = typeof body.ownerName === 'string' ? body.ownerName.trim() : '';
        if (!name || !ownerName) {
          return sendJson(res, 400, { ok: false, error: 'name and ownerName are required.' });
        }
        const { business, owner } = await store.signupBusiness({
          name,
          type: typeof body.type === 'string' && body.type.trim() ? body.type.trim() : 'barbershop',
          ownerName,
          ownerPhone: auth.phone,
        });
        return sendJson(res, 201, { ok: true, business, owner });
      }

      // --- Super Admin approval ---
      // adminUserId in the body is never trusted; the ID below comes
      // from the verified Firebase token's BookZen account.
      if (req.method === 'POST' && path === '/admin/approve') {
        const admin = await requireSuperAdmin(req);
        const body = await readBody(req);
        const plan = body.plan || 'DEMO';
        if (!['DEMO', 'STARTER', 'GROWTH', 'PRO'].includes(plan)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid plan.' });
        }
        return sendJson(res, 200, await store.approveBusiness({
          adminUserId: admin.id,
          businessId: body.businessId,
          plan,
        }));
      }

      // --- Super Admin pause/block ---
      if (req.method === 'POST' && path === '/admin/status') {
        const admin = await requireSuperAdmin(req);
        const body = await readBody(req);
        if (!['ACTIVE', 'PAUSED', 'BLOCKED'].includes(body.status)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid business status.' });
        }
        return sendJson(res, 200, await store.setBusinessStatus({
          adminUserId: admin.id,
          businessId: body.businessId,
          status: body.status,
        }));
      }

      // --- Super Admin: record a manual payment (Phase 5) ---
      // Sets the business's plan and extends its expiry date. When the
      // expiry passes, booking.js stops taking bookings for that shop.
      if (req.method === 'POST' && path === '/admin/payment') {
        const admin = await requireSuperAdmin(req);
        const body = await readBody(req);
        const months = Number(body.months);
        const amount = body.amount == null || body.amount === '' ? null : Number(body.amount);
        if (!['STARTER', 'GROWTH', 'PRO'].includes(body.plan)
            || !Number.isInteger(months) || months < 1 || months > 12
            || (amount !== null && (!Number.isFinite(amount) || amount < 0))) {
          return sendJson(res, 400, { ok: false, error: 'Invalid payment details.' });
        }
        return sendJson(res, 200, await store.recordPayment({
          adminUserId: admin.id,
          businessId: body.businessId,
          plan: body.plan,
          months,
          amount,
          method: typeof body.method === 'string' ? body.method : 'manual',
        }));
      }

      // --- Bookings: owner = own shop, staff = own appointments,
      // Super Admin = the shop/user named in the query. ---
      if (req.method === 'GET' && path === '/bookings') {
        const { user } = await authenticate(req);
        const requestedBusinessId = url.searchParams.get('businessId');
        const requestedUserId = url.searchParams.get('userId');
        let raw;
        if (user.role === 'STAFF') {
          authorizedBusinessId(user, requestedBusinessId);
          if (requestedUserId && requestedUserId !== user.id) {
            throw httpError(403, 'Staff can only see their own bookings.');
          }
          raw = await store.getAppointmentsForUser(user.id);
        } else if (user.role === 'BUSINESS_OWNER') {
          if (requestedUserId && requestedUserId !== user.id) {
            throw httpError(403, 'You cannot access another user.');
          }
          raw = await store.getAppointments(authorizedBusinessId(user, requestedBusinessId));
        } else if (requestedUserId) {
          raw = await store.getAppointmentsForUser(requestedUserId);
        } else {
          raw = await store.getAppointments(authorizedBusinessId(user, requestedBusinessId));
        }
        const list = raw.map((a) => ({
          ...a,
          startTime: fmtMin(a.startMin),
          endTime: fmtMin(a.endMin),
        }));
        return sendJson(res, 200, { ok: true, count: list.length, bookings: list });
      }

      // --- Services / staff / chats: logged-in account, own shop only
      // (Super Admin may name a shop). ---
      if (req.method === 'GET' && path === '/services') {
        const { user } = await authenticate(req);
        const businessId = authorizedBusinessId(user, url.searchParams.get('businessId'));
        return sendJson(res, 200, { ok: true, services: await store.getServices(businessId) });
      }
      // Adding a service is owner/Super Admin work, never public.
      if (req.method === 'POST' && path === '/services') {
        const { user } = await authenticate(req);
        if (user.role === 'STAFF') throw httpError(403, 'Staff cannot add services.');
        const body = await readBody(req);
        const businessId = authorizedBusinessId(user, body.businessId);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const durationMin = Number(body.durationMin);
        if (!name || name.length > 100
            || !Number.isInteger(durationMin) || durationMin < 5 || durationMin > 480) {
          return sendJson(res, 400, { ok: false, error: 'A valid name and durationMin are required.' });
        }
        const svc = await store.addService({ businessId, name, durationMin });
        return sendJson(res, 201, { ok: true, service: svc });
      }
      if (req.method === 'GET' && path === '/staff') {
        const { user } = await authenticate(req);
        const businessId = authorizedBusinessId(user, url.searchParams.get('businessId'));
        return sendJson(res, 200, { ok: true, staff: await store.getStaff(businessId) });
      }
      if (req.method === 'GET' && path === '/chats') {
        const { user } = await authenticate(req);
        const businessId = authorizedBusinessId(user, url.searchParams.get('businessId'));
        return sendJson(res, 200, { ok: true, chats: await store.listChats(businessId) });
      }

      // Business and payment lists are Super Admin data.
      if (req.method === 'GET' && path === '/businesses') {
        await requireSuperAdmin(req);
        return sendJson(res, 200, { ok: true, businesses: await store.listBusinesses() });
      }
      if (req.method === 'GET' && path === '/payments') {
        await requireSuperAdmin(req);
        const businessId = url.searchParams.get('businessId');
        return sendJson(res, 200, { ok: true, payments: await store.listPayments(businessId) });
      }


// --- Current account from the verified Firebase token ---
// A phone query may still be sent for backend-rollback
// compatibility, but this server ignores it completely.
if (req.method === 'GET' && path === '/me') {
  const { user } = await authenticate(req, { requireAccount: false });
  if (!user) return sendJson(res, 404, { ok: false, error: 'No account for this phone.' });
  return sendJson(res, 200, {
    ok: true,
    user: { id: user.id, name: user.name, role: user.role, businessId: user.businessId || null, staffId: user.staffId || null },
  });
}
// --- Verify a Firebase OTP login (Phase 3 Stage B) ---
// POST /auth/verify { idToken } -> { ok, uid, phone }
// The app calls this right after OTP so the SERVER, not just
// the app, confirms the phone number is real.
if (req.method === 'POST' && path === '/auth/verify') {
  const body = await readBody(req);
  if (!body.idToken) {
    return sendJson(res, 400, { ok: false, error: 'idToken is required.' });
  }
  try {
    const { uid, phone } = await verifyTokenFn(body.idToken);
    return sendJson(res, 200, { ok: true, uid, phone });
  } catch (e) {
    if (e && e.code === 'NOT_CONFIGURED') {
      return sendJson(res, 503, { ok: false, error: 'OTP verification is not configured on the server yet (FIREBASE_SERVICE_ACCOUNT missing).' });
    }
    return sendJson(res, 401, { ok: false, error: 'Invalid or expired token.' });
  }
}

return sendJson(res, 404, { ok: false, error: 'Not found. See README.md for endpoints.' });
    } catch (e) {
      if (e && e.status) {
        return sendJson(res, e.status, { ok: false, error: e.message });
      }
      console.error('[server] request failed:', e && e.message ? e.message : e);
      return sendJson(res, 500, { ok: false, error: 'Server error.' });
    }
  });
  return { server, store };
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  const { server, store } = createServer();
  // Customer reminders: minute checker, real server start only
  // (createServer alone, as in tests, never starts it).
  startReminderChecker(store, { sendTemplate: sendWhatsAppTemplate });
  server.listen(port, () => {
    console.log(`BookZen MVP backend (DEMO) listening on http://localhost:${port}`);
    console.log(process.env.DATABASE_URL ? 'Store: Postgres (DATABASE_URL set)' : 'Store: in-memory (data resets on restart — see SUPABASE-GUIDE.md for the real database)');
console.log('Endpoints: GET /health, GET /webhook (Meta verify), POST /webhook, POST /signup, POST /admin/approve, GET /bookings, POST /auth/verify, GET /me, POST /admin/payment, GET /payments');


  });
}

module.exports = { createServer };
