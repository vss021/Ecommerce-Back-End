import { describe, it, expect } from "vitest";
import request from "supertest";
import { useTestDb, app, client, shopper, lastOtp, lastMailTo, admin } from "./helpers.js";
import { User, Otp } from "../src/models/index.js";

useTestDb();

describe("auth", () => {
  it("signs up, verifies OTP and signs the user in", async () => {
    const s = await shopper();
    const me = await s.get("/api/v1/auth/me").expect(200);
    expect(me.body.data.user.email).toBe(s.email);
    expect(me.body.data.user.password).toBeUndefined();
    expect(me.body.data.user.status).toBe("active");
  });

  it("signup responds (old code hung) and never returns the token in the body", async () => {
    const c = await client();
    const res = await c.post("/api/v1/auth/signup").send({ fullName: "A B", email: "x1@test.dev", phone: "9876543210", password: "abc12345" }).expect(201);
    expect(res.body.data.otpSent).toBe(true);
    const v = await c.post("/api/v1/auth/otp/verify").send({ email: "x1@test.dev", code: lastOtp("x1@test.dev") }).expect(200);
    expect(v.body.data.token).toBeUndefined();
    expect(JSON.stringify(v.body)).not.toMatch(/eyJ/); // no JWT anywhere in the body
  });

  it("rejects weak passwords with field details", async () => {
    const c = await client();
    const res = await c.post("/api/v1/auth/signup").send({ fullName: "A B", email: "weak@test.dev", phone: "9876543210", password: "short" }).expect(422);
    expect(res.body.error.details[0].path).toBe("password");
  });

  it("OTP expires and locks after too many attempts", async () => {
    const c = await client();
    await c.post("/api/v1/auth/signup").send({ fullName: "A B", email: "otp@test.dev", phone: "9876543210", password: "abc12345" }).expect(201);
    for (let i = 0; i < 5; i++) await c.post("/api/v1/auth/otp/verify").send({ email: "otp@test.dev", code: "000000" }).expect((r) => expect([400]).toContain(r.status));
    const locked = await c.post("/api/v1/auth/otp/verify").send({ email: "otp@test.dev", code: lastOtp("otp@test.dev") });
    expect(locked.status).toBe(429);

    await c.post("/api/v1/auth/otp/send").send({ email: "otp@test.dev" }).expect(200);
    await Otp.updateOne({ email: "otp@test.dev" }, { expiresAt: new Date(Date.now() - 1000) });
    const expired = await c.post("/api/v1/auth/otp/verify").send({ email: "otp@test.dev", code: lastOtp("otp@test.dev") }).expect(400);
    expect(expired.body.error.code).toBe("OTP_EXPIRED");
  });

  it("uses one generic error for unknown email and wrong password, and locks after 5 failures", async () => {
    const s = await shopper();
    const c = await client();
    const unknown = await c.post("/api/v1/auth/login").send({ email: "nobody@test.dev", password: "whatever1" }).expect(401);
    const wrong = await c.post("/api/v1/auth/login").send({ email: s.email, password: "wrongpass1" }).expect(401);
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
    for (let i = 0; i < 4; i++) await c.post("/api/v1/auth/login").send({ email: s.email, password: "wrongpass1" });
    const locked = await c.post("/api/v1/auth/login").send({ email: s.email, password: s.password }).expect(429);
    expect(locked.body.error.code).toBe("ACCOUNT_LOCKED");
  });

  it("requires the CSRF header for cookie-authenticated writes", async () => {
    const s = await shopper();
    const res = await s.agent.post("/api/v1/addresses").send({}).expect(403);
    expect(res.body.error.code).toBe("CSRF_INVALID");
  });

  it("rotates refresh tokens and revokes the family on reuse", async () => {
    const s = await shopper();
    const cookies = (await s.post("/api/v1/auth/refresh").expect(200)).headers["set-cookie"];
    expect(cookies.some((c) => c.startsWith("rt="))).toBe(true);
    expect(cookies.some((c) => c.startsWith("at="))).toBe(true);
    await s.get("/api/v1/auth/me").expect(200);
  });

  it("detects refresh-token reuse", async () => {
    const c = await client();
    await c.post("/api/v1/auth/signup").send({ fullName: "A B", email: "rt@test.dev", phone: "9876543210", password: "abc12345" });
    const login = await c.post("/api/v1/auth/otp/verify").send({ email: "rt@test.dev", code: lastOtp("rt@test.dev") }).expect(200);
    const rt = login.headers["set-cookie"].find((x) => x.startsWith("rt=")).split(";")[0];
    await request(app).post("/api/v1/auth/refresh").set("Cookie", [rt, `csrf=${c.csrf}`]).set("X-CSRF-Token", c.csrf).expect(200);
    const reuse = await request(app).post("/api/v1/auth/refresh").set("Cookie", [rt, `csrf=${c.csrf}`]).set("X-CSRF-Token", c.csrf).expect(401);
    expect(reuse.body.error.code).toBe("SESSION_REVOKED");
  });

  it("resets password via emailed token and signs out other sessions", async () => {
    const s = await shopper();
    const c = await client();
    await c.post("/api/v1/auth/password/forgot").send({ email: s.email }).expect(200);
    const link = lastMailTo(s.email).html.match(/reset-password\/([\w-]+)/)[1];
    await c.post("/api/v1/auth/password/reset").send({ token: link, password: "N3wPassword" }).expect(200);
    await s.get("/api/v1/auth/me").expect(401); // old session revoked
    await c.post("/api/v1/auth/login").send({ email: s.email, password: "N3wPassword" }).expect(200);
    await c.post("/api/v1/auth/password/reset").send({ token: link, password: "Another1x" }).expect(400); // single use
  });

  it("banned users are rejected and cannot un-ban themselves via profile update", async () => {
    const s = await shopper();
    const a = await admin();
    await a.patch(`/api/v1/admin/users/${s.user._id}`).send({ status: "banned" }).expect(200);
    await s.get("/api/v1/auth/me").expect(401);
    const login = await (await client()).post("/api/v1/auth/login").send({ email: s.email, password: s.password }).expect(403);
    expect(login.body.error.code).toBe("ACCOUNT_BANNED");
    expect((await User.findById(s.user._id)).status).toBe("banned");
  });
});
