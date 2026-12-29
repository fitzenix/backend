import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { sendSuccess } from '../../utils/apiResponse';
import { ApiError } from '../../utils/ApiError';
import { validate } from '../../middleware/validate';
import { sendLimiter } from '../../middleware/rateLimit';
import { idParam } from '../../validators/common';
import { Subscription } from './subscription.model';
import { Gym } from '../gyms/gym.model';
import { User } from '../users/user.model';
import { enqueue, rules, local } from '../../jobs/renewals';

const router = Router();
const query = z.object({
  q: z.string().trim().max(100).default(''),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  filter: z.enum(['all', 'active', 'week', 'three', 'today', 'expired', 'pending', 'renewed']).default('all'),
});
router.get(
  '/',
  validate({ query }),
  asyncHandler(async (req, res) => {
    sendSuccess(res,{data:await renewalReport(new Types.ObjectId(req.tenantId!),req.validatedQuery as z.infer<typeof query>)});
  }),
);
export async function renewalReport(gym:Types.ObjectId, options:z.infer<typeof query>={page:1,q:'',filter:'all'}){
    const tenant = await Gym.findById(gym);
    if (!tenant) throw ApiError.notFound('Gym not found');
    const { q, page, filter } = options;
    const timezone = rules(tenant.settings).timezone;
    const today = local(new Date(), timezone).date,
      month = today.slice(0, 7);
    const date = (field: string) => ({ $dateToString: { date: field, timezone, format: '%Y-%m-%d' } });
    const inMonth = (field: string) => ({ $eq: [{ $substrBytes: [date(field), 0, 7] }, month] });
    const count = (field: string) => ({ $sum: { $cond: ['$' + field, 1, 0] } });
    const within = (n: number) => ({ $and: ['$active', { $lte: ['$days', n] }] });
    const search = {
      ...(filter === 'all' ? {} : { [filter]: true }),
      $expr: {
        $gte: [
          {
            $indexOfCP: [{ $toLower: { $concat: ['$name', ' ', '$email'] } }, { $literal: q.toLowerCase() }],
          },
          0,
        ],
      },
    };
    const [result] = await Subscription.aggregate([
      { $match: { gym, $or: [{ status: { $ne: 'cancelled' } }, { payment: { $ne: null } }] } },
      { $sort: { member: 1, createdAt: -1, _id: -1 } },
      {
        $project: {
          member: 1,
          status: 1,
          endDate: 1,
          createdAt: 1,
          plan: '$planSnapshot.name',
          paid: { $ifNull: ['$activatedAt', '$createdAt'] },
          payment: 1,
        },
      },
      { $group: { _id: '$member', history: { $push: '$$ROOT' } } },
      {
        $set: {
          valid: {
            $filter: {
              input: '$history',
              as: 's',
              cond: {
                $or: [
                  { $in: ['$$s.status', ['active', 'expired']] },
                  {
                    $and: [
                      { $eq: ['$$s.status', 'cancelled'] },
                      { $ne: [{ $ifNull: ['$$s.payment', null] }, null] },
                    ],
                  },
                ],
              },
            },
          },
          latest: { $first: '$history' },
        },
      },
      { $set: { sub: { $first: '$valid' }, pending: { $eq: ['$latest.status', 'pending'] } } },
      { $match: { 'sub.status': { $in: ['active', 'expired'] } } },
      {
        $lookup: {
          from: User.collection.name,
          localField: '_id',
          foreignField: '_id',
          as: 'u',
          pipeline: [
            { $match: { gym, role: 'member', deletedAt: null } },
            { $project: { name: 1, email: 1, renewalMutedGym: 1 } },
          ],
        },
      },
      { $unwind: '$u' },
      {
        $project: {
          name: '$u.name',
          email: '$u.email',
          muted: { $eq: [{ $ifNull: ['$u.renewalMutedGym', null] }, gym] },
          plan: '$sub.plan',
          expiry: date('$sub.endDate'),
          pending: 1,
          subscription: { $cond: ['$pending', '$latest._id', '$sub._id'] },
          renewed: { $and: [{ $gt: [{ $size: '$valid' }, 1] }, inMonth('$sub.paid')] },
          converted: {
            $anyElementTrue: [
              {
                $map: {
                  input: { $slice: ['$valid', 1, { $size: '$valid' }] },
                  as: 'past',
                  in: inMonth('$$past.endDate'),
                },
              },
            ],
          },
          days: { $dateDiff: { startDate: new Date(), endDate: '$sub.endDate', unit: 'day', timezone } },
        },
      },
      {
        $set: {
          active: { $gte: ['$days', 0] },
          expired: { $lt: ['$days', 0] },
          today: { $eq: ['$days', 0] },
        },
      },
      {
        $set: {
          week: within(7),
          three: within(3),
          due: {
            $or: [
              '$converted',
              { $and: [{ $lte: ['$expiry', today] }, { $eq: [{ $substrBytes: ['$expiry', 0, 7] }, month] }] },
            ],
          },
        },
      },
      {
        $facet: {
          metrics: [
            {
              $group: {
                _id: null,
                ...Object.fromEntries(
                  [
                    'active',
                    'week',
                    'three',
                    'today',
                    'expired',
                    'pending',
                    'renewed',
                    'converted',
                    'due',
                  ].map((f) => [f, count(f)]),
                ),
              },
            },
          ],
          matches: [{ $match: search }, { $count: 'total' }],
          items: [
            { $match: search },
            { $sort: { expiry: -1, _id: 1 } },
            { $skip: (page - 1) * 20 },
            { $limit: 20 },
          ],
        },
      },
    ]).allowDiskUse(true);
    const metrics = result.metrics[0] || {};
    return {items: result.items,
        total: result.matches[0]?.total || 0,
        metrics: {
          ...metrics,
          conversion: metrics.due ? Math.round((metrics.converted * 1000) / metrics.due) / 10 : null,
        },
    };
}
router.post(
  '/:id/send',
  sendLimiter,
  validate({ params: idParam }),
  asyncHandler(async (req, res) => {
    const sub = await Subscription.findOne({ _id: req.params.id, gym: req.tenantId }).lean();
    const gym = await Gym.findById(req.tenantId);
    if (!sub || !gym) throw ApiError.notFound('Membership not found');
    if (!(await enqueue(sub, gym.settings, new Date(), true)))
      throw ApiError.badRequest(
        'Already reminded today, preferences disabled or membership no longer eligible.',
      );
    sendSuccess(res, { data: { queued: true } });
  }),
);
router.patch(
  '/:id/preferences',
  validate({ params: idParam, body: z.object({ muted: z.boolean() }).strict() }),
  asyncHandler(async (req, res) => {
    const result = await User.updateOne(
      { _id: req.params.id, gym: req.tenantId, role: 'member', deletedAt: null },
      { renewalMutedGym: req.body.muted ? req.tenantId : null },
    );
    if (!result.matchedCount) throw ApiError.notFound('Member not found');
    sendSuccess(res, { data: { muted: req.body.muted } });
  }),
);
export default router;
