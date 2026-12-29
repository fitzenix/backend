import { billingGym } from '../modules/branches/scope';
import { Schema, model, Types } from 'mongoose';
import { Gym, type GymDocument, type GymSettings } from '../modules/gyms/gym.model';
import { User } from '../modules/users/user.model';
import { Subscription, type ISubscription } from '../modules/memberships/subscription.model';
import { NotificationPreferences } from '../modules/notifications/notificationPreference.model';
import { notificationService } from '../modules/notifications/notification.service';
import { computeGymAccess } from '../modules/billing/billing.access';
import { deliverRenewal } from '../services/mail/mail.service';
import { renewalEmail } from '../services/mail/templates';
import { Payment } from '../modules/payments/payment.model';
import { env } from '../config/env';
import { logger } from '../config/logger';

const schema = new Schema(
  {
    gym: { type: Schema.Types.ObjectId, required: true },
    member: { type: Schema.Types.ObjectId, required: true },
    subscription: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, required: true },
    key: { type: String, required: true, unique: true },
    slot: { type: String, required: true, unique: true },
    delta: Number,
    expiry: Date,
    manual: Boolean,
    channel: { type: String, required: true },
    scheduledAt: Date,
    next: Date,
    deliveredAt: Date,
    attempts: { type: Number, default: 0 },
    status: { type: String, default: 'queued' },
    responses: [String],
  },
  { timestamps: true },
);
schema.index({ status: 1, next: 1 });
schema.index({ gym: 1, member: 1, scheduledAt: -1 });
export const Delivery = model('RenewalDelivery', schema);
type Sub = ISubscription & { _id: Types.ObjectId };
const day = 86400000;
const formatters = new Map<string, Intl.DateTimeFormat>();
export function local(date: Date, timeZone: string) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(date);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const dateKey = [p.year, p.month, p.day].join('-');
  return { date: dateKey, time: p.hour + ':' + p.minute, ordinal: Date.parse(dateKey) / day };
}
export function rules(s: GymSettings) {
  const zone = s.timezone || 'Asia/Kolkata';
  const { enabled, email, followUp, time, days } = s.reminders ?? {
    enabled: true,
    email: true,
    followUp: true,
    time: '09:00',
    days: [s.membershipExpiryReminderDays ?? 7, 3, 1, 0, -3, -7],
  };
  try {
    local(new Date(), zone);
  } catch {
    return {
      enabled: false,
      email: false,
      followUp: false,
      timezone: 'Asia/Kolkata',
      days: [] as number[],
      time: '09:00',
    };
  }
  return { timezone: zone, enabled, email, followUp, time, days };
}
export function milestone(sub: Sub, settings: GymSettings, now: Date, manual = false) {
  const r = rules(settings),
    today = local(now, r.timezone);
  if (sub.cancelledAt || sub.status === 'cancelled' || (!manual && (!r.enabled || today.time < r.time)))
    return;
  const payment = sub.status === 'pending';
  const delta = local(payment ? sub.createdAt : sub.endDate, r.timezone).ordinal - today.ordinal;
  if (payment) {
    if (!manual && (!r.followUp || delta >= 0 || !r.days.includes(delta))) return;
    return { kind: 'payment', delta };
  }
  if (delta < 0 && !r.followUp) return;
  const old = delta < 0 ? 'post_' + -delta : 'pre_' + delta;
  if (!manual && (!r.days.includes(delta) || sub.expiryRemindersSent?.includes(old))) return;
  return { kind: delta < 0 ? 'expired' : delta === 0 ? 'today' : 'upcoming', delta };
}
async function current(sub: Sub) {
  const scope = { gym: sub.gym, member: sub.member };
  const newer = {
    $or: [{ createdAt: { $gt: sub.createdAt } }, { createdAt: sub.createdAt, _id: { $gt: sub._id } }],
  };
  if (
    await Subscription.exists({
      ...scope,
      ...newer,
      $and: [
        {
          $or: [
            { status: { $in: ['active', 'expired'] } },
            { status: 'cancelled', payment: { $ne: null } },
            ...(sub.status === 'pending' ? [{ status: 'pending' }] : []),
          ],
        },
      ],
    })
  )
    return false;
  if (
    sub.status !== 'active' &&
    (await Subscription.exists({
      ...scope,
      status: 'active',
      _id: { $ne: sub._id },
      ...(sub.status === 'pending' ? { activatedAt: { $gte: sub.createdAt } } : {}),
    }))
  )
    return false;
  if (sub.status === 'pending') {
    if (await Payment.exists({ ...scope, subscription: sub._id, status: { $in: ['paid', 'refunded'] } }))
      return false;
    const previous = await Subscription.exists({ ...scope, status: { $in: ['active', 'expired'] } });
    if (!previous) return false;
  }
  return true;
}
async function available(gym: GymDocument) {
  if (gym.branchInactive || gym.status === 'suspended' || gym.deletedAt) return false;
  try {
    return computeGymAccess(await billingGym(gym)).allowed;
  } catch (error) {
    logger.warn({ branch: gym._id, error }, 'Skipping unavailable branch');
    return false;
  }
}
async function eligible(sub: Sub, channel: string, kind: string, manual: boolean, now: Date) {
  const [gym, user, pref] = await Promise.all([
    Gym.findOne({ _id: sub.gym, deletedAt: null }),
    User.findOne({
      _id: sub.member,
      gym: sub.gym,
      role: 'member',
      status: 'active',
      deletedAt: null,
      renewalMutedGym: { $ne: sub.gym },
    }),
    NotificationPreferences.findOne({ user: sub.member, gym: { $in: [sub.gym, null] } }).lean(),
  ]);
  if (
    !gym ||
    !(await available(gym)) ||
    !user ||
    pref?.status === 'inactive' ||
    pref?.membership === false ||
    (kind === 'payment' && pref?.payments === false)
  )
    return;
  const r = rules(gym.settings);
  if (kind !== 'renewed' && kind !== 'payment' && !manual) {
    // Prefer a specific unpaid renewal follow-up if its date coincides with expiry.
    const pending = await Subscription.findOne({
      gym: sub.gym,
      member: sub.member,
      status: 'pending',
      createdAt: { $gt: sub.activatedAt ?? sub.createdAt },
    })
      .sort({ createdAt: -1, _id: -1 })
      .lean();
    if (
      pending &&
      pref?.payments !== false &&
      milestone(pending, gym.settings, now) &&
      (await current(pending))
    )
      return;
  }
  if (
    channel === 'email' &&
    (!r.email || !user.email || user.memberProfile?.preferences?.emailUpdates === false)
  )
    return;
  if (channel === 'inApp' && user.memberProfile?.preferences?.pushNotifications === false) return;
  if (kind === 'renewed') {
    if (!r.enabled || sub.status !== 'active' || !sub.activatedAt || sub.cancelledAt || sub.endDate < now)
      return;
  } else if (milestone(sub, gym.settings, now, manual)?.kind !== kind) return;
  if (!(await current(sub))) return;
  const quiet = pref?.quietHours;
  const time = local(now, r.timezone).time;
  const defer =
    quiet?.enabled &&
    (quiet.start < quiet.end
      ? time >= quiet.start && time < quiet.end
      : quiet.start !== quiet.end && (time >= quiet.start || time < quiet.end));
  return { gym, user, r, defer };
}

export async function enqueue(
  sub: Sub,
  settings: GymSettings,
  now: Date,
  manual = false,
  confirmation = false,
) {
  const r = rules(settings);
  const event = confirmation ? { kind: 'renewed', delta: 0 } : milestone(sub, settings, now, manual);
  if (!event) return false;
  await Delivery.init();
  const { kind, delta } = event;
  let queued = false;
  for (const channel of confirmation ? ['email'] : ['email', 'inApp']) {
    if (channel === 'email' && !r.email) continue;
    const slot = [
      sub.gym,
      sub.member,
      channel,
      confirmation ? sub._id : local(now, r.timezone).date,
      confirmation ? 'receipt' : 'notice',
    ].join(':');
    const key = manual ? slot : [sub.gym, sub._id, channel, kind, delta].join(':');
    if (await Delivery.exists({ $or: [{ key }, { slot }] })) continue;
    if (!(await eligible(sub, channel, kind, manual, now))) continue;
    try {
      await Delivery.create({
        gym: sub.gym,
        member: sub.member,
        subscription: sub._id,
        kind,
        key,
        slot,
        manual,
        delta,
        expiry: sub.endDate,
        channel,
        scheduledAt: now,
        next: now,
      });
      queued = true;
    } catch (e) {
      if ((e as { code: number }).code !== 11000) throw e;
    }
  }
  return queued;
}
type Message = {
  to: string;
  mail: ReturnType<typeof renewalEmail>;
  gym: Types.ObjectId;
  user: Types.ObjectId;
  key: string;
};
type Provider = (message: Message) => Promise<string>;
const providers: Partial<Record<'email' | 'inApp' | 'whatsapp', Provider>> = {
  email: async (m) => String(await deliverRenewal(m.to, m.mail)),
  inApp: async (m) => {
    if (!env.isProd) return 'simulation';
    await notificationService.notify({
      gym: m.gym,
      user: m.user,
      type: 'membership',
      event: 'member.membership_expiry',
      title: m.mail.subject,
      body: m.mail.text,
      data: { deepLink: 'Plan' },
      dedupeKey: m.key,
    });
    return 'created';
  },
};
export async function drain(clock?: Date, override?: Provider) {
  const started = clock ?? new Date();
  await Delivery.updateMany({ status: 'checking', next: { $lte: started } }, { $set: { status: 'queued' } });
  // A crash after handing off to SMTP has an ambiguous outcome. Never replay blindly.
  await Delivery.updateMany(
    { status: 'sending', updatedAt: { $lt: new Date(+started - 900000) } },
    { $set: { status: 'unknown' } },
  );
  for (let i = 0; i < 100; i++) {
    const now = clock ?? new Date();
    const job = await Delivery.findOneAndUpdate(
      { status: 'queued', next: { $lte: now } },
      { $set: { status: 'checking', next: new Date(+now + 120000) } },
      { sort: { next: 1 }, new: true },
    );
    if (!job) break;
    const claim = { _id: job._id, status: 'checking', next: job.next };
    const sub = await Subscription.findOne({
      _id: job.subscription,
      gym: job.gym,
      member: job.member,
    }).lean();
    const ctx = sub && (await eligible(sub, job.channel, job.kind, !!job.manual, now));
    if (
      !sub ||
      !ctx ||
      +sub.endDate !== Number(job.expiry) ||
      (!job.manual && job.kind !== 'renewed' && milestone(sub, ctx.gym.settings, now)?.delta !== job.delta)
    ) {
      await Delivery.updateOne(claim, { status: 'skipped' });
      continue;
    }
    if (ctx.defer) {
      await Delivery.updateOne(claim, { status: 'queued', next: new Date(+now + 300000) });
      continue;
    }
    const { gym, user, r } = ctx;
    const mail = renewalEmail(
      job.kind,
      user.name,
      gym.name,
      sub.planSnapshot?.name || 'Membership',
      local(sub.endDate, r.timezone).date,
      gym,
    );
    // Recheck the exact term after loading preferences and rendering the message.
    const unchanged = await Subscription.exists({
      _id: sub._id,
      gym: job.gym,
      member: job.member,
      status: sub.status,
      endDate: sub.endDate,
      cancelledAt: null,
    });
    if (!unchanged) {
      await Delivery.updateOne(claim, { status: 'skipped' });
      continue;
    }
    const provider = override || providers[job.channel as keyof typeof providers];
    if (!provider) throw Error('Unknown channel');
    if (
      !(await Delivery.updateOne(claim, { $set: { status: 'sending' }, $inc: { attempts: 1 } })).modifiedCount
    )
      continue;
    let response: string;
    try {
      response = await provider({ to: user.email, mail, gym: job.gym, user: job.member, key: job.key });
    } catch (err) {
      const e = (err ?? {}) as {
        code?: string;
        responseCode?: number;
        statusCode?: number;
        command?: string;
      };
      const code = e.responseCode || e.statusCode || 0;
      const retry =
        (code >= 400 && code < 500 && !!e.responseCode) ||
        code === 429 ||
        (!e.responseCode && code >= 500) ||
        ['ECONNREFUSED', 'EAI_AGAIN', 'EDNS'].includes(e.code || '') ||
        e.command === 'CONN';
      const status =
        retry && job.attempts < 3
          ? 'queued'
          : retry || code || e.code === 'MAIL_DISABLED'
          ? 'failed'
          : 'unknown';
      await Delivery.updateOne(
        { _id: job._id },
        {
          $set: { status, next: new Date(+now + 300000 * 3 ** job.attempts) },
          $push: { responses: String(code || e.code || 'Unconfirmed delivery').slice(0, 120) },
        },
      );
      continue;
    }
    await Delivery.updateOne(
      { _id: job._id },
      {
        $set: { status: response === 'simulation' ? 'simulated' : 'accepted', deliveredAt: new Date() },
        $push: { responses: response.slice(0, 200) },
      },
    );
  }
}
// One full scan per local delivery window. A restart discards only this
// optimization. Unique delivery keys remain authoritative across instances.
const scanned = new Map<string, { window: string; at: Date }>();
let running = false;
export async function runRenewals(override?: Provider) {
  if (running) return;
  running = true;
  try {
    await Delivery.init();
    const now = new Date();
    await drain(undefined, override);
    for await (const gym of Gym.find({ deletedAt: null, status: { $in: ['trial', 'active'] } }).cursor()) {
      const r = rules(gym.settings);
      if (!r.enabled || !(await available(gym))) continue;
      const today = local(now, r.timezone);
      const id = String(gym._id);
      const stamp = JSON.stringify([today.date, today.time >= r.time, r]);
      const last = scanned.get(id);
      const checkpoint = last?.window === stamp ? last.at : null;
      const since = new Date(Math.max(+now - day, checkpoint ? +checkpoint - 60000 : 0));
      const filters: Record<string, unknown>[] = [{ activatedAt: { $gte: since }, status: 'active' }];
      if (today.time >= r.time && !checkpoint) {
        for (const delta of new Set(r.days)) {
          // UTC envelope includes all IANA offsets. milestone() verifies local date.
          const midnight = (today.ordinal + delta) * day;
          const range = {
            $gte: new Date(midnight - 14 * 3600000),
            $lt: new Date(midnight + day + 12 * 3600000),
          };
          filters.push({ status: { $in: ['active', 'expired'] }, endDate: range });
          if (delta < 0 && r.followUp) filters.push({ status: 'pending', createdAt: range });
        }
      }
      let complete = true;
      for await (const sub of Subscription.find({ gym: gym._id, $or: filters })
        .lean()
        .cursor({ batchSize: 100 })) {
        try {
          if (
            sub.status === 'active' &&
            sub.activatedAt &&
            +sub.activatedAt >= +now - day &&
            (await Subscription.exists({
              gym: gym._id,
              member: sub.member,
              createdAt: { $lt: sub.createdAt },
              $or: [{ payment: { $ne: null } }, { status: 'expired' }],
            }))
          )
            await enqueue(sub, gym.settings, now, false, true);
          await enqueue(sub, gym.settings, now);
        } catch (err) {
          complete = false;
          logger.error({ err }, 'Renewal scheduling failed');
        }
      }
      if (complete) scanned.set(id, { window: stamp, at: now });
    }
    await drain(undefined, override);
  } finally {
    running = false;
  }
}
