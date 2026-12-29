import { Payment } from '../payments/payment.model';
import { User } from '../users/user.model';
import { Subscription } from '../memberships/subscription.model';
import { Attendance } from '../attendance/attendance.model';
import { Enquiry } from '../enquiries/enquiry.model';
import { reportsService } from '../reports/reports.service';
import { renewalReport } from '../memberships/renewal.routes';
import type { GymDocument } from '../gyms/gym.model';

export async function performance(branch: GymDocument, from: Date, to: Date) {
  const gym = branch._id;
  const range = { $gte: from, $lt: to };
  const [dashboard, renewals, staff, trainers, visits, joins, leads, converted, trend, renewed] =
    await Promise.all([
      reportsService.gym(String(gym)),
      renewalReport(gym),
      User.countDocuments({
        role: 'staff',
        deletedAt: null,
        $or: [{ gym }, { _id: { $in: branch.employees ?? [] } }],
      }),
      User.countDocuments({
        role: 'trainer',
        deletedAt: null,
        $or: [{ gym }, { _id: { $in: branch.employees ?? [] } }],
      }),
      Attendance.countDocuments({ gym, checkInAt: range }),
      User.countDocuments({ gym, role: 'member', deletedAt: null, createdAt: range }),
      Enquiry.countDocuments({ gym, createdAt: range }),
      Enquiry.countDocuments({ gym, createdAt: range, status: 'converted' }),
      Payment.aggregate<{ _id: string; paise: number }>([
        {
          $match: {
            gym,
            purpose: { $ne: 'platform' },
            'notes.purpose': { $ne: 'platform' },
            $or: [
              { status: 'paid', paidAt: range },
              { status: 'refunded', updatedAt: range },
            ],
          },
        },
        {
          $group: {
            _id: {
              $dateToString: {
                date: { $cond: [{ $eq: ['$status', 'paid'] }, '$paidAt', '$updatedAt'] },
                format: '%Y-%m',
              },
            },
            paise: {
              $sum: {
                $cond: [{ $eq: ['$status', 'paid'] }, '$amountPaise', { $multiply: [-1, '$amountPaise'] }],
              },
            },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Subscription.aggregate([
        {
          $match: {
            gym,
            $or: [
              { status: { $in: ['active', 'expired'] } },
              { status: 'cancelled', payment: { $ne: null } },
            ],
          },
        },
        { $set: { started: { $ifNull: ['$activatedAt', '$createdAt'] } } },
        { $group: { _id: '$member', first: { $min: '$started' }, dates: { $push: '$started' } } },
        {
          $project: {
            n: {
              $size: {
                $filter: {
                  input: '$dates',
                  cond: {
                    $and: [
                      { $gt: ['$$this', '$first'] },
                      { $gte: ['$$this', from] },
                      { $lt: ['$$this', to] },
                    ],
                  },
                },
              },
            },
          },
        },
        { $group: { _id: null, total: { $sum: '$n' } } },
      ]),
    ]);
  return {
    id: String(gym),
    name: branch.name,
    members: dashboard.members,
    active: dashboard.subscriptions.active,
    expiring: dashboard.subscriptions.expiringSoon,
    expired: renewals.metrics.expired ?? 0,
    conversion: renewals.metrics.conversion,
    today: dashboard.attendance.today,
    monthPaise: dashboard.revenue.thisMonthPaise,
    newThisMonth: dashboard.newMembersThisMonth,
    open: dashboard.openEnquiries,
    pending: dashboard.pendingPayments,
    staff,
    trainers,
    visits,
    joins,
    leads,
    converted,
    renewed: renewed[0]?.total ?? 0,
    trend,
    revenuePaise: trend.reduce((n, r) => n + r.paise, 0),
  };
}
export async function consolidated(branches: GymDocument[], from: Date, to: Date) {
  const rows: Awaited<ReturnType<typeof performance>>[] = [];
  for (let offset = 0; offset < branches.length; offset += 2) {
    rows.push(
      ...(await Promise.all(branches.slice(offset, offset + 2).map((b) => performance(b, from, to)))),
    );
  }
  const sum = (
    k:
      | 'members'
      | 'active'
      | 'visits'
      | 'joins'
      | 'leads'
      | 'converted'
      | 'renewed'
      | 'revenuePaise'
      | 'monthPaise'
      | 'pending',
  ) => rows.reduce((n, r) => n + r[k], 0);
  return {
    from,
    to,
    rows,
    totals: {
      branches: branches.filter((b) => !b.branchInactive && b.status !== 'suspended').length,
      members: sum('members'),
      active: sum('active'),
      visits: sum('visits'),
      joins: sum('joins'),
      pending: sum('pending'),
      leads: sum('leads'),
      converted: sum('converted'),
      renewed: sum('renewed'),
      revenuePaise: sum('revenuePaise'),
      monthPaise: sum('monthPaise'),
      best: rows.slice().sort((a, b) => b.revenuePaise - a.revenuePaise)[0]?.name ?? null,
    },
  };
}
