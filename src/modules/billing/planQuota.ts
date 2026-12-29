import { billingGym } from '../branches/scope';
import { randomUUID } from 'node:crypto';
import { User } from '../users/user.model';
import { Gym } from '../gyms/gym.model';
import { ApiError } from '../../utils/ApiError';
import { ROLES } from '../../config/constants';
import { computeGymAccess, type GymAccessState } from './billing.access';
import { getPlatformPlan } from './billing.plans';

export interface MemberQuota {
  used: number;
  limit: number | null;
  remaining: number | null;
  planName: string;
  atLimit: boolean;
}

function planNameFor(access: GymAccessState): string {
  if (access.reason === 'trial') return 'Free trial';
  const catalog = access.plan ? getPlatformPlan(access.plan) : undefined;
  return catalog?.name ?? 'your plan';
}

export function nextPlanHint(limit: number | null): string {
  if (limit === 100) return ' Upgrade to Growth (500 members) or Pro (unlimited).';
  if (limit === 500) return ' Upgrade to Pro for unlimited members.';
  return '';
}

export async function countGymMembers(gymId: string): Promise<number> {
  return User.countDocuments({ gym: gymId, role: ROLES.MEMBER, deletedAt: null });
}

export function quotaFrom(access: GymAccessState, used: number): MemberQuota {
  const limit = access.allowed ? access.memberLimit : 0;
  const remaining = limit == null ? null : Math.max(0, limit - used);
  return {
    used,
    limit,
    remaining,
    planName: planNameFor(access),
    atLimit: remaining !== null && remaining <= 0,
  };
}

export async function getMemberQuota(gymId: string, access?: GymAccessState): Promise<MemberQuota> {
  const gym = await Gym.findById(gymId);
  if (!gym) throw ApiError.notFound('Gym not found');
  if(gym.branchInactive) throw ApiError.forbidden("Inactive branch");
  const state = access ?? computeGymAccess(await billingGym(gym));
  const used = await countGymMembers(gymId);
  return quotaFrom(state, used);
}

export function memberLimitReachedMessage(quota: MemberQuota): string {
  if (quota.limit == null) return 'Member limit reached. Upgrade to add more members.';
  return `${quota.planName} allows ${quota.limit} members. You already have ${quota.used}.${nextPlanHint(quota.limit)}`;
}

export async function assertCanAddMembers(gymId: string, addCount = 1, access?: GymAccessState): Promise<MemberQuota> {
  const quota = await getMemberQuota(gymId, access);
  if (addCount <= 0) return quota;
  if (quota.remaining === null) return quota;
  if (quota.remaining < addCount) {
    if (quota.limit === 0) throw ApiError.gymLocked();
    throw new ApiError(403, 'MEMBER_LIMIT_REACHED', memberLimitReachedMessage(quota), quota);
  }
  return quota;
}

// Serialize the final count and write across API workers, including standalone Mongo.
// A crashed worker's lease expires. Only its owner may release it.
export async function withMemberSlot(gymId: string, write: () => Promise<unknown>): Promise<MemberQuota> {
  const token = randomUUID();
  const deadline = Date.now() + 5000;
  while (true) {
    const lock = await Gym.updateOne(
      { _id: gymId, $or: [{ memberWriteUntil: null }, { memberWriteUntil: { $lte: new Date() } }] },
      { $set: { memberWriteToken: token, memberWriteUntil: new Date(Date.now() + 120000) } },
      { timestamps: false },
    );
    if (lock.modifiedCount) break;
    if (Date.now() >= deadline) throw ApiError.tooMany('Another member update is in progress. Please retry.');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  try {
    const quota = await assertCanAddMembers(gymId);
    await write();
    return quota;
  } finally {
    await Gym.updateOne(
      { _id: gymId, memberWriteToken: token },
      { $unset: { memberWriteToken: 1, memberWriteUntil: 1 } },
      { timestamps: false },
    );
  }
}
