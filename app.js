const express = require("express");
const cors = require("cors");
const { rateLimit } = require("express-rate-limit");
const { storagePathFromUrl } = require("./storage");
const {
  LOG_FIELDS,
  logSchema,
  profileSchema,
  alarmSchema,
  contactSchema,
  safetyPlanSchema,
  wellnessPlanSchema,
  wellnessItemQuery,
  validateBody,
  parseOr400,
} = require("./validation");

// Deleting an account needs a sign-in from the last few minutes, so a stolen
// (still valid, up to 1 hour old) ID token cannot be used to wipe someone's data.
const RECENT_LOGIN_SECONDS = 5 * 60;

// Requests allowed per window. Counters live in each server instance's memory,
// so on Vercel (many short-lived instances) these are a speed bump against
// scripted abuse, not an exact quota.
const DEFAULT_RATE_LIMITS = {
  windowMs: 15 * 60 * 1000,
  perIp: 600, // before auth: also caps attempts with invalid tokens
  perUser: 300, // after auth, keyed by Firebase uid
  sensitivePerUser: 5, // account export / deletion, per hour
};

// Postgres errors caused by the request rather than the server.
const CLIENT_ERRORS = {
  23505: [409, "Already exists"], // unique_violation (e.g. a second safety plan)
  23514: [400, "Value out of range"], // check_violation
  "22P02": [400, "Invalid value"], // invalid_text_representation
};

function createApp({
  pool,
  verifyIdToken,
  deleteAuthUser,
  deleteUserFiles,
  storageBucket,
  allowedOrigins, // array of web origins; omit to allow any (development only)
  rateLimits = {},
  now = () => Date.now(),
}) {
  const limits = { ...DEFAULT_RATE_LIMITS, ...rateLimits };
  const app = express();

  // Vercel sits in front of the app; trust its X-Forwarded-For so req.ip is
  // the client's address rather than the proxy's.
  app.set("trust proxy", 1);

  // CORS only affects browsers. Native apps send no Origin header and are
  // unaffected; access control is the auth check below.
  app.use(cors(allowedOrigins ? { origin: allowedOrigins } : undefined));
  app.use(express.json({ limit: "100kb" }));

  const limiter = (limit, windowMs, keyGenerator) =>
    rateLimit({
      windowMs,
      limit,
      keyGenerator,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { error: "Too many requests, please try again later" },
    });
  const byUser = (req) => req.uid;

  app.use(limiter(limits.perIp, limits.windowMs));

  // Middleware: Firebase Auth
  const checkAuth = async (req, res, next) => {
    const token = req.headers.authorization?.split("Bearer ")[1];
    if (!token) {
      return res.status(401).json({ error: "Missing token" });
    }
    try {
      const decoded = await verifyIdToken(token);
      req.user = decoded;
      req.uid = decoded.uid || decoded.user_id;
      next();
    } catch {
      res.status(403).json({ error: "Unauthorized" });
    }
  };

  // Routes that still carry :user_id in the URL (kept for web-app compatibility)
  // may only be used for the signed-in user's own data.
  const requireSelf = (req, res, next) => {
    if (req.params.user_id !== req.uid) {
      return res.status(403).json({ error: "Forbidden" });
    }
    next();
  };

  // Never send database error details to the client; they can reveal schema.
  const fail = (res, label, err) => {
    const clientError = CLIENT_ERRORS[err.code];
    if (clientError) {
      return res.status(clientError[0]).json({ error: clientError[1] });
    }
    console.error(`${label}:`, err.message);
    res.status(500).json({ error: `${label} failed` });
  };

  app.get("/", (req, res) => {
    res.status(200).json({ message: "Welcome to the Capstone Project API!" });
  });

  // Every route below requires a valid Firebase ID token.
  app.use(checkAuth);
  app.use(limiter(limits.perUser, limits.windowMs, byUser));
  const sensitiveLimiter = limiter(limits.sensitivePerUser, 60 * 60 * 1000, byUser);

  // === USERS ===
  app.post("/api/users", validateBody(profileSchema), async (req, res) => {
    const id = req.uid;
    const { email } = req.user;
    const { name, gender, age, profile_pic_url, location } = req.body;

    try {
      const check = await pool.query("SELECT id FROM users WHERE id = $1", [id]);
      if (check.rows.length > 0) {
        return res.status(409).json({ error: "User already exists" });
      }

      await pool.query(
        `INSERT INTO users (id, email, name, gender, age, profile_pic_url, location)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE
         SET email = $2, name = $3, gender = $4, age = $5, profile_pic_url = $6, location = $7`,
        [id, email, name, gender, age, profile_pic_url, location],
      );
      res.status(201).json({ message: "User added to PostgreSQL" });
    } catch (err) {
      fail(res, "Database insertion", err);
    }
  });

  app.get("/api/users", async (req, res) => {
    try {
      const result = await pool.query(
        "SELECT id, email, name, gender, age, profile_pic_url, location FROM users WHERE id = $1",
        [req.uid],
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "User not found" });
      }
      res.status(200).json(result.rows[0]);
    } catch (err) {
      fail(res, "Database fetch", err);
    }
  });

  app.put("/api/users", validateBody(profileSchema), async (req, res) => {
    const { name, gender, age, profile_pic_url, location } = req.body;
    try {
      const result = await pool.query(
        `UPDATE users
         SET name = $1, gender = $2, age = $3, profile_pic_url = $4, location = $5
         WHERE id = $6
         RETURNING id, email, name, gender, age, profile_pic_url, location`,
        [name, gender, age, profile_pic_url, location, req.uid],
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "User not found" });
      }
      res.status(200).json(result.rows[0]);
    } catch (err) {
      fail(res, "Database update", err);
    }
  });

  // Everything stored about the signed-in user, as a downloadable JSON file.
  app.get("/api/users/me/export", sensitiveLimiter, async (req, res) => {
    const rowsFor = (sql) => pool.query(sql, [req.uid]).then((result) => result.rows);
    try {
      const [profile] = await rowsFor(
        "SELECT id, email, name, gender, age, profile_pic_url, location, created_at FROM users WHERE id = $1",
      );
      if (!profile) {
        return res.status(404).json({ error: "User not found" });
      }
      const [logs, alarms, emergencyContacts, safetyPlans, wellnessPlans] = await Promise.all([
        rowsFor("SELECT * FROM logs WHERE user_id = $1 ORDER BY created_at"),
        rowsFor("SELECT * FROM alarms WHERE user_id = $1 ORDER BY id"),
        rowsFor("SELECT * FROM emergency_contacts WHERE user_id = $1 ORDER BY id"),
        rowsFor("SELECT * FROM safety_plans WHERE user_id = $1"),
        rowsFor("SELECT * FROM wellness_plans WHERE user_id = $1"),
      ]);

      const exportedAt = new Date(now()).toISOString();
      res.set("Cache-Control", "no-store");
      res.set(
        "Content-Disposition",
        `attachment; filename="safe-space-export-${exportedAt.slice(0, 10)}.json"`,
      );
      res.json({
        exported_at: exportedAt,
        profile,
        logs,
        alarms,
        emergency_contacts: emergencyContacts,
        safety_plans: safetyPlans,
        wellness_plans: wellnessPlans,
      });
    } catch (err) {
      fail(res, "Exporting data", err);
    }
  });

  // Permanently delete the signed-in user: uploaded images, every database row
  // (child tables cascade from users), then the Firebase Auth account. Each step
  // is idempotent, so the client can simply retry after a failure.
  app.delete("/api/users/me", sensitiveLimiter, async (req, res) => {
    const authTime = req.user.auth_time;
    if (!authTime || now() / 1000 - authTime > RECENT_LOGIN_SECONDS) {
      return res.status(401).json({
        error: "Please sign in again before deleting your account",
        code: "reauth_required",
      });
    }

    try {
      // Journal images live in a shared logs/ folder and image_url is client
      // supplied, so only delete logs/ objects no other user's log points to.
      // Profile pictures are removed by their users/<uid>/ prefix.
      const logPaths = (urls) =>
        urls
          .map((url) => storagePathFromUrl(url, storageBucket))
          .filter((path) => path && path.startsWith("logs/"));
      const { rows: own } = await pool.query(
        "SELECT image_url FROM logs WHERE user_id = $1 AND image_url <> ''",
        [req.uid],
      );
      const { rows: others } = await pool.query(
        "SELECT image_url FROM logs WHERE user_id <> $1 AND image_url <> ''",
        [req.uid],
      );
      const sharedPaths = new Set(logPaths(others.map((row) => row.image_url)));
      const paths = [...new Set(logPaths(own.map((row) => row.image_url)))].filter(
        (path) => !sharedPaths.has(path),
      );

      await deleteUserFiles(req.uid, paths);
      await pool.query("DELETE FROM users WHERE id = $1", [req.uid]);
      await deleteAuthUser(req.uid);
      res.status(204).end();
    } catch (err) {
      fail(res, "Deleting account", err);
    }
  });

  // === LOGS ===
  app.get("/logs/user/:user_id", requireSelf, async (req, res) => {
    try {
      const result = await pool.query("SELECT * FROM logs WHERE user_id = $1", [req.uid]);
      if (result.rowCount > 0) {
        res.json(result.rows);
      } else {
        res.status(404).json({ error: "No logs found for this user" });
      }
    } catch (err) {
      fail(res, "Fetching logs", err);
    }
  });

  app.post("/logs", validateBody(logSchema), async (req, res) => {
    const values = LOG_FIELDS.map((field) => req.body[field]);
    const placeholders = LOG_FIELDS.map((_, i) => `$${i + 2}`).join(", ");
    try {
      const result = await pool.query(
        `INSERT INTO logs (user_id, ${LOG_FIELDS.join(", ")}, created_at)
         VALUES ($1, ${placeholders}, CURRENT_TIMESTAMP) RETURNING *`,
        [req.uid, ...values],
      );
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Inserting log", err);
    }
  });

  app.put("/logs/:log_id", validateBody(logSchema), async (req, res) => {
    const keys = LOG_FIELDS.filter((field) => field in req.body);
    if (keys.length === 0) {
      return res.status(400).json({ error: "No updatable fields provided" });
    }
    const values = keys.map((key) => req.body[key]);
    const setQuery = keys.map((key, i) => `${key} = $${i + 1}`).join(", ");

    try {
      const result = await pool.query(
        `UPDATE logs SET ${setQuery}
         WHERE id = $${keys.length + 1} AND user_id = $${keys.length + 2}
         RETURNING *`,
        [...values, req.params.log_id, req.uid],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Log not found" });
      }
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Updating log", err);
    }
  });

  app.delete("/logs/:log_id", async (req, res) => {
    try {
      const result = await pool.query(
        "DELETE FROM logs WHERE id = $1 AND user_id = $2",
        [req.params.log_id, req.uid],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Log not found" });
      }
      res.json({ success: true });
    } catch (err) {
      fail(res, "Deleting log", err);
    }
  });

  app.get("/timeline/:user_id", requireSelf, async (req, res) => {
    try {
      const logsResult = await pool.query(
        "SELECT * FROM logs WHERE user_id = $1 ORDER BY created_at DESC",
        [req.uid],
      );

      const response = {
        weeklyData: [],
        currentStreak: 0,
      };

      const today = new Date();
      const currentDay = today.getDay();
      const sunday = new Date(today);
      sunday.setDate(today.getDate() - currentDay);

      for (let i = 0; i < 7; i++) {
        const date = new Date(sunday);
        date.setDate(sunday.getDate() + i);

        response.weeklyData.push({
          dayIndex: i,
          date: date.toISOString().split("T")[0],
          dayName: date.toLocaleString("en-US", { weekday: "short" }),
          hasLog: false,
        });
      }

      if (logsResult.rowCount === 0) {
        return res.json(response);
      }

      const logs = logsResult.rows;

      logs.forEach((log) => {
        const logDateStr = new Date(log.created_at).toISOString().split("T")[0];
        response.weeklyData.forEach((day) => {
          if (day.date === logDateStr) {
            day.hasLog = true;
          }
        });
      });

      let currentStreak = 0;

      const todayStr = today.toLocaleDateString();
      let yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayStr = yesterday.toLocaleDateString();

      const logDatesMap = {};
      logs.forEach((log) => {
        logDatesMap[new Date(log.created_at).toLocaleDateString()] = true;
      });

      const streakActive = logDatesMap[todayStr] || logDatesMap[yesterdayStr];

      if (streakActive) {
        currentStreak = 0;
        let checkDate = new Date();

        if (logDatesMap[todayStr]) {
          currentStreak = 1;
        } else {
          checkDate = yesterday;
        }

        while (logDatesMap[checkDate.toLocaleDateString()]) {
          if (checkDate !== today || !logDatesMap[todayStr]) {
            currentStreak++;
          }
          checkDate.setDate(checkDate.getDate() - 1);
        }
      }

      response.currentStreak = currentStreak;

      res.json(response);
    } catch (err) {
      fail(res, "Calculating streaks", err);
    }
  });

  // === ALARMS CRUD ===
  app.get("/alarms/user/:user_id", requireSelf, async (req, res) => {
    try {
      const alarms = await pool.query("SELECT * FROM alarms WHERE user_id = $1", [req.uid]);
      res.json(alarms.rows);
    } catch (err) {
      fail(res, "Fetching alarms", err);
    }
  });

  app.post("/alarms", validateBody(alarmSchema), async (req, res) => {
    const { type, time, label, checklist, sound_url, date, reminder, isEnabled = true } =
      req.body;
    try {
      const result = await pool.query(
        `INSERT INTO alarms (user_id, type, time, label, checklist, created_at, sound_url, date, reminder, "isEnabled")
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, $6, $7, $8, $9) RETURNING *`,
        [req.uid, type, time, label, checklist, sound_url, date, reminder, isEnabled],
      );
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Inserting alarm", err);
    }
  });

  app.put("/alarms/:id", validateBody(alarmSchema), async (req, res) => {
    const { type, time, label, checklist, sound_url, date, reminder, isEnabled = true } =
      req.body;
    try {
      const result = await pool.query(
        `UPDATE alarms SET type=$1, time=$2, label=$3, checklist=$4, sound_url=$5, date=$6, reminder=$7, "isEnabled"=$8
         WHERE id=$9 AND user_id=$10 RETURNING *`,
        [type, time, label, checklist, sound_url, date, reminder, isEnabled, req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Alarm not found" });
      }
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Updating alarm", err);
    }
  });

  app.delete("/alarms/:id", async (req, res) => {
    try {
      const result = await pool.query(
        "DELETE FROM alarms WHERE id = $1 AND user_id = $2",
        [req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Alarm not found" });
      }
      res.json({ message: "Alarm deleted" });
    } catch (err) {
      fail(res, "Deleting alarm", err);
    }
  });

  // === CONTACTS CRUD ===
  app.get("/contacts/user/:user_id", requireSelf, async (req, res) => {
    try {
      const contacts = await pool.query(
        "SELECT * FROM emergency_contacts WHERE user_id = $1",
        [req.uid],
      );
      res.json(contacts.rows);
    } catch (err) {
      fail(res, "Fetching contacts", err);
    }
  });

  app.post("/contacts", validateBody(contactSchema), async (req, res) => {
    const { name, phone } = req.body;
    try {
      const result = await pool.query(
        "INSERT INTO emergency_contacts (user_id, name, phone) VALUES ($1, $2, $3) RETURNING *",
        [req.uid, name, phone],
      );
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Inserting contact", err);
    }
  });

  app.put("/contacts/:id", validateBody(contactSchema), async (req, res) => {
    const { name, phone } = req.body;
    try {
      const result = await pool.query(
        "UPDATE emergency_contacts SET name=$1, phone=$2 WHERE id=$3 AND user_id=$4 RETURNING *",
        [name, phone, req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Contact not found" });
      }
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Updating contact", err);
    }
  });

  app.delete("/contacts/:id", async (req, res) => {
    try {
      const result = await pool.query(
        "DELETE FROM emergency_contacts WHERE id = $1 AND user_id = $2",
        [req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Contact not found" });
      }
      res.json({ message: "Contact deleted" });
    } catch (err) {
      fail(res, "Deleting contact", err);
    }
  });

  // === SAFETY PLAN CRUD ===
  app.get("/safety-plans/user/:user_id", requireSelf, async (req, res) => {
    try {
      const result = await pool.query("SELECT * FROM safety_plans WHERE user_id = $1", [req.uid]);
      res.json(result.rows);
    } catch (err) {
      fail(res, "Fetching safety plan", err);
    }
  });

  app.post("/safety-plans", validateBody(safetyPlanSchema), async (req, res) => {
    const { warning_signs, coping_strategies, safe_places, reasons_for_living } = req.body;
    try {
      const result = await pool.query(
        `INSERT INTO safety_plans (user_id, warning_signs, coping_strategies, safe_places, reasons_for_living)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [req.uid, warning_signs, coping_strategies, safe_places, reasons_for_living],
      );
      res.status(201).json(result.rows[0]);
    } catch (err) {
      fail(res, "Inserting safety plan", err);
    }
  });

  app.put("/safety-plans/:id", validateBody(safetyPlanSchema), async (req, res) => {
    const { warning_signs, coping_strategies, safe_places, reasons_for_living } = req.body;
    try {
      const result = await pool.query(
        `UPDATE safety_plans
         SET warning_signs = $1,
             coping_strategies = $2,
             safe_places = $3,
             reasons_for_living = $4
         WHERE id = $5 AND user_id = $6
         RETURNING *`,
        [warning_signs, coping_strategies, safe_places, reasons_for_living, req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Safety plan not found" });
      }
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Updating safety plan", err);
    }
  });

  app.delete("/safety-plans/:id", async (req, res) => {
    try {
      const result = await pool.query(
        "DELETE FROM safety_plans WHERE id = $1 AND user_id = $2",
        [req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Safety plan not found" });
      }
      res.json({ message: "Safety plan deleted" });
    } catch (err) {
      fail(res, "Deleting safety plan", err);
    }
  });

  // === WELLNESS PLAN CRUD ===
  app.get("/wellness-plan/user/:user_id", requireSelf, async (req, res) => {
    try {
      const result = await pool.query("SELECT * FROM wellness_plans WHERE user_id = $1", [req.uid]);
      res.json(result.rows);
    } catch (err) {
      fail(res, "Fetching wellness plan", err);
    }
  });

  app.post("/wellness-plan", validateBody(wellnessPlanSchema), async (req, res) => {
    const { items } = req.body;
    try {
      const existing = await pool.query("SELECT id FROM wellness_plans WHERE user_id = $1", [req.uid]);
      const result =
        existing.rows.length > 0
          ? await pool.query("UPDATE wellness_plans SET items = $1 WHERE user_id = $2 RETURNING *", [
              items,
              req.uid,
            ])
          : await pool.query("INSERT INTO wellness_plans (user_id, items) VALUES ($1, $2) RETURNING *", [
              req.uid,
              items,
            ]);
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Saving wellness plan", err);
    }
  });

  // The web app sends ?user_id=...; it is ignored in favour of the token's uid.
  app.delete("/wellness-plan/item", async (req, res) => {
    const query = parseOr400(wellnessItemQuery, req.query, res);
    if (query === null) return;
    try {
      const result = await pool.query(
        "UPDATE wellness_plans SET items = array_remove(items, $1) WHERE user_id = $2 RETURNING *",
        [query.label, req.uid],
      );
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Deleting wellness plan item", err);
    }
  });

  // Malformed or oversized JSON bodies: answer in JSON without a stack trace.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Malformed JSON" });
    }
    if (err.type === "entity.too.large") {
      return res.status(413).json({ error: "Request too large" });
    }
    console.error("Unhandled error:", err.message);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}

module.exports = { createApp, LOG_FIELDS };
