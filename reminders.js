// BookZen customer reminders.
//
// A booking's date/startMin are shop-local wall-clock values with no
// timezone stored on the appointment. The business timezone (default
// Asia/Karachi) converts them to an absolute instant, so reminders
// fire at the right moment even though Railway runs in UTC.
//
// Schedule, decided by lead time when the booking is created:
//   lead > 24h        -> 24h before AND 2h before   (max 2)
//   8h <= lead <= 24h -> 2h before
//   2h <  lead <  8h  -> 1h before
//   45m <= lead <= 2h -> 30m before
//   lead < 45m        -> none
// Reminders are durable rows (see db/reminders-migration.sql), claimed
// before sending, so a restart does not send the same reminder twice.
// If the server was asleep and a reminder is late, it is still sent
// once while more than 10 minutes remain before the appointment;
// at/after that point (and never after the start) it is skipped.

const DEFAULT_TIMEZONE = 'Asia/Karachi';
const LATE_CUTOFF_MIN = 10;
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MIN = [5, 15]; // after attempt 1, then attempt 2
const REMINDER_PLANS = ['DEMO', 'GROWTH', 'PRO']; // Starter: no reminders

const OFFSETS = { '24h': 24 * 60, '2h': 120, '1h': 60, '30m': 30 };

function pad(n) { return String(n).padStart(2, '0'); }

function validTimezone(tz) {
  if (!tz || typeof tz !== 'string') return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch (e) {
    return DEFAULT_TIMEZONE;
  }
}

// Offset (ms) of `tz` from UTC at instant `date`: local = utc + offset.
function tzOffsetMs(tz, date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour) % 24, Number(p.minute), Number(p.second)
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

// Shop-local date ('YYYY-MM-DD') + startMin -> absolute Date.
function appointmentStartUtc(dateStr, startMin, timezone) {
  const tz = validTimezone(timezone);
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const guessUtc = Date.UTC(y, m - 1, d, Math.floor(startMin / 60), startMin % 60);
  let utc = guessUtc - tzOffsetMs(tz, new Date(guessUtc));
  // Re-check once: the offset at the corrected instant can differ
  // around a DST change.
  utc = guessUtc - tzOffsetMs(tz, new Date(utc));
  return new Date(utc);
}

// 'YYYY-MM-DD' for an instant in the business timezone (plan expiry
// is a local date, compared the same way booking.js compares it).
function localDateStr(date, timezone) {
  const tz = validTimezone(timezone);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}`;
}

function reminderKindsForLead(leadMin) {
  if (leadMin > 24 * 60) return ['24h', '2h'];
  if (leadMin >= 8 * 60) return ['2h'];
  if (leadMin > 2 * 60) return ['1h'];
  if (leadMin >= 45) return ['30m'];
  return [];
}

// Growth/Pro feature; DEMO allowed so the demo shop can test it.
// Starter (and any unknown/null plan) gets no reminders. The shop
// must be ACTIVE and its plan must cover the appointment date.
function remindersAllowedForBusiness(business, appointmentDateStr) {
  if (!business || business.status !== 'ACTIVE') return false;
  const plan = String(business.plan || '').toUpperCase();
  if (!REMINDER_PLANS.includes(plan)) return false;
  if (business.planExpiresAt && appointmentDateStr
      && business.planExpiresAt < appointmentDateStr) return false;
  return true;
}

// Create the durable reminder rows for a fresh booking. Idempotent:
// the store's unique (appointment, kind, send_at) key makes a repeat
// call return the existing rows instead of duplicates.
async function scheduleRemindersForAppointment(store, business, appointment, now = new Date()) {
  if (!store || typeof store.addReminder !== 'function') return [];
  if (!appointment || !remindersAllowedForBusiness(business, appointment.date)) return [];
  const startUtc = appointmentStartUtc(appointment.date, appointment.startMin, business.timezone);
  const leadMin = (startUtc.getTime() - now.getTime()) / 60000;
  const kinds = reminderKindsForLead(leadMin);
  const created = [];
  for (const kind of kinds) {
    const sendAt = new Date(startUtc.getTime() - OFFSETS[kind] * 60000);
    if (sendAt.getTime() <= now.getTime()) continue; // never schedule in the past
    const row = await store.addReminder({
      appointmentId: appointment.id,
      businessId: appointment.businessId,
      kind,
      sendAt: sendAt.toISOString(),
      appointmentDate: appointment.date,
      appointmentStartMin: appointment.startMin,
    });
    if (row) created.push(row);
  }
  return created;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

function formatDateLong(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

function formatTime12h(startMin) {
  const h24 = Math.floor(startMin / 60);
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${pad(startMin % 60)} ${suffix}`;
}

function remainingText(remainingMin) {
  const mins = Math.max(1, Math.round(remainingMin));
  if (mins >= 90) {
    const hours = Math.round(mins / 60);
    return `about ${hours} hour${hours === 1 ? '' : 's'}`;
  }
  if (mins >= 55 && mins <= 65) return 'about 1 hour';
  return `about ${mins} minute${mins === 1 ? '' : 's'}`;
}

function cleanBusinessName(name) {
  return String(name || 'the shop')
    .replace(/\s*\(DEMO ONLY[^)]*\)\s*/i, '')
    .trim() || 'the shop';
}

function customerDisplayName(appointment) {
  const name = String((appointment && appointment.customerName) || '').trim();
  if (!name || name === 'Demo Customer') return 'Customer';
  return name;
}

// Which Meta template + body parameters for one reminder.
//  - 24h: the already-Active 'booking_reminder' template, whose
//    wording says "tomorrow" (5 vars: name, business, date, time,
//    service). Only correct for the day-before reminder.
//  - sooner: 'booking_reminder_soon', a generic template that must
//    be created and approved in Meta before live use (see guide).
//    6 vars: name, business, service, date, time, time remaining.
function templateForReminder(reminder, business, appointment, now = new Date()) {
  const name = customerDisplayName(appointment);
  const shop = cleanBusinessName(business && business.name);
  const date = formatDateLong(appointment.date);
  const time = formatTime12h(appointment.startMin);
  if (reminder.kind === '24h') {
    return {
      templateName: 'booking_reminder',
      params: [name, shop, date, time, appointment.serviceName],
    };
  }
  const startUtc = appointmentStartUtc(appointment.date, appointment.startMin, business && business.timezone);
  const remainingMin = (startUtc.getTime() - now.getTime()) / 60000;
  return {
    templateName: 'booking_reminder_soon',
    params: [name, shop, appointment.serviceName, date, time, remainingText(remainingMin)],
  };
}

function redact(text) {
  return String(text || '')
    .replace(/\+?\d[\d\s-]{6,}\d/g, '[number]')
    .slice(0, 300);
}

// Send every reminder that is due. `sendTemplate(to, templateName,
// params, fromPhoneNumberId)` must resolve { ok } / { ok:false, error }.
// Never throws for a single bad reminder; never logs phone or token.
async function processDueReminders(store, { now = new Date(), sendTemplate, logger = console } = {}) {
  const summary = { sent: 0, skipped: 0, failed: 0, retried: 0 };
  if (!store || typeof store.listDueReminders !== 'function' || typeof sendTemplate !== 'function') {
    return summary;
  }
  if (store.ready) await store.ready;
  const due = await store.listDueReminders(now.toISOString());
  // Server slept through several reminders for one booking: only the
  // latest one is useful. Earlier ones are superseded, never spammed
  // together (and the 24h "tomorrow" wording would be wrong by then).
  const latestByAppointment = new Map();
  for (const r of due) latestByAppointment.set(r.appointmentId, r.id);
  for (const reminder of due) {
    try {
      // Claim first: a second run/restart cannot send the same row.
      const claimed = await store.claimReminder(reminder.id, now.toISOString());
      if (!claimed) continue;
      if (latestByAppointment.get(claimed.appointmentId) !== claimed.id) {
        await store.updateReminder(claimed.id, {
          status: 'SKIPPED', lastError: 'superseded by a later reminder',
        });
        summary.skipped += 1;
        continue;
      }
      const skip = async (reason) => {
        await store.updateReminder(claimed.id, { status: 'SKIPPED', lastError: reason });
        summary.skipped += 1;
      };

      const appointment = typeof store.getAppointmentById === 'function'
        ? await store.getAppointmentById(claimed.appointmentId)
        : (store.appointments || []).find((a) => a.id === claimed.appointmentId);
      if (!appointment) { await skip('appointment not found'); continue; }
      const status = String(appointment.status || 'CONFIRMED').toUpperCase();
      if (status !== 'CONFIRMED') { await skip(`appointment ${status.toLowerCase()}`); continue; }
      // Changed after scheduling: the old reminder must not fire with
      // stale details. A reschedule schedules fresh rows.
      if (claimed.appointmentDate && (claimed.appointmentDate !== appointment.date
          || claimed.appointmentStartMin !== appointment.startMin)) {
        await skip('appointment changed');
        continue;
      }
      const business = await store.getBusiness(appointment.businessId);
      if (!business) { await skip('business not found'); continue; }
      if (!remindersAllowedForBusiness(business, appointment.date)) {
        await skip('plan/status does not allow reminders');
        continue;
      }
      if (business.planExpiresAt
          && business.planExpiresAt < localDateStr(now, business.timezone)) {
        await skip('plan expired');
        continue;
      }
      // The Active 24h template says "tomorrow": never send it once
      // the appointment day has arrived in shop-local time.
      if (claimed.kind === '24h'
          && localDateStr(now, business.timezone) >= appointment.date) {
        await skip('24h reminder too late for tomorrow wording');
        continue;
      }
      const startUtc = appointmentStartUtc(appointment.date, appointment.startMin, business.timezone);
      const remainingMin = (startUtc.getTime() - now.getTime()) / 60000;
      if (remainingMin <= LATE_CUTOFF_MIN) {
        // Too late to be useful (covers after-start): never send.
        await skip('too close to appointment start');
        continue;
      }
      if (!appointment.customerPhone) { await skip('no customer phone'); continue; }
      if (!business.whatsappPhoneNumberId) { await skip('shop has no WhatsApp number linked'); continue; }

      const { templateName, params } = templateForReminder(claimed, business, appointment, now);
      const result = await sendTemplate(
        appointment.customerPhone, templateName, params, business.whatsappPhoneNumberId
      );
      if (result && result.ok) {
        await store.updateReminder(claimed.id, {
          status: 'SENT', sentAt: now.toISOString(), lastError: null,
        });
        summary.sent += 1;
        // Show the reminder in the owner's chat history when possible.
        try {
          if (typeof store.listChats === 'function' && typeof store.addMessage === 'function') {
            const chats = await store.listChats(appointment.businessId);
            const chat = chats.find((c) => c.customerPhone === appointment.customerPhone);
            if (chat) {
              await store.addMessage(chat, {
                from: 'bot',
                text: `Reminder sent: ${appointment.serviceName} on ${formatDateLong(appointment.date)} at ${formatTime12h(appointment.startMin)}.`,
              });
            }
          }
        } catch (e) { /* chat history is best-effort only */ }
      } else {
        const error = redact((result && result.error) || 'template send failed');
        const attempts = claimed.attempts || 1;
        const backoffMin = RETRY_BACKOFF_MIN[attempts - 1];
        const nextAttempt = backoffMin
          ? new Date(now.getTime() + backoffMin * 60000) : null;
        // Bounded retry only, and only while it can still arrive
        // usefully before the appointment. No per-minute spam.
        if (attempts < MAX_ATTEMPTS && nextAttempt
            && (startUtc.getTime() - nextAttempt.getTime()) / 60000 > LATE_CUTOFF_MIN) {
          await store.updateReminder(claimed.id, {
            status: 'PENDING', nextAttemptAt: nextAttempt.toISOString(), lastError: error,
          });
          summary.retried += 1;
        } else {
          await store.updateReminder(claimed.id, { status: 'FAILED', lastError: error });
          summary.failed += 1;
        }
        if (logger && logger.log) {
          logger.log(`[reminders] ${claimed.kind} reminder for appointment ${claimed.appointmentId} failed (attempt ${attempts}): ${error}`);
        }
      }
    } catch (e) {
      summary.failed += 1;
      if (logger && logger.log) {
        logger.log(`[reminders] reminder ${reminder.id} error: ${redact(e && e.message ? e.message : e)}`);
      }
    }
  }
  return summary;
}

// Minute checker for the real server only (never started by tests or
// by createServer). Runs once shortly after start to catch reminders
// missed while the free host slept, then every intervalMs. Overlapping
// runs are prevented; the timer is unref'd so it never keeps a
// shutting-down process alive.
function startReminderChecker(store, { sendTemplate, intervalMs = 60000, logger = console } = {}) {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await processDueReminders(store, { now: new Date(), sendTemplate, logger });
    } catch (e) {
      if (logger && logger.log) {
        logger.log(`[reminders] checker error: ${redact(e && e.message ? e.message : e)}`);
      }
    } finally {
      running = false;
    }
  }
  const first = setTimeout(tick, 5000);
  if (first.unref) first.unref();
  const timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  return {
    stop() { clearTimeout(first); clearInterval(timer); },
    tick,
  };
}

module.exports = {
  DEFAULT_TIMEZONE,
  LATE_CUTOFF_MIN,
  MAX_ATTEMPTS,
  appointmentStartUtc,
  localDateStr,
  reminderKindsForLead,
  remindersAllowedForBusiness,
  scheduleRemindersForAppointment,
  templateForReminder,
  processDueReminders,
  startReminderChecker,
};
