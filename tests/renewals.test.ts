import request from 'supertest';
import { createApp } from '../src/app';
import { setupTestDB, teardownTestDB, clearTestDB } from './helpers/db';
import { Subscription } from '../src/modules/memberships/subscription.model';
import { Gym } from '../src/modules/gyms/gym.model';
import { Delivery, drain, enqueue, local, milestone, runRenewals } from '../src/jobs/renewals';
const app = createApp(),
  base = '/api/v1';
beforeAll(async () => {
  await setupTestDB();
  await Delivery.init();
});
afterAll(teardownTestDB);
afterEach(clearTestDB);
async function owner(email: string) {
  const response = await request(app)
    .post(base + '/auth/register')
    .send({ name: 'Owner', email, password: 'Secret@123', gymName: 'Gym A' });
  const verified = await request(app)
    .post(base + '/auth/otp/verify')
    .send({ email, otp: response.body.data.otp, purpose: 'verify_email' })
    .expect(200);
  return { Authorization: 'Bearer ' + verified.body.data.accessToken };
}
async function fixture() {
  const auth = await owner('owner@a.com');
  const post = async (path: string, body: object) =>
    (
      await request(app)
        .post(base + path)
        .set(auth)
        .send(body)
        .expect(201)
    ).body.data;
  const member = await post('/users', {
    name: 'Test Member',
    email: 'member@a.com',
    password: 'Member@123',
    role: 'member',
  });
  const otpResponse = await request(app)
    .post('/api/v1/auth/otp/request')
    .send({ email: 'member@a.com' })
    .expect(200);
  await request(app)
    .post('/api/v1/auth/otp/verify')
    .send({ email: 'member@a.com', otp: otpResponse.body.data.otp })
    .expect(200);
  const plan = await post('/memberships/plans', { name: 'Monthly', durationDays: 30, pricePaise: 50000 });
  const renew = () =>
    post('/memberships/subscriptions', { memberId: member._id, planId: plan._id, markPaid: true });
  await renew();
  const sub = await Subscription.findOne().orFail();
  const gym = await Gym.findById(sub.gym).orFail();
  return { auth, sub, gym, renew };
}
const path = base + '/memberships/renewals';
test('local milestones, preferences, dashboard, tenant scope and early renewal', async () => {
  const { auth, sub, gym, renew } = await fixture();
  const now = new Date('2026-03-08T18:45Z');
  expect(local(now, 'Asia/Kolkata').date).toBe('2026-03-09');
  expect(local(now, 'America/New_York').date).toBe('2026-03-08');
  gym.settings.timezone = 'America/New_York';
  for (const delta of [7, 3, 1, 0, -3, -7, 2]) {
    sub.endDate = new Date(+now + delta * 86400000);
    expect(milestone(sub, gym.settings, now)?.delta).toBe(delta === 2 ? undefined : delta);
  }
  gym.settings.reminders = { enabled: false, email: true, time: '09:00', days: [2], followUp: true };
  expect(milestone(sub, gym.settings, now)).toBeUndefined();
  const other = await owner('other@a.com');
  await request(app)
    .post(path + '/' + sub.id + '/send')
    .set(other)
    .expect(404);
  await request(app)
    .patch(path + '/' + sub.member + '/preferences')
    .set(other)
    .send({ muted: true })
    .expect(404);
  expect((await request(app).get(path).set(other)).body.data.total).toBe(0);
  await request(app)
    .post(path + '/' + sub.id + '/send')
    .set(auth)
    .expect(200);
  await request(app)
    .post(path + '/' + sub.id + '/send')
    .set(auth)
    .expect(400);
  await renew();
  const provider = jest.fn();
  await drain(new Date(), provider);
  expect(provider).not.toHaveBeenCalled();
  const res = await request(app).get(path).set(auth).expect(200);
  expect(res.body.data.metrics.renewed).toBe(1);
  expect(res.body.data.total).toBe(1);
});
test('concurrent claims, restart, temporary rejection and retry', async () => {
  const { sub, gym } = await fixture();
  const now = new Date();
  await Promise.all([1, 2].map(() => enqueue(sub, gym.settings, now, true)));
  expect(await Delivery.countDocuments()).toBe(2);
  await Delivery.updateOne({ channel: 'email' }, { status: 'checking', next: new Date(0) });
  await Delivery.updateOne({ channel: 'inApp' }, { status: 'skipped' });
  const provider = jest.fn().mockRejectedValueOnce({ responseCode: 451 }).mockResolvedValue('250 accepted');
  await Promise.all([drain(now, provider), drain(now, provider)]);
  expect(provider).toHaveBeenCalledTimes(1);
  await drain(new Date(+now + 301000), provider);
  expect(await Delivery.countDocuments({ status: 'accepted', attempts: 2 })).toBe(1);
  await runRenewals();
  expect(await Delivery.countDocuments()).toBe(2);
});

test('saved local rules, member opt out, cancellation and ambiguous handoff', async () => {
  const { auth, sub, gym } = await fixture();
  const now = new Date();
  const reminders = { enabled: true, email: true, followUp: true, time: '00:00', days: [0, -3] };
  await request(app)
    .patch(base + '/gyms/' + gym.id + '/settings')
    .set(auth)
    .send({ timezone: 'Asia/Kolkata', reminders })
    .expect(200);
  const saved = await Gym.findById(gym.id).orFail();
  sub.endDate = now;
  await sub.save();
  expect(milestone(sub, saved.settings, now)?.kind).toBe('today');
  await request(app)
    .patch(path + '/' + sub.member + '/preferences')
    .set(auth)
    .send({ muted: true })
    .expect(200);
  expect(await enqueue(sub, saved.settings, now)).toBe(false);
  await request(app)
    .patch(path + '/' + sub.member + '/preferences')
    .set(auth)
    .send({ muted: false })
    .expect(200);
  expect(await enqueue(sub, saved.settings, now)).toBe(true);
  await Delivery.updateOne({ channel: 'email' }, { status: 'sending' });
  await request(app)
    .post(base + '/memberships/subscriptions/' + sub.id + '/cancel')
    .set(auth)
    .expect(200);
  const provider = jest.fn();
  await drain(new Date(+now + 16 * 60000), provider);
  expect(provider).not.toHaveBeenCalled();
  expect(await Delivery.countDocuments({ status: 'unknown' })).toBe(1);
  expect(await Delivery.countDocuments({ status: 'skipped' })).toBe(1);
});
test('unpaid follow-ups do not count as renewals, confirmation is emitted once after payment', async () => {
  const { auth, sub, gym, renew } = await fixture();
  const now = new Date();
  sub.endDate = now;
  await sub.save();
  const pending = await Subscription.create({
    gym: gym._id,
    member: sub.member,
    plan: sub.plan,
    planSnapshot: sub.planSnapshot,
    startDate: now,
    endDate: new Date(+now + 30 * 86400000),
    createdAt: new Date(+now - 3 * 86400000),
    status: 'pending',
  });
  await Subscription.collection.updateOne(
    { _id: sub._id },
    { $set: { createdAt: new Date(+now - 31 * 86400000), activatedAt: new Date(+now - 31 * 86400000) } },
  );
  gym.settings.reminders = { enabled: true, time: '00:00', days: [-3], email: true, followUp: true };
  await gym.save();
  expect(await enqueue(pending, gym.settings, now)).toBe(true);
  const report = async () => (await request(app).get(path).set(auth).expect(200)).body.data.metrics;
  expect(await report()).toMatchObject({ pending: 1, renewed: 0, conversion: 0 });
  await renew();
  expect(await report()).toMatchObject({ pending: 0, renewed: 1, conversion: 100 });
  const provider = jest.fn().mockResolvedValue('accepted');
  await drain(new Date(), provider);
  expect(provider).not.toHaveBeenCalled();
  const active = await Subscription.findOne({ status: 'active' }).orFail();
  expect(await enqueue(active, gym.settings, new Date(), false, true)).toBe(true);
  expect(await enqueue(active, gym.settings, new Date(), false, true)).toBe(false);
  await drain(new Date(), provider);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(provider.mock.calls[0][0].mail.subject).toBe('Membership renewed');
});

test('scheduler sends the configured milestone once per eligible channel and respects email opt-out', async () => {
  const { sub, gym } = await fixture();
  gym.settings.reminders = { enabled: true, time: '00:00', days: [3], email: false, followUp: true };
  await gym.save();
  sub.endDate = new Date(Date.now() + 3 * 86400000);
  await sub.save();
  const provider = jest.fn().mockResolvedValue('created');
  await runRenewals(provider);
  await runRenewals(provider);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(await Delivery.countDocuments({ channel: 'email' })).toBe(0);
  expect(await Delivery.countDocuments({ channel: 'inApp', status: 'accepted' })).toBe(1);
});
