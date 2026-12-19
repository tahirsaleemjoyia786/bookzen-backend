// BookZen Phase 1 — Postgres store (Supabase / PostgreSQL).
// Same interface and return shapes as store.js (in-memory), but every
// method is async and data lives in Postgres, so it survives a restart.
// Use: createPgStore(pool) or createPgStore() with DATABASE_URL set.
// Tables must already exist — apply db/schema.sql first (Supabase SQL
// Editor, or `node db/setup.js`). This file only SEEDS the demo data
// if the businesses table is empty; it never creates tables.
// No real credentials here: the connection comes from DATABASE_URL only.

const { Pool } = require('pg');

// Same demo working hours as store.js (24h clock, local demo hours).
const WORKING_HOURS = {
  monday: { open: '09:00', close: '19:00' },
  tuesday: { open: '09:00', close: '19:00' },
  wednesday: { open: '09:00', close: '19:00' },
  thursday: { open: '09:00', close: '19:00' },
  friday: { open: '09:00', close: '19:00' },
  saturday: { open: '09:00', close: '18:00' },
  sunday: { open: '10:00', close: '16:00' },
};

function parseJson(v) {
  if (v == null) return v;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (e) { return v; }
  }
  return v;
}
function iso(v) {
  if (v == null) return v;
  if (v instanceof Date) return v.toISOString();
  return v;
}

function mapUser(r) {
  const u = { id: r.id, name: r.name, role: r.role, phone: r.phone, businessId: r.business_id };
  if (r.staff_id) u.staffId = r.staff_id;
  return u;
}
function mapBusiness(r) {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    status: r.status,
    plan: r.plan,
    planExpiresAt: r.plan_expires_at || null,
    ownerName: r.owner_name,
    ownerPhone: r.owner_phone,
    whatsappPhoneNumberId: r.whatsapp_phone_number_id || null,
    timezone: r.timezone || 'Asia/Karachi',
    workingHours: parseJson(r.working_hours) || {},
  };
}
function mapService(r) {
  return { id: r.id, businessId: r.business_id, name: r.name, durationMin: r.duration_min, priceLabel: r.price_label };
}
function mapStaff(r) {
  return { id: r.id, businessId: r.business_id, name: r.name };
}
function mapAppointment(r) {
  return {
    id: r.id,
    businessId: r.business_id,
    serviceId: r.service_id,
    serviceName: r.service_name,
    staffId: r.staff_id,
    staffName: r.staff_name,
    customerPhone: r.customer_phone,
    customerName: r.customer_name,
    date: r.date,
    startMin: r.start_min,
    endMin: r.end_min,
    status: r.status,
    source: r.source,
    createdAt: iso(r.created_at),
  };
}
function mapMessage(r) {
  return { id: r.id, from: r.sender, text: r.text, at: iso(r.at) };
}
function mapReminder(r) {
  return {
    id: r.id,
    appointmentId: r.appointment_id,
    businessId: r.business_id,
    kind: r.kind,
    sendAt: iso(r.send_at),
    appointmentDate: r.appointment_date || null,
    appointmentStartMin: r.appointment_start_min != null ? r.appointment_start_min : null,
    status: r.status,
    attempts: r.attempts || 0,
    nextAttemptAt: iso(r.next_attempt_at) || null,
    claimedAt: iso(r.claimed_at) || null,
    sentAt: iso(r.sent_at) || null,
    lastError: r.last_error || null,
    createdAt: iso(r.created_at),
  };
}
function mapPayment(r) {
  return {
    id: r.id,
    businessId: r.business_id,
    plan: r.plan,
    amount: r.amount,
    months: r.months,
    method: r.method,
    paidAt: iso(r.paid_at),
    newExpiresAt: r.new_expires_at || null,
  };
}

// Phase 5 helpers: plan expiry dates are 'YYYY-MM-DD' strings.
// A business with planExpiresAt = null never expires (DEMO).
function pad2(n) { return String(n).padStart(2, '0'); }
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function addMonths(dateStr, months) {
  const [y, m, day] = dateStr.split('-').map(Number);
  const first = new Date(y, m - 1 + months, 1);
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const d = new Date(first.getFullYear(), first.getMonth(), Math.min(day, lastDay));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function createPgStore(pool) {
  const db = pool || new Pool({ connectionString: process.env.DATABASE_URL });
  const ownsPool = !pool;

  // In-memory caches, loaded from Postgres once (see `ready` below).
  // The returned object's users/businesses/services/staff/appointments/
  // chats properties ARE these arrays, so server.js can read them the
  // same way it reads the in-memory store's arrays.
  const users = [];
  const businesses = [];
  const services = [];
  const staff = [];
  const appointments = [];
  const chats = []; // each chat: { id, businessId, customerPhone, customerName, messages: [] }
  const payments = []; // Phase 5: manual payment records
  const reminders = []; // customer reminder rows (durable)
  let seq = 1;

  async function loadAll() {
    const [u, b, s, st, a, c, m] = await Promise.all([
      db.query('SELECT * FROM users ORDER BY id'),
      db.query('SELECT * FROM businesses ORDER BY id'),
      db.query('SELECT * FROM services ORDER BY id'),
      db.query('SELECT * FROM staff ORDER BY id'),
      db.query('SELECT * FROM appointments ORDER BY created_at, id'),
      db.query('SELECT * FROM chats ORDER BY id'),
      db.query('SELECT * FROM messages ORDER BY at, id'),
    ]);
    users.length = 0; users.push(...u.rows.map(mapUser));
    businesses.length = 0; businesses.push(...b.rows.map(mapBusiness));
    services.length = 0; services.push(...s.rows.map(mapService));
    staff.length = 0; staff.push(...st.rows.map(mapStaff));
    appointments.length = 0; appointments.push(...a.rows.map(mapAppointment));
    chats.length = 0;
    const byId = {};
    for (const row of c.rows) {
      const chat = { id: row.id, businessId: row.business_id, customerPhone: row.customer_phone, customerName: row.customer_name, messages: [] };
      chats.push(chat);
      byId[chat.id] = chat;
    }
    for (const row of m.rows) {
      if (byId[row.chat_id]) byId[row.chat_id].messages.push(mapMessage(row));
    }
    // Payments are loaded separately and tolerantly: if the Phase 5
    // migration has not been run on this database yet, the bot must
    // still start — only the payment endpoints will fail until then.
    payments.length = 0;
    try {
      const p = await db.query('SELECT * FROM payments ORDER BY paid_at, id');
      payments.push(...p.rows.map(mapPayment));
    } catch (e) {
      console.log('[pg_store] payments table not loaded (run the Phase 5 migration): ' + e.message);
    }
    // Reminders likewise: without db/reminders-migration.sql the bot
    // still starts and books; only reminders wait for the migration.
    reminders.length = 0;
    try {
      const r = await db.query('SELECT * FROM reminders ORDER BY send_at, id');
      reminders.push(...r.rows.map(mapReminder));
    } catch (e) {
      console.log('[pg_store] reminders table not loaded (run db/reminders-migration.sql): ' + e.message);
    }
  }

  // Seed exactly like store.js (same ids, same order), only if empty.
  // Order matters: svc_1..3, staff_4 + user_staff_5, staff_6 + user_staff_7,
  // so the next generated id is *_8.
  async function seedIfEmpty() {
    const count = await db.query('SELECT COUNT(*)::int AS n FROM businesses');
    if (count.rows[0].n > 0) return false;
    await db.query(
      "INSERT INTO users (id, name, role, phone, business_id) VALUES ('user_admin','Demo Super Admin','SUPER_ADMIN','+920000000000',NULL)"
    );
    await db.query(
      "INSERT INTO businesses (id, name, type, status, plan, plan_expires_at, owner_name, owner_phone, working_hours) VALUES ('biz_demo_barbershop','Demo Barbershop (DEMO ONLY — not a real business)','barbershop','ACTIVE','DEMO',NULL,'Demo Owner','+920000000001',$1::jsonb)",
      [JSON.stringify(WORKING_HOURS)]
    );
    await db.query(
      "INSERT INTO users (id, name, role, phone, business_id) VALUES ('user_demo_owner','Demo Owner','BUSINESS_OWNER','+920000000001','biz_demo_barbershop')"
    );
    const demoServices = [
      { id: 'svc_1', name: 'Demo Haircut', durationMin: 30, priceLabel: 'Rs 500' },
      { id: 'svc_2', name: 'Demo Beard Trim', durationMin: 20, priceLabel: 'Rs 300' },
      { id: 'svc_3', name: 'Demo Skin Fade', durationMin: 40, priceLabel: 'Rs 700' },
    ];
    for (const s of demoServices) {
      await db.query(
        'INSERT INTO services (id, business_id, name, duration_min, price_label) VALUES ($1,$2,$3,$4,$5)',
        [s.id, 'biz_demo_barbershop', s.name, s.durationMin, s.priceLabel]
      );
    }
    const demoStaff = [
      { staffId: 'staff_4', userId: 'user_staff_5', name: 'Demo Barber A' },
      { staffId: 'staff_6', userId: 'user_staff_7', name: 'Demo Barber B' },
    ];
    for (const s of demoStaff) {
      await db.query('INSERT INTO staff (id, business_id, name) VALUES ($1,$2,$3)', [s.staffId, 'biz_demo_barbershop', s.name]);
      await db.query(
        'INSERT INTO users (id, name, role, phone, business_id, staff_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [s.userId, s.name, 'STAFF', '+920000000002', 'biz_demo_barbershop', s.staffId]
      );
    }
    await db.query("INSERT INTO id_counters (prefix, next_val) VALUES ('seq', 8) ON CONFLICT (prefix) DO NOTHING");
    return true;
  }

  async function init() {
    await seedIfEmpty();
    const counter = await db.query("SELECT next_val FROM id_counters WHERE prefix = 'seq'");
    if (counter.rows.length) {
      seq = counter.rows[0].next_val;
    } else {
      // No counter row (e.g. schema applied without the seed): derive the
      // next id from the largest numeric suffix already in use, so new
      // ids never collide with existing rows.
      const tables = ['users', 'businesses', 'services', 'staff', 'appointments', 'chats', 'messages', 'payments', 'reminders'];
      let max = 0;
      for (const t of tables) {
        const r = await db.query(`SELECT id FROM ${t}`);
        for (const row of r.rows) {
          const m = /_(\d+)$/.exec(row.id || '');
          if (m) max = Math.max(max, parseInt(m[1], 10));
        }
      }
      seq = max + 1;
      await db.query('INSERT INTO id_counters (prefix, next_val) VALUES ($1, $2) ON CONFLICT (prefix) DO UPDATE SET next_val = EXCLUDED.next_val', ['seq', seq]);
    }
    await loadAll();
  }

  const ready = init();

  async function nextId(prefix) {
    await ready;
    const n = seq;
    seq += 1;
    await db.query('UPDATE id_counters SET next_val = $1 WHERE prefix = $2', [seq, 'seq']);
    return `${prefix}_${n}`;
  }

  const store = {
    users, businesses, services, staff, appointments, chats, payments, reminders,
    ready,
    pool: db,
    async close() {
      if (ownsPool) await db.end();
    },
    nextId: (prefix) => nextId(prefix),

    async listBusinesses() {
      await ready;
      return businesses;
    },
    async listChats(businessId) {
      await ready;
      return chats.filter((c) => !businessId || c.businessId === businessId);
    },

    async signupBusiness({ name, type, ownerName, ownerPhone }) {
      const biz = {
        id: await nextId('biz'),
        name,
        type: type || 'barbershop',
        status: 'PENDING',
        plan: null,
        planExpiresAt: null,
        ownerName,
        ownerPhone,
        timezone: 'Asia/Karachi',
        workingHours: { ...WORKING_HOURS },
      };
      await db.query(
        'INSERT INTO businesses (id, name, type, status, plan, plan_expires_at, owner_name, owner_phone, working_hours) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)',
        [biz.id, biz.name, biz.type, biz.status, biz.plan, biz.planExpiresAt, biz.ownerName, biz.ownerPhone, JSON.stringify(biz.workingHours)]
      );
      businesses.push(biz);
      const owner = {
        id: await nextId('user'),
        name: ownerName,
        role: 'BUSINESS_OWNER',
        phone: ownerPhone,
        businessId: biz.id,
      };
      await db.query(
        'INSERT INTO users (id, name, role, phone, business_id) VALUES ($1,$2,$3,$4,$5)',
        [owner.id, owner.name, owner.role, owner.phone, owner.businessId]
      );
      users.push(owner);
      return { business: biz, owner };
    },

    async approveBusiness({ adminUserId, businessId, plan }) {
      await ready;
      const admin = users.find((u) => u.id === adminUserId);
      if (!admin || admin.role !== 'SUPER_ADMIN') {
        return { ok: false, error: 'Only a Super Admin can approve a business.' };
      }
      const biz = businesses.find((b) => b.id === businessId);
      if (!biz) return { ok: false, error: 'Business not found.' };
      if (biz.status !== 'PENDING') {
        return { ok: false, error: `Business is already ${biz.status}, not PENDING.` };
      }
      biz.status = 'ACTIVE';
      biz.plan = plan || 'DEMO';
      await db.query('UPDATE businesses SET status = $1, plan = $2 WHERE id = $3', [biz.status, biz.plan, biz.id]);
      return { ok: true, business: biz };
    },

    async setBusinessStatus({ adminUserId, businessId, status }) {
      await ready;
      const admin = users.find((u) => u.id === adminUserId);
      if (!admin || admin.role !== 'SUPER_ADMIN') {
        return { ok: false, error: 'Only a Super Admin can change business status.' };
      }
      const biz = businesses.find((b) => b.id === businessId);
      if (!biz) return { ok: false, error: 'Business not found.' };
      biz.status = status;
      await db.query('UPDATE businesses SET status = $1 WHERE id = $2', [biz.status, biz.id]);
      return { ok: true, business: biz };
    },

    // Phase 5: same logic as store.js recordPayment (see there).
    async recordPayment({ adminUserId, businessId, plan, months, amount, method }) {
      await ready;
      const admin = users.find((u) => u.id === adminUserId);
      if (!admin || admin.role !== 'SUPER_ADMIN') {
        return { ok: false, error: 'Only a Super Admin can record a payment.' };
      }
      const biz = businesses.find((b) => b.id === businessId);
      if (!biz) return { ok: false, error: 'Business not found.' };
      if (!plan) return { ok: false, error: 'plan is required.' };
      const n = Math.max(1, parseInt(months, 10) || 1);
      const today = todayStr();
      const base = biz.planExpiresAt && biz.planExpiresAt >= today ? biz.planExpiresAt : today;
      biz.plan = plan;
      biz.planExpiresAt = addMonths(base, n);
      await db.query('UPDATE businesses SET plan = $1, plan_expires_at = $2 WHERE id = $3', [biz.plan, biz.planExpiresAt, biz.id]);
      const payment = {
        id: await nextId('pay'),
        businessId: biz.id,
        plan,
        amount: amount != null && amount !== '' ? Number(amount) : null,
        months: n,
        method: method || 'manual',
        paidAt: new Date().toISOString(),
        newExpiresAt: biz.planExpiresAt,
      };
      await db.query(
        'INSERT INTO payments (id, business_id, plan, amount, months, method, paid_at, new_expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [payment.id, payment.businessId, payment.plan, payment.amount, payment.months, payment.method, payment.paidAt, payment.newExpiresAt]
      );
      payments.push(payment);
      return { ok: true, business: biz, payment };
    },

    async listPayments(businessId) {
      await ready;
      return payments.filter((p) => !businessId || p.businessId === businessId);
    },

    async getBusiness(id) {
      await ready;
      return businesses.find((b) => b.id === id) || null;
    },
    async getServices(businessId) {
      await ready;
      return services.filter((s) => s.businessId === businessId);
    },
    async addService({ businessId, name, durationMin }) {
      if (!businessId || !name || !durationMin) return null;
      const svc = { id: await nextId('svc'), businessId, name, durationMin, priceLabel: 'DEMO PRICE' };
      await db.query(
        'INSERT INTO services (id, business_id, name, duration_min, price_label) VALUES ($1,$2,$3,$4,$5)',
        [svc.id, svc.businessId, svc.name, svc.durationMin, svc.priceLabel]
      );
      services.push(svc);
      return svc;
    },
    async getStaff(businessId) {
      await ready;
      return staff.filter((s) => s.businessId === businessId);
    },
    async getAppointments(businessId) {
      await ready;
      return appointments.filter((a) => a.businessId === businessId);
    },
    async getAppointmentsForUser(userId) {
      await ready;
      const user = users.find((u) => u.id === userId);
      if (!user) return [];
      if (user.role === 'SUPER_ADMIN') return appointments;
      if (user.role === 'BUSINESS_OWNER') {
        return appointments.filter((a) => a.businessId === user.businessId);
      }
      if (user.role === 'STAFF') {
        return appointments.filter(
          (a) => a.businessId === user.businessId && a.staffId === user.staffId
        );
      }
      return [];
    },
    async getUserByPhone(phone) {
      await ready;
      return users.find((u) => u.phone === phone) || null;
    },
    async addAppointment(appt) {
      const row = { id: await nextId('appt'), status: 'CONFIRMED', createdAt: new Date().toISOString(), ...appt };
      await db.query(
        'INSERT INTO appointments (id, business_id, service_id, service_name, staff_id, staff_name, customer_phone, customer_name, date, start_min, end_min, status, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',
        [row.id, row.businessId, row.serviceId || null, row.serviceName, row.staffId || null, row.staffName || null, row.customerPhone || null, row.customerName || null, row.date, row.startMin, row.endMin, row.status, row.source || null, row.createdAt]
      );
      appointments.push(row);
      return row;
    },
    async getAppointmentById(appointmentId) {
      await ready;
      // Fresh read: a cancellation made outside this process must
      // stop the reminder even though other data is cached.
      const r = await db.query('SELECT * FROM appointments WHERE id = $1', [appointmentId]);
      if (!r.rows.length) return null;
      const row = mapAppointment(r.rows[0]);
      const i = appointments.findIndex((a) => a.id === appointmentId);
      if (i >= 0) appointments[i] = row; else appointments.push(row);
      return row;
    },

    // --- Customer reminders (durable; unique appointment+kind+send_at) ---
    async addReminder({ appointmentId, businessId, kind, sendAt, appointmentDate, appointmentStartMin }) {
      await ready;
      const row = {
        id: await nextId('rem'), appointmentId, businessId, kind, sendAt,
        appointmentDate: appointmentDate || null,
        appointmentStartMin: appointmentStartMin != null ? appointmentStartMin : null,
        status: 'PENDING', attempts: 0, nextAttemptAt: null,
        claimedAt: null, sentAt: null, lastError: null,
        createdAt: new Date().toISOString(),
      };
      const inserted = await db.query(
        `INSERT INTO reminders (id, appointment_id, business_id, kind, send_at,
           appointment_date, appointment_start_min, status, attempts, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING',0,$8)
         ON CONFLICT (appointment_id, kind, send_at) DO NOTHING
         RETURNING *`,
        [row.id, row.appointmentId, row.businessId, row.kind, row.sendAt,
         row.appointmentDate, row.appointmentStartMin, row.createdAt]
      );
      if (!inserted.rows.length) {
        const existing = await db.query(
          'SELECT * FROM reminders WHERE appointment_id = $1 AND kind = $2 AND send_at = $3',
          [appointmentId, kind, sendAt]
        );
        return existing.rows.length ? mapReminder(existing.rows[0]) : null;
      }
      const saved = mapReminder(inserted.rows[0]);
      reminders.push(saved);
      return saved;
    },
    async listDueReminders(nowIso) {
      await ready;
      // Recover a claim abandoned by a crash/restart over 10 min ago.
      await db.query(
        `UPDATE reminders SET status = 'PENDING', claimed_at = NULL
         WHERE status = 'SENDING' AND claimed_at < $1::timestamptz - interval '10 minutes'`,
        [nowIso]
      );
      const r = await db.query(
        `SELECT * FROM reminders
         WHERE status = 'PENDING' AND send_at <= $1::timestamptz
           AND (next_attempt_at IS NULL OR next_attempt_at <= $1::timestamptz)
         ORDER BY send_at, id`,
        [nowIso]
      );
      return r.rows.map(mapReminder);
    },
    async claimReminder(reminderId, nowIso) {
      await ready;
      // Atomic claim: only one run can move PENDING -> SENDING.
      const r = await db.query(
        `UPDATE reminders
         SET status = 'SENDING', attempts = attempts + 1, claimed_at = $2::timestamptz
         WHERE id = $1 AND status = 'PENDING'
           AND (next_attempt_at IS NULL OR next_attempt_at <= $2::timestamptz)
         RETURNING *`,
        [reminderId, nowIso]
      );
      if (!r.rows.length) return null;
      const row = mapReminder(r.rows[0]);
      const i = reminders.findIndex((x) => x.id === reminderId);
      if (i >= 0) reminders[i] = row; else reminders.push(row);
      return row;
    },
    async updateReminder(reminderId, patch) {
      await ready;
      const cols = {
        status: 'status', nextAttemptAt: 'next_attempt_at', claimedAt: 'claimed_at',
        sentAt: 'sent_at', lastError: 'last_error',
      };
      const sets = [];
      const values = [reminderId];
      for (const [key, col] of Object.entries(cols)) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) {
          values.push(patch[key]);
          sets.push(`${col} = $${values.length}`);
        }
      }
      if (!sets.length) return null;
      const r = await db.query(
        `UPDATE reminders SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, values
      );
      if (!r.rows.length) return null;
      const row = mapReminder(r.rows[0]);
      const i = reminders.findIndex((x) => x.id === reminderId);
      if (i >= 0) reminders[i] = row; else reminders.push(row);
      return row;
    },
    async listReminders(appointmentId) {
      await ready;
      const r = appointmentId
        ? await db.query('SELECT * FROM reminders WHERE appointment_id = $1 ORDER BY send_at', [appointmentId])
        : await db.query('SELECT * FROM reminders ORDER BY send_at');
      return r.rows.map(mapReminder);
    },
    async getOrCreateChat({ businessId, customerPhone, customerName }) {
      await ready;
      let chat = chats.find((c) => c.businessId === businessId && c.customerPhone === customerPhone);
      if (!chat) {
        chat = {
          id: await nextId('chat'),
          businessId,
          customerPhone,
          customerName: customerName || 'Demo Customer',
          messages: [],
        };
        await db.query(
          'INSERT INTO chats (id, business_id, customer_phone, customer_name) VALUES ($1,$2,$3,$4)',
          [chat.id, chat.businessId, chat.customerPhone, chat.customerName]
        );
        chats.push(chat);
      }
      return chat;
    },
    async addMessage(chat, { from, text }) {
      await ready;
      const msg = { id: await nextId('msg'), from, text, at: new Date().toISOString() };
      await db.query(
        'INSERT INTO messages (id, chat_id, sender, text, at) VALUES ($1,$2,$3,$4,$5)',
        [msg.id, chat.id, msg.from, msg.text, msg.at]
      );
      const cached = chats.find((c) => c.id === chat.id);
      if (cached) cached.messages.push(msg);
      else chat.messages.push(msg);
      return msg;
    },
  };

  return store;
}

module.exports = { createPgStore };