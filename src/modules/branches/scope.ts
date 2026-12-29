import { Schema, model, Types } from 'mongoose';
import { Gym, type GymDocument } from '../gyms/gym.model';
import type { UserDocument } from '../users/user.model';
import { ApiError } from '../../utils/ApiError';

const oid = Schema.Types.ObjectId;
export const Organization = model(
  'Organization',
  new Schema(
    {
      owner: { type: oid, required: true, index: true },
      primaryBranch: { type: oid, required: true, unique: true },
    },
    { timestamps: true },
  ),
);
const audit = new Schema(
  { organizationId: oid, branch: oid, actor: oid, action: String, subject: oid, destination: oid },
  { timestamps: true },
);
audit.index({ organizationId: 1, createdAt: -1 });
export const BranchAudit = model('BranchAudit', audit);
export const rootId = (gym: GymDocument) => gym.organizationId ?? gym._id;
export function branchLimit(primary: GymDocument) {
  const tier = primary.plan ?? (primary.status === 'trial' ? 'trial' : 'legacy');
  const n = Number(process.env['BRANCH_LIMIT_' + tier.toUpperCase()] ?? 3);
  return Number.isSafeInteger(n) && n >= 1 && n <= 100 ? n : 1;
}
export async function billingGym(gym: GymDocument) {
  if (!gym.organizationId || gym.organizationId.equals(gym._id)) return gym;
  const primary = await Gym.findOne({
    _id: gym.organizationId,
    owner: gym.populated('owner') ?? gym.owner,
    deletedAt: null,
    branchInactive: { $ne: true },
  });
  if (!primary) throw ApiError.forbidden('Organization unavailable');
  return primary;
}
export async function associate(primary: GymDocument) {
  if (!rootId(primary).equals(primary._id)) throw ApiError.conflict('Expected a primary location');
  const id = primary._id;
  await Organization.updateOne(
    { _id: id, owner: primary.owner, primaryBranch: id },
    { $setOnInsert: { owner: primary.owner, primaryBranch: id } },
    { upsert: true },
  );
  const updated = await Gym.updateOne(
    {
      _id: id,
      owner: primary.owner,
      deletedAt: null,
      $or: [{ organizationId: null }, { organizationId: id }],
    },
    {
      $set: {
        organizationId: id,
        branchSlot: 1,
        branchCode: primary.branchCode ?? 'BR-' + String(id).toUpperCase(),
      },
    },
  );
  if (!updated.matchedCount) throw ApiError.conflict('Branch changed during migration');
}
export async function homeGym(user: UserDocument) {
  const home = await Gym.findOne({ _id: user.gym, deletedAt: null });
  if (
    !home ||
    user.status !== 'active' ||
    (user.role === 'gym_owner' && (!home.owner.equals(user._id) || !rootId(home).equals(home._id)))
  )
    throw ApiError.forbidden('Invalid organization');
  return home;
}
export function scope(home: GymDocument) {
  const id = rootId(home);
  return { deletedAt: null, owner: home.owner, $or: [{ _id: id }, { organizationId: id }] };
}
export async function authorizedBranch(user: UserDocument, requested: string) {
  if (
    !/^[a-f\d]{24}$/i.test(requested) ||
    !['gym_owner', 'staff', 'trainer'].includes(user.role) ||
    user.status !== 'active'
  )
    throw ApiError.forbidden('Branch access denied');
  const home = await homeGym(user);
  const branch = await Gym.findOne({
    ...scope(home),
    _id: requested,
    branchInactive: { $ne: true },
    status: { $ne: 'suspended' },
  }).select('+employees');
  if (
    !branch ||
    (user.role !== 'gym_owner' &&
      !branch._id.equals(home._id) &&
      !branch.employees?.some((id) => id.equals(user._id)))
  )
    throw ApiError.forbidden('Branch access denied');
  return branch;
}
/** Each location is a Gym. The owner keeps the original user.gym for login and billing. */
export async function createOwnedGym(
  owner: UserDocument,
  actor: Types.ObjectId,
  details: { name: string; email?: string; phone?: string; address?: object; settings?: object; geo?: object },
) {
  if (owner.role !== 'gym_owner') throw ApiError.forbidden('A gym owner is required');
  const home = await homeGym(owner);
  if (home.branchInactive || home.status === 'suspended') throw ApiError.forbidden('Primary gym inactive');
  const limit = branchLimit(home);
  if (limit <= 1) throw ApiError.forbidden('Branch allowance reached');
  await Gym.init();
  await associate(home);
  const id = new Types.ObjectId();
  for (let slot = 2; slot <= limit; slot++) {
    let branch: GymDocument;
    try {
      branch = await Gym.create({
        ...details,
        _id: id,
        slug: 'branch-' + id,
        organizationId: home._id,
        owner: owner._id,
        branchCode: 'BR-' + String(id).toUpperCase(),
        branchSlot: slot,
        status: 'active',
      });
    } catch (error) {
      // Only a competing location claiming this slot is retryable.
      const duplicate = error as { code?: number; keyPattern?: { branchSlot?: number } };
      if (duplicate.code === 11000 && duplicate.keyPattern?.branchSlot) continue;
      throw error;
    }
    await BranchAudit.create({ organizationId: home._id, branch: id, actor, action: 'created' });
    return branch;
  }
  throw ApiError.forbidden('Branch allowance reached');
}
