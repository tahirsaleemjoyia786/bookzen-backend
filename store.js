// BookZen MVP — in-memory demo store only.
// No real business data, no real WhatsApp keys, no database, no paid service.
// All data is reset every time the server restarts. DEMO ONLY.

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
function createStore() {
  const users = [];
  const businesses = [];
  const services = [];
  const staff = [];
  const appointments = [];
  const chats = []; // { id, businessId, customerPhone, customerName, messages: [] }
  const payments = []; // Phase 5: { id, businessId, plan, amount, months, method, paidAt, newExpiresAt }
  const reminders = []; // { id, appointmentId, businessId, kind, sendAt, status, attempts, ... }
  let seq = 1;
  const id = (prefix) => `${prefix}_${seq++}`;

  // --- Seed: one Super Admin (demo login, NOT a real account) ---
  users.push({
    id: 'user_admin',
    name: 'Demo Super Admin',
    role: 'SUPER_ADMIN', // SUPER_ADMIN | BUSINESS_OWNER | STAFF
    phone: '+920000000000', // demo placeholder, not a real number
    businessId: null,
  });

  // --- Seed: one DEMO barbershop, already Active, so the booking test has data ---
  // Primary MVP demo = men's barbershop (haircuts, fades, beard trims).
  // Services are configurable per business (see addService below), so a
  // salon, clinic or gym can be added later with completely different services.
  const demoBusiness = {
    id: 'biz_demo_barbershop',
    name: 'Demo Barbershop (DEMO ONLY — not a real business)',
    type: 'barbershop',
    status: 'ACTIVE', // PENDING | ACTIVE | PAUSED | BLOCKED
    plan: 'DEMO',
    planExpiresAt: null, // DEMO never expires
    ownerName: 'Demo Owner',
    ownerPhone: '+920000000001', // demo placeholder
    whatsappPhoneNumberId: '1362775043595891', // Meta test number id
    timezone: 'Asia/Karachi',
    workingHours: {
      // 24h clock, local demo hours. Mon=1 ... Sun=0 in JS getDay() terms handled in booking.js.
      monday:    { open: '09:00', close: '19:00' },
      tuesday:   { open: '09:00', close: '19:00' },
      wednesday: { open: '09:00', close: '19:00' },
      thursday:  { open: '09:00', close: '19:00' },
      friday:    { open: '09:00', close: '19:00' },
      saturday:  { open: '09:00', close: '18:00' },
      sunday:    { open: '10:00', close: '16:00' },
    },
  };
  businesses.push(demoBusiness);

  users.push({
    id: 'user_demo_owner',
    name: 'Demo Owner',
    role: 'BUSINESS_OWNER',
    phone: '+920000000001',
    businessId: demoBusiness.id,
  });

  // DEMO barbershop services. Prices are invented DEMO values only —
  // not a real shop's menu. These are men's haircut / fade / beard services
  // because the first demo is a barbershop; other business types use
  // different service rows (see addService).
  const demoServices = [
    { name: 'Demo Haircut', durationMin: 30, priceLabel: 'Rs 500' },
    { name: 'Demo Beard Trim', durationMin: 20, priceLabel: 'Rs 300' },
    { name: 'Demo Skin Fade', durationMin: 40, priceLabel: 'Rs 700' },
  ];
  for (const s of demoServices) {
    services.push({ id: id('svc'), businessId: demoBusiness.id, ...s });
  }

  // DEMO staff. Names are placeholders, not real employees of any business.
  const demoStaff = [{ name: 'Demo Barber A' }, { name: 'Demo Barber B' }];
  for (const s of demoStaff) {
    staff.push({ id: id('staff'), businessId: demoBusiness.id, ...s });
    users.push({
      id: id('user_staff'),
      name: s.name,
      role: 'STAFF',
      phone: '+920000000002',
      businessId: demoBusiness.id,
      staffId: staff[staff.length - 1].id,
    });
  }

  return {
    users, businesses, services, staff, appointments, chats, payments, reminders,
    nextId: id,
    // List helpers (same shape as the Postgres store's): server.js uses
    // these so it does not read the raw arrays directly.
    async listBusinesses() { return businesses; },
    async listChats(businessId) {
      return chats.filter((c) => !businessId || c.businessId === businessId);
    },

    // --- Business signup + Super Admin approval flow ---
    // A new business ALWAYS starts as PENDING. It cannot take bookings
    // until a Super Admin sets it to ACTIVE.
    // NOTE (Phase 1): all store methods are async, matching the Postgres
    // store in db/pg_store.js. Values returned are identical to before.
    async signupBusiness({ name, type, ownerName, ownerPhone }) {
      const biz = {
        id: id('biz'),
        name,
        type: type || 'barbershop',
        status: 'PENDING',
        plan: null,
        planExpiresAt: null,
        ownerName,
        ownerPhone,
        timezone: 'Asia/Karachi',
        workingHours: demoBusiness.workingHours,
      };
      businesses.push(biz);
      const owner = {
        id: id('user'),
        name: ownerName,
        role: 'BUSINESS_OWNER',
        phone: ownerPhone,
        businessId: biz.id,
      };
      users.push(owner);
      return { business: biz, owner };
    },

    async approveBusiness({ adminUserId, businessId, plan }) {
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
      return { ok: true, business: biz };
    },

    async setBusinessStatus({ adminUserId, businessId, status }) {
      const admin = users.find((u) => u.id === adminUserId);
      if (!admin || admin.role !== 'SUPER_ADMIN') {
        return { ok: false, error: 'Only a Super Admin can change business status.' };
      }
      const biz = businesses.find((b) => b.id === businessId);
      if (!biz) return { ok: false, error: 'Business not found.' };
      biz.status = status;
      return { ok: true, business: biz };
    },

    // --- Phase 5: record a manual payment (JazzCash / Easypaisa / bank) ---
    // Sets the business's plan and extends its expiry by `months`
    // calendar months. If the old expiry is still in the future, the
    // extension starts from the old expiry; if it already passed (or
    // there was none), it starts from today. When the expiry date
    // passes, booking.js stops taking bookings for that business.
    async recordPayment({ adminUserId, businessId, plan, months, amount, method }) {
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
      const payment = {
        id: id('pay'),
        businessId: biz.id,
        plan,
        amount: amount != null && amount !== '' ? Number(amount) : null,
        months: n,
        method: method || 'manual',
        paidAt: new Date().toISOString(),
        newExpiresAt: biz.planExpiresAt,
      };
      payments.push(payment);
      return { ok: true, business: biz, payment };
    },

    async listPayments(businessId) {
      return payments.filter((p) => !businessId || p.businessId === businessId);
    },
async getBusiness(id) { return businesses.find((b) => b.id === id) || null; },
    async getServices(businessId) { return services.filter((s) => s.businessId === businessId); },
    // Services are configurable per business: any business can add its own
    // service rows. Example: a salon added later could add a facial or
    // manicure here, without changing the barbershop demo's services.
    async addService({ businessId, name, durationMin }) {
      if (!businessId || !name || !durationMin) return null;
      const svc = { id: id('svc'), businessId, name, durationMin, priceLabel: 'DEMO PRICE' };
      services.push(svc);
      return svc;
    },
    async getStaff(businessId) { return staff.filter((s) => s.businessId === businessId); },
    async getAppointments(businessId) {
      return appointments.filter((a) => a.businessId === businessId);
    },

    // Owner view: an owner only sees their own business's appointments.
    // Staff view: a staff member only sees appointments assigned to
    // their own staff record (Phase 3 staff login).
    async getAppointmentsForUser(userId) {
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

    // Staff login: find a user by their verified phone number.
    async getUserByPhone(phone) {
      return users.find((u) => u.phone === phone) || null;
    },


    async addAppointment(appt) {
      const row = { id: id('appt'), status: 'CONFIRMED', createdAt: new Date().toISOString(), ...appt };
      appointments.push(row);
      return row;
    },
async getAppointmentById(appointmentId) {
  return appointments.find((a) => a.id === appointmentId) || null;
},

// --- Customer reminders (durable rows in Postgres; same shape here) ---
async addReminder({ appointmentId, businessId, kind, sendAt, appointmentDate, appointmentStartMin }) {
  const existing = reminders.find(
    (r) => r.appointmentId === appointmentId && r.kind === kind && r.sendAt === sendAt
  );
  if (existing) return existing;
  const row = {
    id: id('rem'), appointmentId, businessId, kind, sendAt,
    appointmentDate: appointmentDate || null,
    appointmentStartMin: appointmentStartMin != null ? appointmentStartMin : null,
    status: 'PENDING', attempts: 0, nextAttemptAt: null,
    claimedAt: null, sentAt: null, lastError: null,
    createdAt: new Date().toISOString(),
  };
  reminders.push(row);
  return row;
},
async listDueReminders(nowIso) {
  const nowMs = Date.parse(nowIso);
  // Recover a claim abandoned by a crash/restart over 10 min ago.
  for (const r of reminders) {
    if (r.status === 'SENDING' && r.claimedAt
        && nowMs - Date.parse(r.claimedAt) > 10 * 60000) {
      r.status = 'PENDING';
      r.claimedAt = null;
    }
  }
  return reminders
    .filter((r) => r.status === 'PENDING'
      && Date.parse(r.sendAt) <= nowMs
      && (!r.nextAttemptAt || Date.parse(r.nextAttemptAt) <= nowMs))
    .sort((a, b) => Date.parse(a.sendAt) - Date.parse(b.sendAt));
},
async claimReminder(reminderId, nowIso) {
  const row = reminders.find((r) => r.id === reminderId);
  if (!row || row.status !== 'PENDING') return null;
  if (row.nextAttemptAt && Date.parse(row.nextAttemptAt) > Date.parse(nowIso)) return null;
  row.status = 'SENDING';
  row.attempts += 1;
  row.claimedAt = nowIso;
  return row;
},
async updateReminder(reminderId, patch) {
  const row = reminders.find((r) => r.id === reminderId);
  if (!row) return null;
  Object.assign(row, patch);
  return row;
},
async listReminders(appointmentId) {
  return reminders.filter((r) => !appointmentId || r.appointmentId === appointmentId);
},
    async getOrCreateChat({ businessId, customerPhone, customerName }) {
      let chat = chats.find(
        (c) => c.businessId === businessId && c.customerPhone === customerPhone
      );
      if (!chat) {
        chat = {
          id: id('chat'),
          businessId,
          customerPhone,
          customerName: customerName || 'Demo Customer',
          messages: [],
        };
        chats.push(chat);
      }
      return chat;
    },

    async addMessage(chat, { from, text }) {
      const msg = { id: id('msg'), from, text, at: new Date().toISOString() };
      chat.messages.push(msg);
      return msg;
    },
  };
}

module.exports = { createStore };
