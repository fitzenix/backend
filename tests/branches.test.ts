import { enqueue, drain, Delivery } from '../src/jobs/renewals';
import { migrateBranches } from '../src/modules/branches/migration';
import request from 'supertest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db';
import { createApp } from '../src/app';
import { Gym } from '../src/modules/gyms/gym.model';
import { User } from '../src/modules/users/user.model';
import { Invoice } from '../src/modules/payments/invoice.model';
import { Subscription } from '../src/modules/memberships/subscription.model';
import { GymTransfer } from '../src/modules/users/gymTransfer.model';
import { Organization, associate } from '../src/modules/branches/scope';
import { signAccessToken } from '../src/utils/tokens';
import { Types } from 'mongoose';
const app = createApp();
const api = '/api/v1';
let replica: MongoMemoryReplSet;
const original = process.env.BRANCH_LIMIT_TRIAL;
beforeAll(async () => {
  replica = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ launchTimeout: 45000 }],
  });
  await connectDB(replica.getUri());
  await Promise.all([Gym.init(), Organization.init()]);
}, 90000);
afterAll(async () => {
  if (original === undefined) delete process.env.BRANCH_LIMIT_TRIAL;
  else process.env.BRANCH_LIMIT_TRIAL = original;
  await disconnectDB();
  await replica?.stop();
});
async function makeUser(
  gym: string,
  role: 'gym_owner' | 'trainer' | 'staff' | 'member' | 'super_admin',
  id = new Types.ObjectId(),
) {
  const user = await User.create({
    _id: id,
    gym,
    role,
    name: 'Branch tester',
    email: id + '@example.com',
    passwordHash: 'unused',
    status: 'active',
    emailVerified: true,
  });
  return {
    id: String(id),
    headers: { Authorization: 'Bearer ' + signAccessToken({ sub: String(user._id), role, gym }) },
  };
}
async function fixture() {
  const owner = new Types.ObjectId();
  const primary = await Gym.create({
    owner,
    name: 'First branch',
    slug: String(owner),
    status: 'trial',
    trialEndsAt: new Date(Date.now() + 86400000),
  });
  return { primary, ...(await makeUser(String(primary._id), 'gym_owner', owner)) };
}
test('legacy gym, idempotent organization, branch slots and access boundaries', async () => {
  const a = await fixture(),
    b = await fixture();
  process.env.BRANCH_LIMIT_TRIAL = '1';
  const branches = api + '/branches';
  expect((await request(app).get(branches).set(a.headers).expect(200)).body.data.branches).toHaveLength(1);
  await request(app).post(branches).set(a.headers).send({ name: 'No slots' }).expect(403);
  const preview = await migrateBranches();
  expect(preview).toMatchObject({ changed: 2, invalid: 0 });
  expect(await Organization.countDocuments()).toBe(0);
  expect(await migrateBranches(true)).toMatchObject({ changed: 2, invalid: 0 });
  expect(await migrateBranches(true)).toMatchObject({ changed: 0, invalid: 0 });
  await associate(a.primary);
  await associate(a.primary);
  expect(await Organization.countDocuments({ owner: a.id })).toBe(1);
  process.env.BRANCH_LIMIT_TRIAL = '2';
  const results = await Promise.all(
    ['West', 'South'].map((name) => request(app).post(branches).set(a.headers).send({ name })),
  );
  expect(results.map((r) => r.status).sort()).toEqual([201, 403]);
  const id = results.find((r) => r.status === 201)!.body.data.id;
  const header = { 'X-Branch-Id': id };
  await makeUser(id, 'member');
  const local = await request(app).get(api + '/billing/status').set(a.headers).set(header).expect(200);
  const home = await request(app).get(api + '/billing/status').set(a.headers).expect(200);
  expect(local.body.data.gymId).toBe(home.body.data.gymId);
  expect(local.body.data.usage.memberCount).toBe(1);
  expect(home.body.data.usage.memberCount).toBe(0);
  await request(app).get(api + '/billing/status').set(b.headers).set(header).expect(403);
  await request(app)
    .get(api + '/users')
    .set(b.headers)
    .set(header)
    .expect(403);
  await request(app)
    .get(api + '/gyms/' + id)
    .set(b.headers)
    .expect(403);
  await request(app)
    .patch(branches + '/' + id)
    .set(b.headers)
    .send({ name: 'Other' })
    .expect(404);
  await request(app)
    .get(branches + '/performance?branch=' + id)
    .set(b.headers)
    .expect(404);
  await request(app)
    .post(api + '/users')
    .set(a.headers)
    .set({ 'X-Branch-Id': 'all' })
    .send({})
    .expect(403);
  const staff = await makeUser(String(a.primary._id), 'staff');
  await request(app)
    .get(api + '/gyms/me')
    .set(staff.headers)
    .set(header)
    .expect(403);
  await request(app)
    .patch(branches + '/' + id + '/team')
    .set(a.headers)
    .send({ userId: staff.id, assignment: 'manager' })
    .expect(200);
  await request(app)
    .get(api + '/gyms/me')
    .set(staff.headers)
    .set(header)
    .expect(200);
  await request(app)
    .patch(branches + '/' + id + '/hours')
    .set(staff.headers)
    .send({ workingHours: { open: '06:00', close: '21:00' } })
    .expect(200);
  await request(app)
    .patch(branches + '/' + a.primary._id + '/hours')
    .set(staff.headers)
    .send({ workingHours: { open: '08:00', close: '21:00' } })
    .expect(403);
  await request(app).post(branches).set(staff.headers).send({ name: 'No' }).expect(403);
  await request(app)
    .get(branches + '/performance?branch=' + id)
    .set(staff.headers)
    .expect(200);
  await request(app)
    .patch(branches + '/' + id + '/team')
    .set(a.headers)
    .send({ userId: staff.id, assignment: 'remove' })
    .expect(200);
  await request(app)
    .get(api + '/gyms/me')
    .set(staff.headers)
    .set(header)
    .expect(403);
  await request(app)
    .patch(branches + '/' + id + '/status')
    .set(a.headers)
    .send({ active: false })
    .expect(200);
  await request(app)
    .get(api + '/users')
    .set(a.headers)
    .set(header)
    .expect(403);
});
test('branch-specific membership, consolidated revenue, QR eligibility and transfer history', async () => {
  const a = await fixture(),
    foreign = await fixture();
  process.env.BRANCH_LIMIT_TRIAL = '2';
  const branches = api + '/branches';
  const id = (await request(app).post(branches).set(a.headers).send({ name: 'East' }).expect(201)).body.data
    .id;
  const headers = { ...a.headers, 'X-Branch-Id': id };
  const post = async (path: string, body: object) =>
    (
      await request(app)
        .post(api + path)
        .set(headers)
        .send(body)
        .expect(201)
    ).body.data;
  const member = await post('/users', {
    role: 'member',
    email: 'location@example.com',
    name: 'Member East',
    password: 'Member@123',
  });
  expect(String(member.gym)).toBe(id);
  await User.updateOne({ _id: member._id }, { status: 'active', emailVerified: true });
  const token = { Authorization: 'Bearer ' + signAccessToken({ sub: member._id, gym: id, role: 'member' }) };
  const plan = await post('/memberships/plans', { name: 'Local', durationDays: 30, pricePaise: 12345 });
  await request(app)
    .patch(branches + '/' + id + '/plans')
    .set(a.headers)
    .send({ planId: plan._id, enabled: true })
    .expect(200);
  expect(
    (
      await request(app)
        .get(api + '/memberships/plans')
        .set(a.headers)
        .expect(200)
    ).body.data,
  ).toHaveLength(1);
  expect(
    (
      await request(app)
        .get(api + '/memberships/plans')
        .set(foreign.headers)
        .expect(200)
    ).body.data,
  ).toHaveLength(0);
  await request(app)
    .patch(api + '/memberships/plans/' + plan._id)
    .set(a.headers)
    .send({ name: 'Wrong location' })
    .expect(403);
  const sub = await post('/memberships/subscriptions', {
    memberId: member._id,
    planId: plan._id,
    markPaid: true,
  });
  const report = (
    await request(app)
      .get(branches + '/performance')
      .set(a.headers)
      .expect(200)
  ).body.data;
  expect(report.totals).toMatchObject({ members: 1, active: 1, revenuePaise: 12345 });
  expect(
    (
      await request(app)
        .get(api + '/payments/invoices')
        .set(a.headers)
        .expect(200)
    ).body.data,
  ).toHaveLength(0);
  const destination = String(a.primary._id);
  const payload = { memberId: member._id, destination };
  await request(app)
    .post(branches + '/' + id + '/transfer')
    .set(a.headers)
    .send(payload)
    .expect(409);
  await request(app)
    .patch(branches + '/' + id + '/status')
    .set(a.headers)
    .send({ active: false })
    .expect(409);
  const scan = (g: string, path = 'check-in') =>
    request(app)
      .post(api + '/attendance/' + path)
      .set(token)
      .send({ source: 'qr', qr: { t: 'fitzenix.checkin', g, v: 1 } });
  expect((await scan(destination)).status).toBeGreaterThanOrEqual(400);
  await scan(String(foreign.primary._id)).expect(403);
  await request(app)
    .patch(branches + '/' + id + '/access')
    .set(a.headers)
    .send({ ...payload, enabled: true })
    .expect(200);
  expect((await scan(destination).expect(201)).body.data.gym).toBe(destination);
  await scan(id).expect(409);
  await scan(destination, 'check-out').expect(200);
  await Subscription.updateOne(
    { _id: sub._id },
    { status: 'expired', endDate: new Date(Date.now() - 60000) },
  );
  await request(app)
    .post(branches + '/' + id + '/transfer')
    .set(a.headers)
    .send(payload)
    .expect(200);
  expect(await GymTransfer.countDocuments({ member: member._id, fromGym: id, toGym: destination })).toBe(1);
  expect(await Invoice.countDocuments({ member: member._id, gym: id })).toBe(1);
  expect(await User.countDocuments({ _id: member._id, gym: destination })).toBe(1);
});

test('tenant-scoped reporting, employee assignment and lead transfer audit at volume', async () => {
  const owner = await fixture();
  const foreign = await fixture();
  process.env.BRANCH_LIMIT_TRIAL = '2';
  const base = api + '/branches';
  const primary = String(owner.primary._id);
  const child = (
    await request(app)
      .post(base)
      .set(owner.headers)
      .send({ name: 'City branch', settings: { timezone: 'Asia/Kolkata' } })
      .expect(201)
  ).body.data.id;
  const trainer = await makeUser(primary, 'trainer');
  const foreignStaff = await makeUser(String(foreign.primary._id), 'staff');
  await request(app)
    .patch(base + '/' + child + '/team')
    .set(owner.headers)
    .send({ userId: foreignStaff.id, assignment: 'employee' })
    .expect(404);
  await request(app)
    .patch(base + '/' + child + '/team')
    .set(owner.headers)
    .send({ userId: trainer.id, assignment: 'employee' })
    .expect(200);
  const selected = { 'X-Branch-Id': child };
  await request(app)
    .get(api + '/gyms/me')
    .set(trainer.headers)
    .set(selected)
    .expect(200);
  await request(app)
    .post(api + '/memberships/plans')
    .set(trainer.headers)
    .set(selected)
    .send({ name: 'No', durationDays: 2, pricePaise: 10 })
    .expect(403);
  const lead = await request(app)
    .post(api + '/enquiries')
    .set(owner.headers)
    .send({ name: 'Test Lead', email: 'lead@example.com', phone: '9876543210' })
    .expect(201);
  await request(app)
    .patch(base + '/' + primary + '/leads')
    .set(owner.headers)
    .send({ leadId: lead.body.data._id, destination: child, assignedTo: null })
    .expect(200);
  expect(
    (
      await request(app)
        .get(api + '/enquiries')
        .set(owner.headers)
        .set(selected)
        .expect(200)
    ).body.data,
  ).toHaveLength(1);
  const users = Array.from({ length: 300 }, (_, i) => ({
    gym: i % 2 ? child : primary,
    role: 'member',
    name: 'Demo ' + i,
    email: 'volume' + i + '@example.com',
    passwordHash: 'unused',
    status: 'active',
  }));
  await User.insertMany(users);
  const start = Date.now();
  const report = await request(app)
    .get(base + '/performance')
    .set(owner.headers)
    .expect(200);
  expect(report.body.data.totals.members).toBe(300);
  expect(report.body.data.totals.leads).toBe(1);
  expect(Date.now() - start).toBeLessThan(15000);
  expect(
    (
      await request(app)
        .get(base + '/directory?q=demo')
        .set(owner.headers)
    ).body.data,
  ).toHaveLength(30);
  expect(
    (
      await request(app)
        .get(base + '/directory?q=demo')
        .set(foreign.headers)
    ).body.data,
  ).toHaveLength(0);
});

test('branch reminder preferences, tenant-specific content, dispatch uniqueness and deactivation guard', async () => {
  const owner = await fixture();
  process.env.BRANCH_LIMIT_TRIAL = '2';
  const base = api + '/branches';
  const id = (
    await request(app)
      .post(base)
      .set(owner.headers)
      .send({
        name: 'Reminder location',
        phone: '9876543210',
        settings: {
          timezone: 'Asia/Kolkata',
          reminders: { enabled: true, time: '00:00', email: true, days: [1], followUp: true },
        },
      })
      .expect(201)
  ).body.data.id;
  const member = await makeUser(id, 'member');
  const branch = await Gym.findById(id).orFail();
  const now = new Date();
  const sub = await Subscription.create({
    gym: id,
    member: member.id,
    plan: new Types.ObjectId(),
    planSnapshot: { name: 'Solo' },
    status: 'active',
    startDate: now,
    endDate: new Date(+now + 86400000),
  });
  await Promise.all([1, 2].map(() => enqueue(sub, branch.settings, now)));
  expect(await Delivery.countDocuments({ gym: id })).toBe(2);
  const send = jest.fn().mockResolvedValue('accepted');
  await drain(now, send);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][0].mail.text).toContain('Reminder location');
  expect(send.mock.calls[0][0].mail.text).toContain('9876543210');
  await request(app)
    .post(api + '/memberships/renewals/' + sub._id + '/send')
    .set(owner.headers)
    .expect(404);
  await request(app)
    .post(api + '/memberships/renewals/' + sub._id + '/send')
    .set(owner.headers)
    .set('X-Branch-Id', id)
    .expect(400);
});

test('one login manages its main gym and two additional gyms with the default limits', async () => {
  delete process.env.BRANCH_LIMIT_TRIAL;
  const owner = await fixture();
  const primary = String(owner.primary._id);
  const admin = await makeUser(primary, 'super_admin');
  const mobile = await request(app).post(api + '/branches').set(owner.headers)
    .send({ name: 'City Gym', address: { city: 'Hyderabad' } }).expect(201);
  await request(app).post(api + '/gyms').set(admin.headers)
    .send({ name: 'North Gym', ownerId: owner.id }).expect(201);
  const result = await request(app).get(api + '/branches').set(owner.headers).expect(200);
  expect(result.body.data).toMatchObject({ home: primary, limit: 3 });
  expect(result.body.data.branches.map((b: {name: string}) => b.name))
    .toEqual(['First branch', 'City Gym', 'North Gym']);
  for (const branch of result.body.data.branches) {
    const response = await request(app).get(api + '/gyms/me').set(owner.headers)
      .set('X-Branch-Id', branch.id).expect(200);
    expect(response.body.data.name).toBe(branch.name);
  }
  expect(mobile.body.data.id).not.toBe(primary);
  expect(String((await User.findById(owner.id).orFail()).gym)).toBe(primary);
  await request(app).post(api + '/branches').set(owner.headers).send({ name: 'Extra Gym' }).expect(403);
});
