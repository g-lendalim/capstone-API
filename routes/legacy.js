const express = require("express");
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
} = require("../validation");
const { sendError, dbFail: fail } = require("../errors");

// Routes used by the original web app. They keep their request and response
// shapes so the web app keeps working; new clients should use /v1 instead.
// Remove once the web app has moved to /v1.
function createLegacyRouter({ pool, account }) {
  const router = express.Router();

  // Routes that carry :user_id in the URL may only be used for the signed-in
  // user's own data.
  const requireSelf = (req, res, next) => {
    if (req.params.user_id !== req.uid) {
      return sendError(res, 403, "forbidden", "Forbidden");
    }
    next();
  };

  // === USERS ===
  router.post("/api/users", validateBody(profileSchema), async (req, res) => {
    const id = req.uid;
    const { email } = req.user;
    const { name, gender, age, profile_pic_url, location } = req.body;

    try {
      const check = await pool.query("SELECT id FROM users WHERE id = $1", [id]);
      if (check.rows.length > 0) {
        return sendError(res, 409, "already_exists", "User already exists");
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

  router.get("/api/users", async (req, res) => {
    try {
      const result = await pool.query(
        "SELECT id, email, name, gender, age, profile_pic_url, location FROM users WHERE id = $1",
        [req.uid],
      );
      if (result.rows.length === 0) {
        return sendError(res, 404, "not_found", "User not found");
      }
      res.status(200).json(result.rows[0]);
    } catch (err) {
      fail(res, "Database fetch", err);
    }
  });

  router.put("/api/users", validateBody(profileSchema), async (req, res) => {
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
        return sendError(res, 404, "not_found", "User not found");
      }
      res.status(200).json(result.rows[0]);
    } catch (err) {
      fail(res, "Database update", err);
    }
  });


  // === LOGS ===
  router.get("/logs/user/:user_id", requireSelf, async (req, res) => {
    try {
      const result = await pool.query("SELECT * FROM logs WHERE user_id = $1", [req.uid]);
      if (result.rowCount > 0) {
        res.json(result.rows);
      } else {
        sendError(res, 404, "not_found", "No logs found for this user");
      }
    } catch (err) {
      fail(res, "Fetching logs", err);
    }
  });

  router.post("/logs", validateBody(logSchema), async (req, res) => {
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

  router.put("/logs/:log_id", validateBody(logSchema), async (req, res) => {
    const keys = LOG_FIELDS.filter((field) => field in req.body);
    if (keys.length === 0) {
      return sendError(res, 400, "validation_failed", "No updatable fields provided");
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
        return sendError(res, 404, "not_found", "Log not found");
      }
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Updating log", err);
    }
  });

  router.delete("/logs/:log_id", async (req, res) => {
    try {
      const result = await pool.query(
        "DELETE FROM logs WHERE id = $1 AND user_id = $2",
        [req.params.log_id, req.uid],
      );
      if (result.rowCount === 0) {
        return sendError(res, 404, "not_found", "Log not found");
      }
      res.json({ success: true });
    } catch (err) {
      fail(res, "Deleting log", err);
    }
  });

  router.get("/timeline/:user_id", requireSelf, async (req, res) => {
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
  router.get("/alarms/user/:user_id", requireSelf, async (req, res) => {
    try {
      const alarms = await pool.query("SELECT * FROM alarms WHERE user_id = $1", [req.uid]);
      res.json(alarms.rows);
    } catch (err) {
      fail(res, "Fetching alarms", err);
    }
  });

  router.post("/alarms", validateBody(alarmSchema), async (req, res) => {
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

  router.put("/alarms/:id", validateBody(alarmSchema), async (req, res) => {
    const { type, time, label, checklist, sound_url, date, reminder, isEnabled = true } =
      req.body;
    try {
      const result = await pool.query(
        `UPDATE alarms SET type=$1, time=$2, label=$3, checklist=$4, sound_url=$5, date=$6, reminder=$7, "isEnabled"=$8
         WHERE id=$9 AND user_id=$10 RETURNING *`,
        [type, time, label, checklist, sound_url, date, reminder, isEnabled, req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return sendError(res, 404, "not_found", "Alarm not found");
      }
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Updating alarm", err);
    }
  });

  router.delete("/alarms/:id", async (req, res) => {
    try {
      const result = await pool.query(
        "DELETE FROM alarms WHERE id = $1 AND user_id = $2",
        [req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return sendError(res, 404, "not_found", "Alarm not found");
      }
      res.json({ message: "Alarm deleted" });
    } catch (err) {
      fail(res, "Deleting alarm", err);
    }
  });

  // === CONTACTS CRUD ===
  router.get("/contacts/user/:user_id", requireSelf, async (req, res) => {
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

  router.post("/contacts", validateBody(contactSchema), async (req, res) => {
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

  router.put("/contacts/:id", validateBody(contactSchema), async (req, res) => {
    const { name, phone } = req.body;
    try {
      const result = await pool.query(
        "UPDATE emergency_contacts SET name=$1, phone=$2 WHERE id=$3 AND user_id=$4 RETURNING *",
        [name, phone, req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return sendError(res, 404, "not_found", "Contact not found");
      }
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Updating contact", err);
    }
  });

  router.delete("/contacts/:id", async (req, res) => {
    try {
      const result = await pool.query(
        "DELETE FROM emergency_contacts WHERE id = $1 AND user_id = $2",
        [req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return sendError(res, 404, "not_found", "Contact not found");
      }
      res.json({ message: "Contact deleted" });
    } catch (err) {
      fail(res, "Deleting contact", err);
    }
  });

  // === SAFETY PLAN CRUD ===
  router.get("/safety-plans/user/:user_id", requireSelf, async (req, res) => {
    try {
      const result = await pool.query("SELECT * FROM safety_plans WHERE user_id = $1", [req.uid]);
      res.json(result.rows);
    } catch (err) {
      fail(res, "Fetching safety plan", err);
    }
  });

  router.post("/safety-plans", validateBody(safetyPlanSchema), async (req, res) => {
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

  router.put("/safety-plans/:id", validateBody(safetyPlanSchema), async (req, res) => {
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
        return sendError(res, 404, "not_found", "Safety plan not found");
      }
      res.json(result.rows[0]);
    } catch (err) {
      fail(res, "Updating safety plan", err);
    }
  });

  router.delete("/safety-plans/:id", async (req, res) => {
    try {
      const result = await pool.query(
        "DELETE FROM safety_plans WHERE id = $1 AND user_id = $2",
        [req.params.id, req.uid],
      );
      if (result.rowCount === 0) {
        return sendError(res, 404, "not_found", "Safety plan not found");
      }
      res.json({ message: "Safety plan deleted" });
    } catch (err) {
      fail(res, "Deleting safety plan", err);
    }
  });

  // === WELLNESS PLAN CRUD ===
  router.get("/wellness-plan/user/:user_id", requireSelf, async (req, res) => {
    try {
      const result = await pool.query("SELECT * FROM wellness_plans WHERE user_id = $1", [req.uid]);
      res.json(result.rows);
    } catch (err) {
      fail(res, "Fetching wellness plan", err);
    }
  });

  router.post("/wellness-plan", validateBody(wellnessPlanSchema), async (req, res) => {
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
  router.delete("/wellness-plan/item", async (req, res) => {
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


  router.get("/api/users/me/export", account.limiter, account.exportData);
  router.delete("/api/users/me", account.limiter, account.deleteAccount);

  return router;
}

module.exports = { createLegacyRouter };
