const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../app");

const BUCKET = "demo.firebasestorage.app";
const NOW = Date.parse("2026-12-18T10:00:00Z");
const url = (path, bucket = BUCKET) =>
  `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media&token=t`;

// Tokens look like "token-<uid>-<seconds since sign-in>".
const verifyIdToken = async (token) => {
  const match = /^token-(\w+)-(\d+)$/.exec(token);
  if (!match) throw new Error("invalid token");
  return { uid: match[1], auth_time: NOW / 1000 - Number(match[2]) };
};

let steps;
let queries;
let tables;
let failAt;

const pool = {
  async query(text, params = []) {
    queries.push({ text, params });
    const uid = params[0];
    const table = /FROM (\w+)/.exec(text)?.[1];
    if (/^DELETE FROM users/.test(text)) {
      if (failAt === "db") throw new Error("db down");
      steps.push("db");
      return { rowCount: 1, rows: [] };
    }
    if (/user_id <> \$1/.test(text)) {
      return { rows: tables.logs.filter((r) => r.user_id !== uid && r.image_url) };
    }
    if (table === "users") return { rows: tables.users.filter((r) => r.id === uid) };
    return { rows: (tables[table] || []).filter((r) => r.user_id === uid) };
  },
};

const app = createApp({
  pool,
  verifyIdToken,
  storageBucket: BUCKET,
  rateLimits: { sensitivePerUser: 1000 },
  now: () => NOW,
  deleteUserFiles: async (uid, paths) => {
    if (failAt === "files") throw new Error("storage down");
    steps.push(["files", uid, [...paths].sort()]);
  },
  deleteAuthUser: async (uid) => {
    if (failAt === "auth") throw new Error("auth down");
    steps.push(["auth", uid]);
  },
});

beforeEach(() => {
  steps = [];
  queries = [];
  failAt = null;
  tables = {
    users: [{ id: "alice", email: "a@example.com", name: "Alice" }],
    logs: [
      { id: 1, user_id: "alice", mood: 4, image_url: url("logs/mine.jpg") },
      { id: 2, user_id: "alice", mood: 6, image_url: url("logs/shared.jpg") },
      { id: 3, user_id: "alice", mood: 5, image_url: url("users/bob/avatar.jpg") },
      { id: 4, user_id: "alice", mood: 5, image_url: url("logs/elsewhere.jpg", "other-bucket") },
      { id: 5, user_id: "alice", mood: 5, image_url: "" },
      { id: 6, user_id: "bob", mood: 2, image_url: url("logs/shared.jpg") },
    ],
    alarms: [{ id: 1, user_id: "alice" }, { id: 2, user_id: "bob" }],
    emergency_contacts: [{ id: 1, user_id: "alice", name: "Mum", phone: "1" }],
    safety_plans: [{ id: 1, user_id: "alice" }],
    wellness_plans: [],
  };
});

const call = async (method, path, token) => {
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    return await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } finally {
    server.close();
  }
};

test("export requires a token", async () => {
  assert.equal((await call("GET", "/api/users/me/export")).status, 401);
});

test("export returns only the caller's data as a download", async () => {
  const res = await call("GET", "/api/users/me/export", "token-alice-3600");
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("content-disposition"),
    'attachment; filename="safe-space-export-2026-12-18.json"',
  );
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.equal(body.exported_at, "2026-12-18T10:00:00.000Z");
  assert.equal(body.profile.id, "alice");
  assert.equal(body.logs.length, 5);
  assert.deepEqual(body.alarms, [{ id: 1, user_id: "alice" }]);
  assert.equal(body.emergency_contacts.length, 1);
  assert.equal(body.safety_plans.length, 1);
  assert.deepEqual(body.wellness_plans, []);
  assert.ok(queries.every((q) => q.params.length === 1 && q.params[0] === "alice"));
});

test("export of an unknown user is 404", async () => {
  assert.equal((await call("GET", "/api/users/me/export", "token-nobody-0")).status, 404);
});

test("deletion requires a recent sign-in", async () => {
  const res = await call("DELETE", "/api/users/me", "token-alice-301");
  assert.equal(res.status, 401);
  assert.equal((await res.json()).code, "reauth_required");
  assert.deepEqual(steps, []);
});

test("deletion removes files, then rows, then the auth account", async () => {
  const res = await call("DELETE", "/api/users/me", "token-alice-60");
  assert.equal(res.status, 204);
  assert.deepEqual(steps, [["files", "alice", ["logs/mine.jpg"]], "db", ["auth", "alice"]]);
});

test("deletion never touches files outside the caller's own logs/ images", async () => {
  await call("DELETE", "/api/users/me", "token-alice-60");
  const [, , paths] = steps[0];
  assert.ok(!paths.includes("logs/shared.jpg"), "image also used by another user");
  assert.ok(!paths.includes("users/bob/avatar.jpg"), "another user's folder");
  assert.ok(!paths.includes("logs/elsewhere.jpg"), "a different bucket");
});

test("a storage failure stops before any rows are deleted", async () => {
  failAt = "files";
  assert.equal((await call("DELETE", "/api/users/me", "token-alice-60")).status, 500);
  assert.deepEqual(steps, []);
});

test("an auth failure reports an error so the client can retry", async () => {
  failAt = "auth";
  assert.equal((await call("DELETE", "/api/users/me", "token-alice-60")).status, 500);
  assert.deepEqual(steps, [["files", "alice", ["logs/mine.jpg"]], "db"]);
});
