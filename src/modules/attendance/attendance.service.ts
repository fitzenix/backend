import { scope,homeGym } from '../branches/scope';
import { Types, type FilterQuery } from 'mongoose';
import {
  Attendance,
  type IAttendance,
  type AttendanceDocument,
  type AttendanceSource,
  type AttendanceSession,
} from './attendance.model';
import { User } from '../users/user.model';
import { Gym } from '../gyms/gym.model';
import { Subscription } from '../memberships/subscription.model';
import { ApiError } from '../../utils/ApiError';
import { ROLES, ATTENDANCE_STATUS, SUBSCRIPTION_STATUS } from '../../config/constants';
import { parseListQuery } from '../../utils/pagination';

import {
  buildCheckInQrPayload,
  encodeCheckInQr,
  renderCheckInSticker,
} from '../../utils/checkInSticker';
import type { Ctx } from '../../types/index';

interface CheckInput {
  qr?: {g:string;t:'fitzenix.checkin';v:1};
  memberId?: string;
  source?: AttendanceSource;
}

interface BulkCheckInInput {
  memberIds: string[];
  source?: AttendanceSource;
}

interface ListAttendanceQuery {
  memberId?: string;
  status?: string;
  from?: string | Date;
  to?: string | Date;
  page?: number;
  limit?: number;
  sort?: string;
  order?: string;
}


function requireTenant(ctx: Ctx): string {
  if (!ctx.tenantId) throw ApiError.badRequest('A gym context is required');
  return ctx.tenantId;
}

// A member's daily limit spans branches. Use the home gym's clock for both
// the QR status screen and the write, including days with a DST change.
async function attendanceDay(home: string, now: Date) {
  const timezone = { $ifNull: ['$settings.timezone', 'Asia/Kolkata'] };
  const [day] = await Gym.aggregate<{ start: Date; end: Date; hour: number; allowSelf?: boolean }>([
    { $match: { _id: new Types.ObjectId(home) } },
    { $set: { start: { $dateTrunc: { date: now, unit: 'day', timezone } } } },
    {
      $project: {
        start: 1,
        end: { $dateAdd: { startDate: '$start', unit: 'day', amount: 1, timezone } },
        hour: { $hour: { date: now, timezone } },
        allowSelf: '$settings.allowMemberSelfCheckin',
      },
    },
  ]);
  if (!day) throw ApiError.notFound('Gym not found');
  const session: AttendanceSession = day.hour < 12 ? 'AM' : 'PM';
  return { checkInAt: { $gte: day.start, $lt: day.end }, session, allowSelf: day.allowSelf };
}

async function resolveMember(ctx: Ctx, memberId?: string): Promise<Types.ObjectId> {
  if (ctx.user.role === ROLES.MEMBER) return ctx.user._id;
  const member = await User.findOne({
    _id: memberId,
    gym: requireTenant(ctx),
    role: ROLES.MEMBER,
    deletedAt: null,
  });
  if (!member) throw ApiError.notFound('Member not found in this gym');
  return member._id;
}

const MEMBERSHIP_EXPIRED_MSG =
  'Your membership has expired. Please renew your membership plan to check in.';

/**
 * Ensure the member has a live gym membership before allowing a new check-in.
 * Lazily marks past-due ACTIVE rows as EXPIRED so the UI stays accurate.
 */
async function assertActiveMembership(gymId: string, memberId: Types.ObjectId, location: string, now: Date) {
  await Subscription.updateMany(
    {
      gym: gymId,
      member: memberId,
      status: SUBSCRIPTION_STATUS.ACTIVE,
      endDate: { $lt: now },
    },
    { $set: { status: SUBSCRIPTION_STATUS.EXPIRED } },
  );

  const live = await Subscription.findOne({
    ...(location !== gymId ? { accessBranches: location } : {}),
    startDate: { $lte: now },
    cancelledAt: null,
    gym: gymId,
    member: memberId,
    status: SUBSCRIPTION_STATUS.ACTIVE,
    endDate: { $gte: now },
  }).select('_id accessBranches').lean();

  if (!live) {
    throw ApiError.membershipExpired(MEMBERSHIP_EXPIRED_MSG, {
      reason: 'membership_expired',
    });
  }
  return live;
}

async function loadGymCheckInContext(gymId: string) {
  const gym = await Gym.findById(gymId).lean();
  if (!gym) throw ApiError.notFound('Gym not found');

  const owner =
    (await User.findOne({ _id: gym.owner, role: ROLES.GYM_OWNER }).select('name').lean()) ||
    (await User.findById(gym.owner).select('name').lean());

  const branch =
    [gym.address?.city, gym.address?.line1].filter(Boolean).join(' · ') ||
    gym.branding?.tagline ||
    '';

  return {
    gymId: String(gym._id),
    gymName: gym.name,
    ownerName: owner?.name || 'Gym Owner',
    branchLabel: branch,
    slug: gym.slug,
  };
}

export const attendanceService = {
  async checkIn(ctx: Ctx, { memberId, source,qr }: CheckInput): Promise<AttendanceDocument> {
    const home = requireTenant(ctx);
    const gym = qr?.g ?? home;
    const isSelf = ctx.user.role === ROLES.MEMBER;
    if (qr && (source !== 'qr' || !isSelf)) throw ApiError.forbidden('Invalid scan');
    const now = new Date();
    const day = await attendanceDay(home, now);
    let allowSelf = day.allowSelf;
    if (gym !== home) {
      const origin = await homeGym(ctx.user);
      const branch = await Gym.findOne({
        ...scope(origin), _id: gym, branchInactive: { $ne: true }, status: { $ne: 'suspended' },
      }).select('settings.allowMemberSelfCheckin').lean();
      if (!branch) throw ApiError.forbidden('Invalid check-in location');
      allowSelf = branch.settings?.allowMemberSelfCheckin;
    }
    if (isSelf && allowSelf === false) throw ApiError.forbidden('Self check-in is disabled for this gym');

    const member = await resolveMember(ctx, memberId);
    const subscription = await assertActiveMembership(home, member, gym, now);
    const { checkInAt, session } = day;
    const [memberDoc, todays] = await Promise.all([
      User.findById(member).select('memberProfile.allowTwoSessions').lean(),
      Attendance.find({ member, checkInAt }).select('status session').lean(),
    ]);
    if (todays.some(visit => visit.status === ATTENDANCE_STATUS.CHECKED_IN)) {
      throw ApiError.conflict('An open check-in already exists');
    }
    const allowTwoSessions = memberDoc?.memberProfile?.allowTwoSessions === true;
    const maxSessions = allowTwoSessions ? 2 : 1;
    if (todays.length >= maxSessions) {
      throw ApiError.conflict(
        allowTwoSessions
          ? 'Both check-ins for today have already been used'
          : 'Already checked in today. Ask your gym to enable two sessions a day for a second check-in.',
      );
    }

    if (todays.some(visit => visit.session === session)) {
      throw ApiError.conflict(`Already checked in for the ${session} session today`);
    }

    // Retire missed checkouts only on a valid return visit. The actual departure
    // time and duration are unknown, so leave both null instead of counting overnight hours.
    const start = checkInAt.$gte;
    await Attendance.updateMany(
      {
        member,
        gym: { $in: [home, ...(subscription.accessBranches ?? [])] },
        status: ATTENDANCE_STATUS.CHECKED_IN,
        checkInAt: { $lt: start },
      },
      { $set: { status: ATTENDANCE_STATUS.CHECKED_OUT } },
    );

    return Attendance.create({
      subscription: subscription._id,
      visitKey: [member, start.toISOString(), allowTwoSessions ? session : 'day'].join(':'),
      gym,
      member,
      checkInAt: now,
      session,
      source: source ?? (isSelf ? 'self' : 'staff'),
      recordedBy: ctx.user._id,
    });
  },

  async bulkCheckIn(ctx: Ctx, { memberIds, source }: BulkCheckInInput) {
    if (ctx.user.role === ROLES.MEMBER) {
      throw ApiError.forbidden('Members cannot bulk check-in');
    }
    const gym = requireTenant(ctx);
    const uniqueIds = [...new Set(memberIds.filter(Boolean))];
    if (!uniqueIds.length) throw ApiError.badRequest('Select at least one member');

    const results: {
      memberId: string;
      ok: boolean;
      error?: string;
      record?: AttendanceDocument;
    }[] = [];

    for (const id of uniqueIds) {
      try {
        const record = await attendanceService.checkIn(ctx, {
          memberId: id,
          source: source ?? 'staff',
        });
        results.push({ memberId: id, ok: true, record });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed';
        results.push({ memberId: id, ok: false, error: message });
      }
    }

    const checkedIn = results.filter(r => r.ok).length;
    const failed = results.length - checkedIn;
    return { gymId: gym, checkedIn, failed, results };
  },

  async checkOut(ctx: Ctx, { memberId,qr,source }: CheckInput): Promise<AttendanceDocument> {
    const gym=qr?.g??requireTenant(ctx);
    if(qr && (source!=='qr'||ctx.user.role!==ROLES.MEMBER||!await Gym.exists({...scope(await homeGym(ctx.user)),_id:gym})))throw ApiError.forbidden('Invalid check-out location');
    const member = await resolveMember(ctx, memberId);
    const open = await Attendance.findOne({ gym, member, status: ATTENDANCE_STATUS.CHECKED_IN }).sort({
      checkInAt: -1,
    });
    if (!open) throw ApiError.badRequest('No open check-in found');

    open.checkOutAt = new Date();
    open.status = ATTENDANCE_STATUS.CHECKED_OUT;
    open.durationMinutes = Math.round((open.checkOutAt.getTime() - open.checkInAt.getTime()) / 60_000);
    await open.save();
    return open;
  },

  async list(ctx: Ctx) {
    const gym = requireTenant(ctx);
    const q = (ctx.validatedQuery ?? {}) as ListAttendanceQuery;
    const { page, limit, skip, sort } = parseListQuery(q, { defaultSort: 'checkInAt' });
    const filter: FilterQuery<IAttendance> = { gym };
    if (ctx.user.role === ROLES.MEMBER) filter.member = ctx.user._id;
    else if (q.memberId) filter.member = q.memberId;
    if (q.status) filter.status = q.status as IAttendance['status'];
    if (q.from || q.to) {
      const range: Record<string, Date> = {};
      if (q.from) range.$gte = new Date(q.from);
      if (q.to) range.$lte = new Date(q.to);
      filter.checkInAt = range;
    }
    const [items, total] = await Promise.all([
      Attendance.find(filter)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .select('-__v')
        .populate('member', 'name email phone avatar status')
        .lean(),
      Attendance.countDocuments(filter),
    ]);
    return { items, page, limit, total };
  },

  /** Self-service status used by the member's QR scan flow to decide check-in vs check-out. */
  async myStatus(ctx: Ctx) {
    if (ctx.user.role !== ROLES.MEMBER) {
      throw ApiError.forbidden('Only members have a self check-in status');
    }
    const gym = requireTenant(ctx);
    const member = ctx.user._id;
    const now = new Date();

    // Keep subscription status truthful before deciding check-in eligibility.
    await Subscription.updateMany(
      {
        gym,
        member,
        status: SUBSCRIPTION_STATUS.ACTIVE,
        endDate: { $lt: now },
      },
      { $set: { status: SUBSCRIPTION_STATUS.EXPIRED } },
    );

    const { checkInAt, session: currentSession } = await attendanceDay(gym, now);
    const [memberDoc, todays, liveSub] = await Promise.all([
      User.findById(member).select('memberProfile.allowTwoSessions').lean(),
      Attendance.find({ member, checkInAt }).sort({ checkInAt: 1 }).lean(),
      Subscription.findOne({
        gym,
        member,
        status: SUBSCRIPTION_STATUS.ACTIVE,
        startDate: { $lte: now },
        cancelledAt: null,
        endDate: { $gte: now },
      })
        .select('_id endDate planSnapshot.name')
        .lean(),
    ]);

    const membershipActive = !!liveSub;
    const allowTwoSessions = memberDoc?.memberProfile?.allowTwoSessions === true;
    const maxSessions = allowTwoSessions ? 2 : 1;
    const open = todays.find(r => r.status === ATTENDANCE_STATUS.CHECKED_IN) ?? null;
    const usedSessions = todays.map(r => r.session);

    let canCheckIn = false;
    let blockedReason: string | null = null;
    if (!membershipActive) {
      blockedReason = MEMBERSHIP_EXPIRED_MSG;
    } else if (open) {
      blockedReason = 'You have an open check-in — check out first.';
    } else if (todays.length >= maxSessions) {
      blockedReason = allowTwoSessions
        ? 'Both check-ins for today have already been used.'
        : 'Already checked in today. Ask your gym to enable two sessions a day.';
    } else if (usedSessions.includes(currentSession)) {
      blockedReason = `You already completed the ${currentSession} session today.`;
    } else {
      canCheckIn = true;
    }

    return {
      open,
      todayCount: todays.length,
      allowTwoSessions,
      maxSessions,
      currentSession,
      canCheckIn,
      // Always allow closing an open session even if membership later expired.
      canCheckOut: !!open,
      membershipActive,
      membershipEndsAt: liveSub?.endDate ? new Date(liveSub.endDate).toISOString() : null,
      blockedReason,
    };
  },

  async checkInQrInfo(ctx: Ctx) {
    const gymId = requireTenant(ctx);
    const info = await loadGymCheckInContext(gymId);
    const payload = buildCheckInQrPayload(gymId);
    return {
      ...info,
      payload,
      qrValue: encodeCheckInQr(gymId),
    };
  },

  async checkInStickerPng(ctx: Ctx): Promise<Buffer> {
    const gymId = requireTenant(ctx);
    const info = await loadGymCheckInContext(gymId);
    return renderCheckInSticker(info);
  },
};

export default attendanceService;
