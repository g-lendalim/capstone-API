// Integration tests for /v1 against a real Postgres. Runs only when
// TEST_DATABASE_URL is set (see `npm run test:db`); migrations are applied first.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execSync } = require("node:child_process");
const { createApp } = require("../app");

const DB = process.env.TEST_DATABASE_URL;
const skip = !DB && "set TEST_DATABASE_URL to run database tests";

let pool;
const servers = [];
let base; // teen sign-up on, real clock
let fixedBase; // teen sign-up off, clock fixed at Sunday 2026-12-20 10:00 in Kuala Lumpur
const FIXED_NOW = Date.parse("2026-12-20T02:00:00Z");
const run = `${Date.now()}`;
const ALICE = `alice_${run}`;
const BOB = `bob_${run}`;
const TEEN = `teen_${run}`;
const CHILD = `child_${run}`;
const CAROL = `carol_${run}`;
const deleted = [];

before(async () => {
  if (skip) return;
  execSync("npx node-pg-migrate -m migrations up", {
    env: { ...process.env, DATABASE_URL: DB },
    stdio: "ignore",
  });
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: DB });
  const options = {
    pool,
    // Tokens are "<uid>"; auth_time is always "just now".
    verifyIdToken: async (token) => ({ uid: token, email: `${token}@example.com`, auth_time: Date.now() / 1000 }),
    deleteUserFiles: async () => {},
    deleteAuthUser: async (uid) => deleted.push(uid),
    storageBucket: "test",
    rateLimits: { perUser: 10_000, perIp: 10_000, sensitivePerUser: 100 },
  };
  const listen = async (app) => {
    const server = app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once("listening", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  base = await listen(createApp({ ...options, teenSignupEnabled: true }));
  fixedBase = await listen(createApp({ ...options, now: () => FIXED_NOW }));
});

after(async () => {
  if (skip) return;
  servers.forEach((server) => server.close());
  await pool.query("DELETE FROM users WHERE id = ANY($1)", [[ALICE, BOB, TEEN, CHILD, CAROL]]);
  await pool.end();
});

const call = async (method, path, { as = ALICE, body, fixed = false } = {}) => {
  const res = await fetch((fixed ? fixedBase : base) + path, {
    method,
    headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

test("profile: create once, read, patch", { skip }, async () => {
  assert.equal((await call("GET", "/v1/me")).status, 404);
  const created = await call("POST", "/v1/me", { body: { name: "Alice", birth_year: 1990, birth_month: "6" } });
  assert.equal(created.status, 201);
  assert.equal(created.body.email, `${ALICE}@example.com`);
  assert.equal(created.body.birth_year, 1990);
  assert.equal(created.body.account_status, "active");
  assert.equal(created.body.timezone, "Asia/Kuala_Lumpur");

  const again = await call("POST", "/v1/me", { body: { name: "Overwritten?", birth_year: 2020, birth_month: 1 } });
  assert.equal(again.status, 200);
  assert.equal(again.body.name, "Alice", "second POST must not overwrite");
  assert.deepEqual(deleted, [], "existing profile is never age-gated again");

  const patched = await call("PATCH", "/v1/me", { body: { location: "KL" } });
  assert.equal(patched.body.location, "KL");
  assert.equal(patched.body.name, "Alice");
  assert.equal((await call("PATCH", "/v1/me", { body: {} })).body.code, "validation_failed");
  assert.equal((await call("PATCH", "/v1/me", { body: { birth_year: 2015 } })).body.code, "validation_failed", "birth date cannot be edited");
  assert.equal((await call("PATCH", "/v1/me", { body: { timezone: "Nowhere/City" } })).status, 400);

  await call("POST", "/v1/me", { as: BOB, body: { name: "Bob", birth_year: 1985, birth_month: 2 } });
});

test("logs: paginated newest first, no gaps or repeats", { skip }, async () => {
  const ids = [];
  for (let i = 0; i < 25; i++) {
    const res = await call("POST", "/v1/me/logs", { body: { mood: i % 11, journal: `entry ${i}` } });
    assert.equal(res.status, 201);
    ids.push(res.body.id);
  }
  await call("POST", "/v1/me/logs", { as: BOB, body: { mood: 1 } });

  const first = await call("GET", "/v1/me/logs");
  assert.equal(first.body.items.length, 20);
  assert.ok(first.body.next_cursor);
  const second = await call("GET", `/v1/me/logs?cursor=${first.body.next_cursor}`);
  assert.equal(second.body.items.length, 5);
  assert.equal(second.body.next_cursor, null);

  const seen = [...first.body.items, ...second.body.items].map((log) => log.id);
  assert.deepEqual(seen, [...ids].reverse(), "every log exactly once, newest first");
  assert.ok(!("cursor_ts" in first.body.items[0]), "internal column not exposed");

  assert.equal((await call("GET", "/v1/me/logs?limit=5")).body.items.length, 5);
  assert.equal((await call("GET", "/v1/me/logs?limit=101")).status, 400);
  assert.equal((await call("GET", "/v1/me/logs?cursor=garbage")).body.code, "validation_failed");
});

test("logs: single-record routes are scoped to the owner", { skip }, async () => {
  const { body: log } = await call("POST", "/v1/me/logs", { body: { mood: 5, anxiety_level: "3" } });
  assert.equal(log.anxiety_level, 3);

  assert.equal((await call("GET", `/v1/me/logs/${log.id}`)).status, 200);
  assert.equal((await call("GET", `/v1/me/logs/${log.id}`, { as: BOB })).status, 404);
  assert.equal((await call("PATCH", `/v1/me/logs/${log.id}`, { as: BOB, body: { mood: 0 } })).status, 404);
  assert.equal((await call("DELETE", `/v1/me/logs/${log.id}`, { as: BOB })).status, 404);
  assert.equal((await call("GET", "/v1/me/logs/abc")).status, 404);

  const patched = await call("PATCH", `/v1/me/logs/${log.id}`, { body: { mood: 8, user_id: BOB } });
  assert.equal(patched.body.mood, 8);
  assert.equal(patched.body.user_id, ALICE, "user_id cannot be changed");
  assert.equal(patched.body.anxiety_level, 3, "untouched fields kept");
  assert.equal((await call("PATCH", `/v1/me/logs/${log.id}`, { body: { mood: 11 } })).status, 400);

  assert.equal((await call("DELETE", `/v1/me/logs/${log.id}`)).status, 204);
  assert.equal((await call("GET", `/v1/me/logs/${log.id}`)).status, 404);
});

test("alarms and contacts: create, list, patch, delete", { skip }, async () => {
  const { status, body: alarm } = await call("POST", "/v1/me/alarms", {
    body: { type: "Medication", time: "08:00", label: "Pills", checklist: ["Water"] },
  });
  assert.equal(status, 201);
  assert.equal(alarm.isEnabled, true);

  const off = await call("PATCH", `/v1/me/alarms/${alarm.id}`, { body: { isEnabled: false } });
  assert.equal(off.body.isEnabled, false);
  assert.equal(off.body.label, "Pills");
  assert.equal((await call("PATCH", `/v1/me/alarms/${alarm.id}`, { as: BOB, body: { isEnabled: true } })).status, 404);
  assert.deepEqual((await call("GET", "/v1/me/alarms", { as: BOB })).body.items, []);

  const contact = await call("POST", "/v1/me/contacts", { body: { name: "Mum", phone: "012-345 6789" } });
  assert.equal(contact.status, 201);
  assert.equal((await call("PATCH", `/v1/me/contacts/${contact.body.id}`, { body: { phone: "011-111 1111" } })).body.name, "Mum");
  assert.equal((await call("GET", "/v1/me/contacts")).body.items.length, 1);
  assert.equal((await call("DELETE", `/v1/me/contacts/${contact.body.id}`)).status, 204);
});

test("safety and wellness plans: one per user, upserted", { skip }, async () => {
  assert.equal((await call("GET", "/v1/me/safety-plan")).status, 404);
  const created = await call("PUT", "/v1/me/safety-plan", { body: { warning_signs: ["Not sleeping"] } });
  assert.equal(created.status, 200);
  const updated = await call("PUT", "/v1/me/safety-plan", { body: { reasons_for_living: ["My cat"] } });
  assert.equal(updated.body.id, created.body.id, "same row updated");
  assert.deepEqual(updated.body.warning_signs, ["Not sleeping"]);
  assert.deepEqual(updated.body.reasons_for_living, ["My cat"]);
  assert.equal((await call("DELETE", "/v1/me/safety-plan")).status, 204);
  assert.equal((await call("GET", "/v1/me/safety-plan")).status, 404);

  const wellness = await call("PUT", "/v1/me/wellness-plan", { body: { items: ["Walk", "Journal"] } });
  assert.deepEqual(wellness.body.items, ["Walk", "Journal"]);
  assert.equal((await call("GET", "/v1/me/wellness-plan", { as: BOB })).status, 404);
});

test("export and delete through /v1", { skip }, async () => {
  const exported = await call("GET", "/v1/me/export", { as: BOB });
  assert.equal(exported.body.profile.id, BOB);
  assert.equal(exported.body.logs.length, 1);

  assert.equal((await call("DELETE", "/v1/me", { as: BOB })).status, 204);
  assert.deepEqual(deleted, [BOB]);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM logs WHERE user_id = $1", [BOB]);
  assert.equal(rows[0].n, 0, "logs removed by cascade");
  assert.equal((await call("GET", "/v1/me", { as: BOB })).status, 404);
});

test("unknown routes use the standard error shape", { skip }, async () => {
  assert.deepEqual((await call("GET", "/v1/nope")).body, { error: "Not found", code: "not_found" });
});

test("sign-up age gate", { skip }, async () => {
  // Clock fixed at Dec 2026: born Nov 2013 = 13, Dec 2013 = 12 (birth month counts as not yet).
  const child = await call("POST", "/v1/me", { as: CHILD, fixed: true, body: { birth_year: 2013, birth_month: 12 } });
  assert.equal(child.status, 403);
  assert.equal(child.body.code, "under_minimum_age");
  assert.equal(deleted.at(-1), CHILD, "login deleted, nothing kept");
  assert.equal((await call("GET", "/v1/me", { as: CHILD })).status, 404);

  // Teen sign-up switched off (fixed-clock app): refused and login deleted.
  const teenOff = await call("POST", "/v1/me", { as: TEEN, fixed: true, body: { birth_year: 2010, birth_month: 1 } });
  assert.equal(teenOff.body.code, "teen_signup_unavailable");
  assert.equal(deleted.at(-1), TEEN);

  // Teen sign-up switched on: account created, waiting for a guardian.
  const teen = await call("POST", "/v1/me", { as: TEEN, body: { name: "Tee", birth_year: 2010, birth_month: 1 } });
  assert.equal(teen.status, 201);
  assert.equal(teen.body.account_status, "pending_guardian_consent");
});

test("pending accounts can manage their profile but store nothing else", { skip }, async () => {
  for (const [method, path, body] of [
    ["POST", "/v1/me/logs", { mood: 5 }],
    ["GET", "/v1/me/logs"],
    ["PUT", "/v1/me/safety-plan", { warning_signs: ["x"] }],
    ["POST", "/v1/me/contacts", { name: "Mum", phone: "0123456789" }],
    ["GET", "/v1/me/checkins"],
    ["POST", "/logs", { mood: 5 }], // legacy routes too
    ["GET", `/logs/user/${TEEN}`],
  ]) {
    const res = await call(method, path, { as: TEEN, body });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.body.code, "guardian_consent_required", `${method} ${path}`);
  }
  assert.equal((await call("GET", "/v1/me", { as: TEEN })).status, 200);
  assert.equal((await call("PATCH", "/v1/me", { as: TEEN, body: { name: "T" } })).status, 200);
  assert.equal((await call("GET", "/v1/me/export", { as: TEEN })).status, 200);
  assert.equal((await call("DELETE", "/v1/me", { as: TEEN })).status, 204);
});

test("check-ins and the web timeline use the user's local day", { skip }, async () => {
  await call("POST", "/v1/me", { as: CAROL, body: { birth_year: 1995, birth_month: 3 } });
  // 00:30 on Fri 18, Sat 19 and Sun 20 Dec in Kuala Lumpur (16:30 UTC the day before).
  for (const utc of ["2026-12-17T16:30:00Z", "2026-12-18T16:30:00Z", "2026-12-19T16:30:00Z"]) {
    await pool.query("INSERT INTO logs (user_id, mood, created_at) VALUES ($1, 5, $2)", [CAROL, utc]);
  }

  const kl = await call("GET", "/v1/me/checkins?from=2026-12-17&to=2026-12-20", { as: CAROL });
  assert.deepEqual(kl.body.days, ["2026-12-18", "2026-12-19", "2026-12-20"]);
  assert.equal(kl.body.count, 3);

  const month = await call("GET", "/v1/me/checkins", { as: CAROL, fixed: true });
  assert.equal(month.body.from, "2026-12-01");
  assert.equal(month.body.to, "2026-12-31");
  assert.equal(month.body.count, 3);
  assert.equal((await call("GET", "/v1/me/checkins?from=2026-01-01&to=2026-12-31", { as: CAROL })).status, 400);

  // Web timeline on Sunday 20 Dec (KL): week starts that Sunday; streak is 3, not 4.
  const timeline = await call("GET", `/timeline/${CAROL}`, { as: CAROL, fixed: true });
  assert.equal(timeline.body.currentStreak, 3);
  assert.equal(timeline.body.weeklyData[0].date, "2026-12-20");
  assert.equal(timeline.body.weeklyData[0].dayName, "Sun");
  assert.deepEqual(timeline.body.weeklyData.map((d) => d.hasLog), [true, false, false, false, false, false, false]);

  // Same logs seen from UTC fall one day earlier.
  await call("PATCH", "/v1/me", { as: CAROL, body: { timezone: "UTC" } });
  const utc = await call("GET", "/v1/me/checkins?from=2026-12-17&to=2026-12-20", { as: CAROL });
  assert.deepEqual(utc.body.days, ["2026-12-17", "2026-12-18", "2026-12-19"]);
});

test("image keys are stored and replaced on logs and the profile", { skip }, async () => {
  const key = (n) => `users/${ALICE}/logs/0000000${n}-0000-4000-8000-000000000000.jpg`;
  const { body: log } = await call("POST", "/v1/me/logs", { body: { mood: 4, image_key: key(1) } });
  assert.equal(log.image_key, key(1));
  const replaced = await call("PATCH", `/v1/me/logs/${log.id}`, { body: { image_key: key(2) } });
  assert.equal(replaced.body.image_key, key(2));
  assert.equal((await call("DELETE", `/v1/me/logs/${log.id}`)).status, 204);

  const pic = `users/${ALICE}/profile/00000001-0000-4000-8000-000000000000.png`;
  assert.equal((await call("PATCH", "/v1/me", { body: { profile_pic_key: pic } })).body.profile_pic_key, pic);
  assert.equal((await call("PATCH", "/v1/me", { body: { profile_pic_key: null } })).body.profile_pic_key, null);
});
