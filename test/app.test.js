const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../app");

// Tokens "token-alice" / "token-bob" are valid; anything else is rejected.
const verifyIdToken = async (token) => {
  const match = /^token-(\w+)$/.exec(token);
  if (!match) throw new Error("invalid token");
  return { uid: match[1], user_id: match[1], email: `${match[1]}@example.com` };
};

// Fake pool: records every query and answers from a tiny in-memory logs table,
// honouring "AND user_id = $n" so ownership checks are exercised for real.
const queries = [];
const logs = [{ id: "1", user_id: "alice", mood: 5 }];
const pool = {
  async query(text, params = []) {
    queries.push({ text, params });
    if (/^\s*(UPDATE|DELETE FROM) logs/i.test(text)) {
      const id = params[params.length - 2];
      const owner = params[params.length - 1];
      const row = logs.find((l) => l.id === id && l.user_id === owner);
      return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
    }
    if (/^\s*SELECT \* FROM logs WHERE user_id/i.test(text)) {
      const rows = logs.filter((l) => l.user_id === params[0]);
      return { rowCount: rows.length, rows };
    }
    return { rowCount: 1, rows: [{}] };
  },
};

let server;
let base;
before(async () => {
  server = createApp({ pool, verifyIdToken }).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = (method, path, { token, body } = {}) =>
  fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
  });

const lastQuery = () => queries[queries.length - 1];

test("health check stays public", async () => {
  assert.equal((await call("GET", "/")).status, 200);
});

test("data routes reject missing and invalid tokens", async () => {
  const routes = [
    ["GET", "/logs/user/alice"],
    ["POST", "/logs"],
    ["PUT", "/logs/1"],
    ["DELETE", "/logs/1"],
    ["GET", "/timeline/alice"],
    ["GET", "/alarms/user/alice"],
    ["DELETE", "/alarms/1"],
    ["GET", "/contacts/user/alice"],
    ["DELETE", "/contacts/1"],
    ["GET", "/safety-plans/user/alice"],
    ["DELETE", "/safety-plans/1"],
    ["GET", "/wellness-plan/user/alice"],
    ["DELETE", "/wellness-plan/item?user_id=alice&label=x"],
  ];
  for (const [method, path] of routes) {
    assert.equal((await call(method, path)).status, 401, `${method} ${path} without token`);
    assert.equal(
      (await call(method, path, { token: "forged" })).status,
      403,
      `${method} ${path} with bad token`,
    );
  }
});

test("a user cannot read another user's data via the URL", async () => {
  for (const path of [
    "/logs/user/alice",
    "/timeline/alice",
    "/alarms/user/alice",
    "/contacts/user/alice",
    "/safety-plans/user/alice",
    "/wellness-plan/user/alice",
  ]) {
    assert.equal((await call("GET", path, { token: "token-bob" })).status, 403, path);
  }
  const own = await call("GET", "/logs/user/alice", { token: "token-alice" });
  assert.equal(own.status, 200);
  assert.deepEqual(await own.json(), [logs[0]]);
});

test("a user cannot update or delete another user's log", async () => {
  const put = await call("PUT", "/logs/1", { token: "token-bob", body: { mood: 0 } });
  assert.equal(put.status, 404);
  const del = await call("DELETE", "/logs/1", { token: "token-bob" });
  assert.equal(del.status, 404);
  assert.equal(logs[0].mood, 5);
});

const validBodies = {
  alarms: { type: "Morning", time: "07:30" },
  contacts: { name: "Mum", phone: "012-345 6789" },
  "safety-plans": { warning_signs: ["tired"] },
};

test("record writes are scoped to the token's uid", async () => {
  for (const path of ["/alarms/9", "/contacts/9", "/safety-plans/9"]) {
    const res = await call("PUT", path, { token: "token-bob", body: validBodies[path.split("/")[1]] });
    assert.equal(res.status, 200, path);
    assert.match(lastQuery().text, /AND user_id\s*=\s*\$\d+/i, path);
    assert.equal(lastQuery().params.at(-1), "bob", path);
    await call("DELETE", path, { token: "token-bob" });
    assert.deepEqual(lastQuery().params, ["9", "bob"], path);
  }
});

test("creates use the token's uid, not the body's user_id", async () => {
  const bodies = {
    "/logs": { user_id: "alice", mood: 3 },
    "/alarms": { user_id: "alice", type: "Morning" },
    "/contacts": { user_id: "alice", name: "A", phone: "0123456789" },
    "/safety-plans": { user_id: "alice" },
  };
  for (const [path, body] of Object.entries(bodies)) {
    const res = await call("POST", path, { token: "token-bob", body });
    assert.ok(res.status < 300, `${path} -> ${res.status}`);
    assert.equal(lastQuery().params[0], "bob", path);
  }
  await call("DELETE", "/wellness-plan/item?user_id=alice&label=walk", { token: "token-bob" });
  assert.deepEqual(lastQuery().params, ["walk", "bob"]);
});

test("log updates only interpolate allow-listed column names", async () => {
  const injected = "mood = 0, journal = (SELECT version()) --";
  const res = await call("PUT", "/logs/1", {
    token: "token-alice",
    body: { [injected]: 1, id: "1", user_id: "bob", created_at: "x", mood: 7 },
  });
  assert.equal(res.status, 200);
  const { text, params } = lastQuery();
  assert.ok(!text.includes("SELECT version()"));
  assert.ok(!/created_at|SET .*user_id =/.test(text.split("WHERE")[0]));
  assert.deepEqual(params, [7, "1", "alice"]);
});

test("log update with no allowed fields is rejected", async () => {
  const res = await call("PUT", "/logs/1", { token: "token-alice", body: { evil: 1 } });
  assert.equal(res.status, 400);
});

test("AI chatbot route is removed", async () => {
  assert.equal((await call("POST", "/api/generate", { body: { prompt: "hi" } })).status, 401);
  const authed = await call("POST", "/api/generate", { token: "token-alice", body: { prompt: "hi" } });
  assert.equal(authed.status, 404);
});

test("database errors do not leak details", async () => {
  const original = pool.query;
  pool.query = async () => {
    throw new Error('relation "secret_table" does not exist');
  };
  try {
    const res = await call("GET", "/alarms/user/alice", { token: "token-alice" });
    assert.equal(res.status, 500);
    assert.ok(!(await res.text()).includes("secret_table"));
  } finally {
    pool.query = original;
  }
});
