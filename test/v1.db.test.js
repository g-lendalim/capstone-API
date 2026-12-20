// Integration tests for /v1 against a real Postgres. Runs only when
// TEST_DATABASE_URL is set (see `npm run test:db`); migrations are applied first.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execSync } = require("node:child_process");
const { createApp } = require("../app");

const DB = process.env.TEST_DATABASE_URL;
const skip = !DB && "set TEST_DATABASE_URL to run database tests";

let pool;
let server;
let base;
const run = `${Date.now()}`;
const ALICE = `alice_${run}`;
const BOB = `bob_${run}`;
const deleted = [];

before(async () => {
  if (skip) return;
  execSync("npx node-pg-migrate -m migrations up", {
    env: { ...process.env, DATABASE_URL: DB },
    stdio: "ignore",
  });
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: DB });
  const app = createApp({
    pool,
    // Tokens are "<uid>"; auth_time is always "just now".
    verifyIdToken: async (token) => ({ uid: token, email: `${token}@example.com`, auth_time: Date.now() / 1000 }),
    deleteUserFiles: async () => {},
    deleteAuthUser: async (uid) => deleted.push(uid),
    storageBucket: "test",
    rateLimits: { perUser: 10_000, perIp: 10_000, sensitivePerUser: 100 },
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server.close();
  await pool.query("DELETE FROM users WHERE id = ANY($1)", [[ALICE, BOB]]);
  await pool.end();
});

const call = async (method, path, { as = ALICE, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

test("profile: create once, read, patch", { skip }, async () => {
  assert.equal((await call("GET", "/v1/me")).status, 404);
  const created = await call("POST", "/v1/me", { body: { name: "Alice", age: "30" } });
  assert.equal(created.status, 201);
  assert.equal(created.body.email, `${ALICE}@example.com`);
  assert.equal(created.body.age, 30);

  const again = await call("POST", "/v1/me", { body: { name: "Overwritten?" } });
  assert.equal(again.status, 200);
  assert.equal(again.body.name, "Alice", "second POST must not overwrite");

  const patched = await call("PATCH", "/v1/me", { body: { location: "KL" } });
  assert.equal(patched.body.location, "KL");
  assert.equal(patched.body.name, "Alice");
  assert.equal((await call("PATCH", "/v1/me", { body: {} })).body.code, "validation_failed");

  await call("POST", "/v1/me", { as: BOB, body: { name: "Bob" } });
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
