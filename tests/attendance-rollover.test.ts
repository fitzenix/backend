import { Types } from "mongoose";
import request from "supertest";
import { createApp } from "../src/app";
import { Attendance } from "../src/modules/attendance/attendance.model";
import { Gym } from "../src/modules/gyms/gym.model";
import { Subscription } from "../src/modules/memberships/subscription.model";
import { User } from "../src/modules/users/user.model";
import { signAccessToken } from "../src/utils/tokens";
import { clearTestDB, setupTestDB, teardownTestDB } from "./helpers/db";

const app = createApp();
const api = "/api/v1/attendance";

beforeAll(async () => {
  await setupTestDB();
  await Attendance.init();
});
afterAll(teardownTestDB);
afterEach(async () => {
  jest.useRealTimers();
  await clearTestDB();
});

async function fixture(twoSessions = false) {
  // Only the calendar clock is simulated. MongoDB and HTTP keep their real timers.
  jest.useFakeTimers({
    now: new Date("2026-04-05T18:31:00Z"), // 00:01 on 6 April in Kolkata
    doNotFake: [
      "hrtime",
      "performance",
      "nextTick",
      "queueMicrotask",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  const owner = new Types.ObjectId();
  const gym = await Gym.create({
    owner,
    name: "Gym",
    slug: String(owner),
    status: "trial",
    trialEndsAt: new Date(Date.now() + 86400000),
    settings: { timezone: "Asia/Kolkata" },
  });
  const member = new Types.ObjectId();
  for (const [id, role] of [
    [owner, "gym_owner"],
    [member, "member"],
  ] as const) {
    await User.create({
      _id: id,
      gym: gym._id,
      role,
      name: "Test user",
      email: id + "@example.com",
      passwordHash: "unused",
      status: "active",
      emailVerified: true,
      memberProfile: { allowTwoSessions: twoSessions },
    });
  }
  const sub = await Subscription.create({
    gym: gym._id,
    member,
    plan: new Types.ObjectId(),
    status: "active",
    startDate: new Date("2026-03-01"),
    endDate: new Date("2026-05-01"),
  });
  const auth = (role: "member" | "gym_owner") => ({
    Authorization:
      "Bearer " +
      signAccessToken({ sub: String(role === "member" ? member : owner), gym: String(gym._id), role }),
  });
  const scan = (action = "check-in") =>
    request(app)
      .post(api + "/" + action)
      .set(auth("member"))
      .send({ source: "qr", qr: { t: "fitzenix.checkin", v: 1, g: String(gym._id) } });
  const status = () =>
    request(app)
      .get(api + "/status")
      .set(auth("member"));
  const previous = await Attendance.create({
    gym: gym._id,
    member,
    subscription: sub._id,
    session: "PM",
    checkInAt: new Date("2026-04-05T18:29:00Z"), // 23:59 the previous gym day
  });
  return { member, gym, previous, sub, auth, scan, status };
}

test("an unclosed visit before gym midnight does not block the next QR check-in", async () => {
  const { scan, status, previous, member } = await fixture();
  expect((await status().expect(200)).body.data).toMatchObject({
    open: null,
    canCheckIn: true,
    canCheckOut: false,
    todayCount: 0,
    currentSession: "AM",
  });
  const current = (await scan().expect(201)).body.data;
  expect(current).toMatchObject({ status: "checked_in", session: "AM" });
  expect(await Attendance.findById(previous._id).lean()).toMatchObject({
    status: "checked_out",
    checkInAt: previous.checkInAt,
    checkOutAt: null,
    durationMinutes: null,
  });
  expect(await Attendance.countDocuments({ member, status: "checked_in" })).toBe(1);
  expect((await status().expect(200)).body.data).toMatchObject({
    open: { _id: current._id },
    canCheckIn: false,
    canCheckOut: true,
    todayCount: 1,
  });
  await scan().expect(409);
  jest.setSystemTime(new Date("2026-04-05T19:01:00Z"));
  expect((await scan("check-out").expect(200)).body.data).toMatchObject({
    _id: current._id,
    status: "checked_out",
    durationMinutes: 30,
  });
  await scan().expect(409);
});

test("bulk staff check-in handles missed checkouts and preserves completed visits", async () => {
  const { auth, member, gym } = await fixture();
  const completed = await Attendance.create({
    gym: gym._id,
    member,
    status: "checked_out",
    checkInAt: new Date("2026-04-02T06:00Z"),
    checkOutAt: new Date("2026-04-02T07:00Z"),
    durationMinutes: 60,
  });
  const bulk = () =>
    request(app)
      .post(api + "/bulk-check-in")
      .set(auth("gym_owner"))
      .send({ memberIds: [String(member)] });
  expect((await bulk().expect(200)).body.data).toMatchObject({ checkedIn: 1, failed: 0 });
  expect((await bulk().expect(200)).body.data).toMatchObject({ checkedIn: 0, failed: 1 });
  expect(await Attendance.findById(completed._id).lean()).toMatchObject({
    checkOutAt: completed.checkOutAt,
    durationMinutes: 60,
  });
});

test("two-session members must still check out before a same-day PM visit", async () => {
  const { scan, status } = await fixture(true);
  await scan().expect(201);
  jest.setSystemTime(new Date("2026-04-06T06:31Z")); // 12:01 at the gym
  expect((await status().expect(200)).body.data).toMatchObject({ canCheckOut: true, currentSession: "PM" });
  await scan().expect(409);
  await scan("check-out").expect(200);
  expect((await scan().expect(201)).body.data.session).toBe("PM");
  await scan("check-out").expect(200);
  await scan().expect(409);
});

test("an expired membership still blocks a new check-in without modifying prior attendance", async () => {
  const { sub, scan, previous } = await fixture();
  await Subscription.updateOne({ _id: sub._id }, { endDate: new Date("2026-04-05T18:30Z") });
  const res = await scan();
  expect(res.body.error.code).toBe("MEMBERSHIP_EXPIRED");
  expect((await Attendance.findById(previous._id))?.status).toBe("checked_in");
  expect(await Attendance.countDocuments()).toBe(1);
});

test("the cutoff follows the gym timezone even when the server is on a different day", async () => {
  const { gym, status, scan } = await fixture();
  await Gym.updateOne({ _id: gym._id }, { "settings.timezone": "America/New_York" });
  jest.setSystemTime(new Date("2026-04-06T03:59:59Z"));
  expect((await status().expect(200)).body.data).toMatchObject({ canCheckOut: true, currentSession: "PM" });
  await scan().expect(409);
  jest.setSystemTime(new Date("2026-04-06T04:00:00Z"));
  expect((await status().expect(200)).body.data).toMatchObject({ canCheckIn: true, currentSession: "AM" });
  await scan().expect(201);
});

test("simultaneous next-day scans create just one visit and leave other members untouched", async () => {
  const { scan, gym, member, previous } = await fixture();
  const other = await Attendance.create({
    gym: gym._id,
    member: new Types.ObjectId(),
    checkInAt: previous.checkInAt,
  });
  const responses = await Promise.all([scan(), scan()]);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(await Attendance.countDocuments({ member, status: "checked_in" })).toBe(1);
  expect((await Attendance.findById(other._id))?.status).toBe("checked_in");
});
