const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../app");
const { isOwnImageKey, newImageKey } = require("../r2");

const ALICE_KEY = "users/alice/logs/0b8f5c2e-6f1a-4c2b-9d3e-1a2b3c4d5e6f.jpg";
const BOB_KEY = "users/bob/logs/0b8f5c2e-6f1a-4c2b-9d3e-1a2b3c4d5e6f.jpg";

const fakeImages = () => {
  const discarded = [];
  return {
    discarded,
    endpointHost: "acct.r2.cloudflarestorage.com",
    uploadUrl: async (key, type, size) => `https://acct.r2.cloudflarestorage.com/b/${key}?put&type=${type}&size=${size}`,
    viewUrl: async (key) => `https://acct.r2.cloudflarestorage.com/b/${key}?signed`,
    deleteObject: async (key) => discarded.push(key),
  };
};

// Answers just enough SQL for these routes; records every query.
const fakePool = (queries) => ({
  async query(text, params = []) {
    queries.push({ text, params });
    if (/^\s*SELECT account_status/.test(text)) return { rows: [{ account_status: "active" }] };
    if (/RETURNING "image_key" AS key|RETURNING image_key/.test(text)) {
      return { rowCount: 1, rows: [{ key: ALICE_KEY, image_key: ALICE_KEY }] };
    }
    if (/SELECT "image_key" AS key/.test(text)) return { rows: [{ key: ALICE_KEY }] };
    if (/FROM logs/.test(text)) {
      return { rowCount: 1, rows: [{ id: 1, user_id: "alice", image_key: ALICE_KEY, image_url: null }] };
    }
    return { rowCount: 1, rows: [{ id: 1, user_id: "alice", image_key: params.find((p) => String(p).startsWith("users/")) ?? null }] };
  },
});

const start = async ({ images } = {}) => {
  const queries = [];
  const app = createApp({
    pool: fakePool(queries),
    verifyIdToken: async (token) => ({ uid: token }),
    images,
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { call, queries, close: () => server.close() };
};

test("image keys belong to one user and one kind of image", () => {
  assert.ok(isOwnImageKey("alice", ALICE_KEY, "logs"));
  assert.ok(!isOwnImageKey("alice", BOB_KEY, "logs"), "another user's folder");
  assert.ok(!isOwnImageKey("alice", ALICE_KEY, "profile"), "wrong kind");
  assert.ok(!isOwnImageKey("alice", "users/alice/logs/../../bob/x.jpg", "logs"));
  assert.match(newImageKey("alice", "profile", "image/webp"), /^users\/alice\/profile\/[0-9a-f-]{36}\.webp$/);
});

test("upload URLs", async (t) => {
  const { call, close } = await start({ images: fakeImages() });
  t.after(close);

  const res = await call("POST", "/v1/me/uploads", { purpose: "log", content_type: "image/jpeg", size: 1000 });
  assert.equal(res.status, 201);
  assert.match(res.body.key, /^users\/alice\/logs\/[0-9a-f-]{36}\.jpg$/);
  assert.equal(res.body.method, "PUT");
  assert.deepEqual(res.body.headers, { "Content-Type": "image/jpeg" });
  assert.equal(res.body.expires_in, 300);

  for (const body of [
    { purpose: "log", content_type: "image/gif", size: 1000 },
    { purpose: "log", content_type: "image/jpeg", size: 6 * 1024 * 1024 },
    { purpose: "avatar", content_type: "image/jpeg", size: 1000 },
  ]) {
    assert.equal((await call("POST", "/v1/me/uploads", body)).status, 400, JSON.stringify(body));
  }
});

test("uploads report unavailable when R2 is not configured", async (t) => {
  const { call, close } = await start();
  t.after(close);
  const res = await call("POST", "/v1/me/uploads", { purpose: "log", content_type: "image/jpeg", size: 1 });
  assert.equal(res.body.code, "uploads_unavailable");
});

test("cannot attach someone else's image", async (t) => {
  const { call, queries, close } = await start({ images: fakeImages() });
  t.after(close);
  const res = await call("POST", "/v1/me/logs", { mood: 5, image_key: BOB_KEY });
  assert.equal(res.status, 400);
  assert.equal(res.body.fields[0].field, "image_key");
  assert.equal((await call("PATCH", "/v1/me", { profile_pic_key: ALICE_KEY })).status, 400, "log image as profile picture");
  assert.ok(!queries.some((q) => q.params.includes(BOB_KEY)));
  assert.equal((await call("POST", "/v1/me/logs", { mood: 5, image_key: ALICE_KEY })).status, 201);
});

test("responses carry short-lived view URLs, including lists", async (t) => {
  const { call, close } = await start({ images: fakeImages() });
  t.after(close);
  const one = await call("GET", "/v1/me/logs/1");
  assert.equal(one.body.image_url, `https://acct.r2.cloudflarestorage.com/b/${ALICE_KEY}?signed`);
  const legacy = await call("GET", "/logs/user/alice");
  assert.equal(legacy.body[0].image_url, `https://acct.r2.cloudflarestorage.com/b/${ALICE_KEY}?signed`);
});

test("signed URLs echoed back by the web app are not stored", async (t) => {
  const { call, queries, close } = await start({ images: fakeImages() });
  t.after(close);
  await call("PUT", "/logs/1", {
    mood: 6,
    image_key: ALICE_KEY,
    image_url: `https://acct.r2.cloudflarestorage.com/b/${ALICE_KEY}?signed`,
  });
  const update = queries.find((q) => q.text.startsWith("UPDATE logs"));
  assert.ok(!/image_url/.test(update.text), "image_url not written");
});

test("deleting a log or replacing its image removes the old file", async (t) => {
  const images = fakeImages();
  const { call, close } = await start({ images });
  t.after(close);

  assert.equal((await call("DELETE", "/v1/me/logs/1")).status, 204);
  assert.deepEqual(images.discarded, [ALICE_KEY]);

  assert.equal((await call("DELETE", "/logs/1")).status, 200, "legacy route too");
  assert.deepEqual(images.discarded, [ALICE_KEY, ALICE_KEY]);

  const newKey = "users/alice/logs/11111111-2222-3333-4444-555555555555.png";
  assert.equal((await call("PATCH", "/v1/me/logs/1", { image_key: newKey })).status, 200);
  assert.deepEqual(images.discarded.at(-1), ALICE_KEY, "previous image discarded");
});
