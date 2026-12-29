import { importService } from '../src/modules/imports/import.service';
import { Types } from 'mongoose';
import { Gym } from '../src/modules/gyms/gym.model';
import { User } from '../src/modules/users/user.model';
import { withMemberSlot, getMemberQuota } from '../src/modules/billing/planQuota';
import { setupTestDB, teardownTestDB } from './helpers/db';

beforeAll(async () => setupTestDB());
afterAll(async () => teardownTestDB());

test('only one writer gets the last Starter slot, and upgrades expand capacity', async () => {
  const gym = await Gym.create({
    name: 'Quota', slug: 'quota', owner: new Types.ObjectId(), status: 'active',
    plan: 'starter', planPeriodEnd: new Date(Date.now() + 86400000),
  });
  const id = String(gym._id);
  const member = (n: number) => ({
    gym: gym._id, name: 'Test Member', email: 'member' + n + '@example.com',
    role: 'member' as const, passwordHash: 'placeholder',
  });
  await User.insertMany(Array.from({ length: 99 }, (_, n) => member(n)));
  const results = await Promise.allSettled([99, 100].map(n =>
    withMemberSlot(id, () => User.create(member(n))),
  ));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(r => r.status === 'rejected')).toMatchObject({
    reason: { statusCode: 403, code: 'MEMBER_LIMIT_REACHED', details: { used: 100, limit: 100 } },
  });
  await User.updateOne({ gym: gym._id }, { deletedAt: new Date() });
  const result = await importService.importMembers(
    { tenantId: id, user: new User({ _id: gym.owner }) },
    {
      originalname: 'members.csv',
      buffer: Buffer.from('name,email\nFirst Member,first@example.com\nSecond Member,second@example.com'),
    } as Express.Multer.File,
  );
  expect(result.members).toMatchObject({ created: 1, skipped: 1 });
  expect(result.quota).toMatchObject({ used: 100, remaining: 0, skippedForLimit: 1 });
  await Gym.updateOne({ _id: id }, { plan: 'growth' });
  expect(await getMemberQuota(id)).toMatchObject({ used: 100, remaining: 400 });
  await Gym.updateOne({ _id: id }, { plan: 'pro' });
  expect(await getMemberQuota(id)).toMatchObject({ remaining: null, atLimit: false });
});
