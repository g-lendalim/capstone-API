const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../app");

const verifyIdToken = async (token) => {
  const match = /^token-(\w+)$/.exec(token);
  if (!match) throw new Error("invalid token");
  return { uid: match[1] };
};

// Records queries; a query containing "FAIL:<code>" in its params throws a pg-style error.
const makePool = (queries = []) => ({
  queries,
  async query(text, params = []) {
    queries.push({ text, params });
    const failCode = params.find((p) => typeof p === "string" && p.startsWith("FAIL:"));
    if (failCode) throw Object.assign(new Error("pg error"), { code: failCode.slice(5) });
    return { rowCount: 1, rows: [{ id: 1 }] };
  },
});

const start = async (options = {}) => {
  const pool = makePool();
  const server = createApp({ pool, verifyIdToken, ...options }).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, { token = "token-alice", body, raw, headers = {} } = {}) =>
    fetch(base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: raw ?? (body && JSON.stringify(body)),
    });
  return { call, pool, close: () => server.close() };
};

test("input validation", async (t) => {
  const { call, pool, close } = await start();
  t.after(close);
  const lastParams = () => pool.queries.at(-1).params;

  await t.test("rejects out-of-range scales with the failing field", async () => {
    const res = await call("POST", "/logs", { body: { mood: 11 } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "Invalid request");
    assert.equal(body.fields[0].field, "mood");
  });

  await t.test("accepts the web app's string numbers and blank inputs", async () => {
    const res = await call("POST", "/logs", {
      body: { mood: "5", anxiety_level: "", sleep_hours: "7.5", social_interaction_level: "" },
    });
    assert.equal(res.status, 200);
    const params = lastParams();
    assert.equal(params[1], 5); // mood
    assert.equal(params[3], 7.5); // sleep_hours
    assert.equal(params[8], null); // anxiety_level
  });

  await t.test("rejects unknown activity levels, huge journals and non-https images", async () => {
    for (const body of [
      { physical_activity_level: "extreme" },
      { journal: "x".repeat(10001) },
      { image_url: "http://example.com/a.jpg" },
      { medication_taken: "yes" },
    ]) {
      assert.equal((await call("POST", "/logs", { body })).status, 400, JSON.stringify(body).slice(0, 40));
    }
  });

  await t.test("validates alarms, contacts, plans and profiles", async () => {
    const cases = [
      ["POST", "/alarms", { type: "Nap" }, 400],
      ["POST", "/alarms", { type: "Therapy", time: "25:99:00x" }, 400],
      ["POST", "/alarms", { type: "Therapy", reminder: "tomorrow" }, 400],
      ["POST", "/alarms", { type: "Therapy", time: "09:00:00", date: "2026-12-20", reminder: "2026-12-20T01:00:00.000Z", checklist: ["Notes"] }, 200],
      ["POST", "/contacts", { name: "", phone: "0123456789" }, 400],
      ["POST", "/contacts", { name: "Mum", phone: "call me" }, 400],
      ["POST", "/contacts", { name: "Mum", phone: "+60 12-345 6789" }, 200],
      ["POST", "/safety-plans", { warning_signs: Array(31).fill("x") }, 400],
      ["POST", "/wellness-plan", { items: "walk" }, 400],
      ["PUT", "/api/users", { age: 500 }, 400],
      ["PUT", "/api/users", { name: "Sam", age: "", gender: "prefer-not-to-say" }, 200],
    ];
    for (const [method, path, body, status] of cases) {
      assert.equal((await call(method, path, { body })).status, status, `${method} ${path} ${JSON.stringify(body)}`);
    }
  });

  await t.test("wellness item deletion needs a label", async () => {
    assert.equal((await call("DELETE", "/wellness-plan/item")).status, 400);
    assert.equal((await call("DELETE", "/wellness-plan/item?label=Walk")).status, 200);
  });

  await t.test("strips fields the client may not set", async () => {
    await call("POST", "/alarms", { body: { type: "Morning", user_id: "mallory", id: 99 } });
    assert.equal(lastParams()[0], "alice");
    assert.ok(!lastParams().includes("mallory"));
  });

  await t.test("maps constraint errors to client errors", async () => {
    const res = await call("POST", "/contacts", { body: { name: "FAIL:23505", phone: "0123456789" } });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: "Already exists", code: "already_exists" });
  });

  await t.test("malformed and oversized JSON get JSON errors", async () => {
    const bad = await call("POST", "/logs", { raw: "{not json" });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: "Malformed JSON", code: "malformed_json" });
    const big = await call("POST", "/logs", { raw: JSON.stringify({ journal: "x".repeat(200_000) }) });
    assert.equal(big.status, 413);
  });
});

test("rate limiting", async (t) => {
  const { call, close } = await start({ rateLimits: { perUser: 3, perIp: 5 } });
  t.after(close);

  for (let i = 0; i < 3; i++) {
    assert.equal((await call("GET", "/alarms/user/alice")).status, 200);
  }
  const limited = await call("GET", "/alarms/user/alice");
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("ratelimit"), "standard RateLimit header");
  assert.deepEqual(await limited.json(), { error: "Too many requests, please try again later", code: "rate_limited" });

  // Per-user: another user is not affected by alice's usage.
  assert.equal((await call("GET", "/alarms/user/bob", { token: "token-bob" })).status, 200);

  // Per-IP: requests with bad tokens still count, so token guessing is capped.
  assert.equal((await call("GET", "/", { token: null })).status, 429);
});

test("export and deletion have a tighter limit", async (t) => {
  const { call, close } = await start({ rateLimits: { sensitivePerUser: 1 } });
  t.after(close);
  assert.equal((await call("GET", "/api/users/me/export")).status, 200);
  assert.equal((await call("GET", "/api/users/me/export")).status, 429);
  assert.equal((await call("GET", "/alarms/user/alice")).status, 200);
});

test("CORS only allows configured web origins", async (t) => {
  const { call, close } = await start({ allowedOrigins: ["https://safe-space.example"] });
  t.after(close);

  const allowed = await call("GET", "/", { token: null, headers: { Origin: "https://safe-space.example" } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://safe-space.example");

  const blocked = await call("GET", "/", { token: null, headers: { Origin: "https://evil.example" } });
  assert.equal(blocked.headers.get("access-control-allow-origin"), null);

  // Native apps send no Origin header and are served normally.
  assert.equal((await call("GET", "/alarms/user/alice")).status, 200);
});
