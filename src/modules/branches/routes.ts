import { MembershipPlan } from '../memberships/membershipPlan.model';
import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth';
import { authorize } from '../../middleware/rbac';
import { requireActiveGym, requireGymFeature } from '../../middleware/gymAccess';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { sendSuccess } from '../../utils/apiResponse';
import { ApiError } from '../../utils/ApiError';
import { ROLES, GYM_FEATURES } from '../../config/constants';
import { objectId, idParam } from '../../validators/common';
import { Gym, type GymDocument } from '../gyms/gym.model';
import { settingsSchema, updateGymSchema } from '../gyms/gym.validators';
import { User } from '../users/user.model';
import { GymTransfer } from '../users/gymTransfer.model';
import { GymTenure } from '../users/gymTenure.model';
import { withMemberSlot } from '../billing/planQuota';
import { Subscription } from '../memberships/subscription.model';
import { Payment } from '../payments/payment.model';
import { Enquiry } from '../enquiries/enquiry.model';
import { Attendance } from '../attendance/attendance.model';
import { Delivery } from '../../jobs/renewals';
import { NotificationQueue } from '../notifications/notificationQueue.model';
import { createOwnedGym, homeGym, branchLimit, rootId, scope, BranchAudit } from './scope';
import { consolidated } from './reports';
import type { AuthedRequest } from '../../types/index';

const router = Router();
const active = { branchInactive: { $ne: true }, status: { $ne: 'suspended' } };
const owner = authorize(ROLES.GYM_OWNER);
async function location(req: AuthedRequest, id: string, includeInactive = false) {
  const home = await homeGym(req.user);
  const target = await Gym.findOne({ ...scope(home), _id: id, ...(includeInactive ? {} : active) }).select(
    '+employees',
  );
  if (!target) throw ApiError.notFound('Branch not found');
  return target;
}
function info(b: GymDocument) {
  return {
    id: String(b._id),
    name: b.name,
    code: b.branchCode ?? 'BR-' + String(b._id).toUpperCase(),
    active: !b.branchInactive && b.status !== 'suspended',
    primary: rootId(b).equals(b._id),
    address: b.address,
    phone: b.phone,
    email: b.email,
    timezone: b.settings.timezone,
    hours: b.settings.workingHours,
    manager: b.branchManager,
  };
}
function event(req: AuthedRequest, b: GymDocument, action: string, subject?: string, destination?: string) {
  return { organizationId: rootId(b), branch: b._id, actor: req.user._id, action, subject, destination };
}
router.use(authenticate, requireActiveGym);
router.get(
  '/',
  asyncHandler<AuthedRequest>(async (req, res) => {
    const home = await homeGym(req.user);
    const manager = req.user.role === 'gym_owner';
    let ids = [home._id];
    if (req.user.role === 'member') {
      const membership = await Subscription.findOne({
        gym: home._id,
        member: req.user._id,
        status: 'active',
        cancelledAt: null,
        startDate: { $lte: new Date() },
        endDate: { $gte: new Date() },
      });
      ids.push(...(membership?.accessBranches ?? []));
    } else if (['trainer', 'staff'].includes(req.user.role)) {
      ids.push(...(await Gym.find({ ...scope(home), employees: req.user._id }).distinct('_id')));
    } else if (!manager) throw ApiError.forbidden('Branch access denied');
    const list = await Gym.find({
      ...scope(home),
      ...(manager ? {} : { _id: { $in: ids }, ...active }),
    }).sort({ branchSlot: 1 });
    sendSuccess(res, {
      data: {
        organizationId: rootId(home),
        home: home._id,
        limit: manager ? branchLimit(home) : undefined,
        branches: list.map((b) =>
          manager
            ? info(b)
            : {
                id: String(b._id),
                name: b.name,
                active: true,
                hours: b.settings.workingHours,
                manager: b.branchManager?.equals(req.user._id),
              },
        ),
      },
    });
  }),
);
router.get(
  '/performance',
  validate({
    query: z.object({
      branch: objectId.optional(),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
    }),
  }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const home = await homeGym(req.user);
    const {
      branch,
      from = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)),
      to = new Date(),
    } = req.validatedQuery as { branch?: string; from?: Date; to?: Date };
    if (from >= to || +to - +from > 3660 * 86400000) throw ApiError.badRequest('Invalid reporting range');
    const manager = req.user.role !== 'gym_owner';
    if (manager && (!branch || req.user.role !== 'staff'))
      throw ApiError.forbidden('Select a managed branch');
    const list = await Gym.find({
      ...scope(home),
      ...(branch ? { _id: branch } : {}),
      ...(manager ? { ...active, branchManager: req.user._id, employees: req.user._id } : {}),
    }).select('+employees');
    if (!list.length) throw ApiError.notFound('No authorized branches');
    if (new Set(list.map((b) => b.settings.currency)).size > 1)
      throw ApiError.conflict('Choose branches with one currency');
    sendSuccess(res, { data: await consolidated(list, from, to) });
  }),
);
router.patch(
  '/:id/hours',
  validate({
    params: idParam,
    body: z
      .object({
        workingHours: z.object({
          open: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
          close: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
        }),
      })
      .strict(),
  }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const b = await location(req, req.params.id);
    if (
      req.user.role !== 'gym_owner' &&
      !(
        req.user.role === 'staff' &&
        b.branchManager?.equals(req.user._id) &&
        b.employees?.some((id) => id.equals(req.user._id))
      )
    )
      throw ApiError.forbidden('Manager access required');
    b.settings.workingHours = req.body.workingHours;
    await b.save();
    await BranchAudit.create(event(req, b, 'hours updated'));
    sendSuccess(res, { data: b.settings.workingHours });
  }),
);
router.use(owner);
router.patch(
  '/:id/plans',
  validate({ params: idParam, body: z.object({ planId: objectId, enabled: z.boolean() }).strict() }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const b = await location(req, req.params.id);
    const { planId, enabled } = req.body;
    const gyms = enabled
      ? await Gym.find({ ...scope(b), ...active, _id: { $ne: b._id } }).distinct('_id')
      : [];
    const updated = await MembershipPlan.updateOne(
      { _id: planId, gym: b._id, deletedAt: null },
      { sharedWith: gyms },
    );
    if (!updated.matchedCount) throw ApiError.notFound('Plan not found');
    await BranchAudit.create(event(req, b, enabled ? 'plan shared' : 'plan unshared', planId));
    sendSuccess(res, { data: { enabled } });
  }),
);
router.get(
  '/directory',
  validate({
    query: z.object({
      q: z.string().max(80).default(''),
      role: z.enum(['member', 'employee']).default('member'),
      page: z.coerce.number().int().min(1).max(10000).default(1),
    }),
  }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const { q, role, page } = req.validatedQuery as { q: string; role: string; page: number };
    const gyms = await Gym.find(scope(await homeGym(req.user))).distinct('_id');
    const items = await User.find({
      gym: { $in: gyms },
      deletedAt: null,
      role: role === 'member' ? 'member' : { $in: ['trainer', 'staff'] },
      $expr: {
        $gte: [
          {
            $indexOfCP: [
              { $toLower: { $concat: ['$name', ' ', '$email'] } },
              { $literal: q.trim().toLowerCase() },
            ],
          },
          0,
        ],
      },
    })
      .select('name gym role email')
      .sort({ name: 1, _id: 1 })
      .skip((page - 1) * 30)
      .limit(30);
    sendSuccess(res, { data: items });
  }),
);
router.post(
  '/',
  validate({
    body: updateGymSchema.extend({
      name: z.string().trim().min(2).max(160),
      settings: settingsSchema.optional(),
    }),
  }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const branch = await createOwnedGym(req.user, req.user._id, req.body);
    sendSuccess(res, { status: 201, data: info(branch) });
  }),
);
router.patch(
  '/:id',
  validate({ params: idParam, body: updateGymSchema.extend({ settings: settingsSchema.optional() }) }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const b = await location(req, req.params.id);
    const { settings, address, ...rest } = req.body;
    b.set(rest);
    if (address) b.set('address', { ...b.toObject().address, ...address });
    if (settings) b.set('settings', { ...b.toObject().settings, ...settings });
    await b.save();
    await BranchAudit.create(event(req, b, 'updated'));
    sendSuccess(res, { data: info(b) });
  }),
);
router.patch(
  '/:id/status',
  validate({ params: idParam, body: z.object({ active: z.boolean() }).strict() }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const b = await location(req, req.params.id, true);
    const gym = b._id;
    if (rootId(b).equals(gym) || b.status === 'suspended')
      throw ApiError.conflict('Primary or suspended branch cannot be changed');
    if (!req.body.active) {
      const blockers = await Promise.all([
        Subscription.exists({
          gym,
          $or: [{ status: 'pending' }, { status: 'active', endDate: { $gte: new Date() } }],
        }),
        Payment.exists({ gym, status: 'created' }),
        Attendance.exists({ gym, status: 'checked_in' }),
        Delivery.exists({ gym, status: { $in: ['queued', 'checking', 'sending'] } }),
        NotificationQueue.exists({ gym, status: { $in: ['pending', 'processing'] } }),
      ]);
      if (blockers.some(Boolean))
        throw ApiError.conflict(
          'Resolve active memberships, pending payments, open visits and scheduled messages first',
        );
    }
    b.branchInactive = !req.body.active;
    await b.save();
    await BranchAudit.create(event(req, b, b.branchInactive ? 'deactivated' : 'activated'));
    sendSuccess(res, { data: info(b) });
  }),
);
router.patch(
  '/:id/team',
  validate({
    params: idParam,
    body: z.object({ userId: objectId, assignment: z.enum(['employee', 'manager', 'remove']) }).strict(),
  }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const b = await location(req, req.params.id);
    const { userId, assignment } = req.body;
    const ids = await Gym.find(scope(b)).distinct('_id');
    const employee = await User.findOne({
      _id: userId,
      role: assignment === 'manager' ? 'staff' : { $in: ['trainer', 'staff'] },
      gym: { $in: ids },
      deletedAt: null,
    });
    if (!employee) throw ApiError.notFound('Employee not found');
    if (assignment === 'remove' && employee.gym?.equals(b._id) && !b.branchManager?.equals(employee._id))
      throw ApiError.conflict('This is the employee home branch. Manage the account from Staff or Trainers.');
    const change =
      assignment === 'remove'
        ? { $pull: { employees: employee._id } }
        : { $addToSet: { employees: employee._id } };
    await Gym.updateOne(
      { _id: b._id },
      {
        ...change,
        ...(assignment === 'manager'
          ? { $set: { branchManager: employee._id } }
          : b.branchManager?.equals(employee._id)
          ? { $unset: { branchManager: 1 } }
          : {}),
      },
    );
    if (assignment === 'remove' && employee.role === 'trainer' && !employee.gym?.equals(b._id)) {
      await User.updateMany(
        { gym: b._id, 'memberProfile.assignedTrainer': employee._id },
        { $unset: { 'memberProfile.assignedTrainer': 1 } },
      );
    }
    await BranchAudit.create(event(req, b, assignment, userId));
    sendSuccess(res, { data: { assignment } });
  }),
);
router.patch(
  '/:id/access',
  validate({
    params: idParam,
    body: z.object({ memberId: objectId, destination: objectId, enabled: z.boolean() }).strict(),
  }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const b = await location(req, req.params.id);
    const { memberId, destination, enabled } = req.body;
    const dest = await location(req, destination, !enabled);
    if (
      b._id.equals(dest._id) ||
      !(await User.exists({ _id: memberId, gym: b._id, role: 'member', deletedAt: null }))
    )
      throw ApiError.badRequest('Invalid access assignment');
    const changed = await Subscription.findOneAndUpdate(
      { gym: b._id, member: memberId, status: 'active', cancelledAt: null, endDate: { $gte: new Date() } },
      enabled ? { $addToSet: { accessBranches: dest._id } } : { $pull: { accessBranches: dest._id } },
    );
    if (!changed) throw ApiError.conflict('No active membership');
    await BranchAudit.create(
      event(req, b, enabled ? 'access granted' : 'access revoked', memberId, destination),
    );
    sendSuccess(res, { data: { enabled } });
  }),
);
router.post(
  '/:id/transfer',
  validate({ params: idParam, body: z.object({ memberId: objectId, destination: objectId }).strict() }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const b = await location(req, req.params.id);
    const { memberId, destination } = req.body;
    const target = await location(req, destination);
    if (b._id.equals(target._id)) throw ApiError.badRequest('Select another branch');
    const now = new Date();
    await withMemberSlot(destination, () =>
      Gym.db.transaction(async (session) => {
        const member = new Types.ObjectId(memberId);
        const gyms = { $in: [b._id, target._id] };
        if (
          (await Subscription.exists({
            member,
            gym: gyms,
            $or: [{ status: 'active', endDate: { $gte: now } }, { status: 'pending' }],
          }).session(session)) ||
          (await Payment.exists({ member, gym: gyms, status: 'created' }).session(session)) ||
          (await Attendance.exists({ member, status: 'checked_in' }).session(session))
        )
          throw ApiError.conflict('Resolve current memberships, payments and open check-ins before moving');
        const moved = await User.updateOne(
          { _id: member, gym: b._id, role: 'member', deletedAt: null },
          { $set: { gym: target._id, 'memberProfile.assignedTrainer': null } },
          { session },
        );
        if (!moved.modifiedCount) throw ApiError.notFound('Member not found');
        await GymTenure.updateMany(
          { member, gym: b._id, endedAt: null },
          { endedAt: now, endReason: 'transferred' },
          { session },
        );
        await GymTenure.create([{ member, gym: target._id, startedAt: now }], { session });
        await GymTransfer.updateMany({ member, status: 'pending' }, { status: 'cancelled' }, { session });
        await GymTransfer.create(
          [
            {
              member,
              fromGym: b._id,
              toGym: target._id,
              requestedBy: req.user._id,
              status: 'accepted',
              completedAt: now,
              expiresAt: now,
            },
          ],
          { session },
        );
        await BranchAudit.create([event(req, b, 'member transferred', memberId, destination)], { session });
      }),
    );
    sendSuccess(res, { data: { moved: true } });
  }),
);
router.patch(
  '/:id/leads',
  requireGymFeature(GYM_FEATURES.CRM),
  validate({
    params: idParam,
    body: z.object({ leadId: objectId, destination: objectId, assignedTo: objectId.nullable() }).strict(),
  }),
  asyncHandler<AuthedRequest>(async (req, res) => {
    const b = await location(req, req.params.id);
    const { leadId, destination, assignedTo } = req.body;
    const target = await location(req, destination);
    if (
      assignedTo &&
      !(await User.exists({
        _id: assignedTo,
        role: 'staff',
        deletedAt: null,
        $or: [{ gym: target._id }, { _id: { $in: target.employees ?? [] } }],
      }))
    )
      throw ApiError.forbidden('Staff not assigned');
    await Gym.db.transaction(async (session) => {
      const result = await Enquiry.updateOne(
        { _id: leadId, gym: b._id, status: { $ne: 'converted' } },
        { gym: target._id, assignedTo },
        { session },
      );
      if (!result.matchedCount) throw ApiError.notFound('Open lead not found');
      await BranchAudit.create([event(req, b, 'lead assigned or moved', leadId, destination)], { session });
    });
    sendSuccess(res, { data: { updated: true } });
  }),
);
export default router;
