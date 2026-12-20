const express = require("express");
const {
  logSchema,
  v1ProfileCreateSchema,
  v1ProfilePatchSchema,
  checkinsQuery,
  alarmSchema,
  alarmPatchSchema,
  contactSchema,
  contactPatchSchema,
  safetyPlanSchema,
  wellnessPlanSchema,
  pageQuery,
  uploadSchema,
  validateBody,
  parseOr400,
} = require("../validation");
const { sendError, dbFail: fail } = require("../errors");
const { newImageKey, UPLOAD_URL_SECONDS } = require("../r2");
const { DEFAULT_TIMEZONE, localDay, daysBetween, monthBounds, ageInYears } = require("../dates");

const MINIMUM_AGE = 13;
const ADULT_AGE = 18; // under this, a guardian must agree before data is stored

const PROFILE_COLUMNS =
  "id, email, name, gender, age, profile_pic_url, profile_pic_key, location, birth_year, birth_month, account_status, timezone, created_at";

// Pagination cursors are opaque to clients: base64url of [created_at, id] of
// the last item on the previous page. created_at is carried as Postgres text so
// microsecond precision survives the round trip.
const encodeCursor = (row) =>
  Buffer.from(JSON.stringify([row.cursor_ts, row.id])).toString("base64url");
const decodeCursor = (cursor) => {
  try {
    const [ts, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof ts !== "string" || !Number.isInteger(id) || Number.isNaN(Date.parse(ts))) return null;
    return [ts, id];
  } catch {
    return null;
  }
};

// API for the mobile app (and future web app). Every route acts on the signed-in
// user ("me"); there are no user ids in URLs or bodies.
function createV1Router({
  pool,
  account,
  deleteAuthUser,
  images,
  discardImage,
  teenSignupEnabled = false,
  now = () => Date.now(),
}) {
  const router = express.Router();

  // Record ids are integers; anything else cannot be one of the user's records.
  router.param("id", (req, res, next, id) => {
    if (!/^\d{1,10}$/.test(id)) return sendError(res, 404, "not_found", "Not found");
    next();
  });

  // Column names come only from the validated schema's keys, never the raw body.
  const insertRow = (table, data, uid, extra = "") => {
    const columns = Object.keys(data);
    const placeholders = columns.map((_, i) => `$${i + 2}`);
    return pool.query(
      `INSERT INTO ${table} (user_id${columns.map((c) => `, "${c}"`).join("")})
       VALUES ($1${placeholders.map((p) => `, ${p}`).join("")}) ${extra} RETURNING *`,
      [uid, ...columns.map((c) => data[c])],
    );
  };
  const updateRow = (table, data, id, uid) => {
    const columns = Object.keys(data);
    return pool.query(
      `UPDATE ${table} SET ${columns.map((c, i) => `"${c}" = $${i + 1}`).join(", ")}
       WHERE id = $${columns.length + 1} AND user_id = $${columns.length + 2} RETURNING *`,
      [...columns.map((c) => data[c]), id, uid],
    );
  };
  const requireFields = (req, res, next) => {
    if (Object.keys(req.body).length === 0) {
      return sendError(res, 400, "validation_failed", "No fields to update");
    }
    next();
  };

  // Standard list / create / patch / delete routes for a table of user records.
  // imageColumn: an R2 key column whose object is deleted with the row, or
  // when the row is pointed at a different image.
  const collection = (path, table, { createSchema, patchSchema, label, orderBy = "id", list = true, imageColumn }) => {
    if (list) router.get(path, async (req, res) => {
      try {
        const { rows } = await pool.query(
          `SELECT * FROM ${table} WHERE user_id = $1 ORDER BY ${orderBy}`,
          [req.uid],
        );
        res.json({ items: rows });
      } catch (err) {
        fail(res, `Fetching ${label}s`, err);
      }
    });
    router.post(path, validateBody(createSchema), async (req, res) => {
      try {
        const { rows } = await insertRow(table, req.body, req.uid);
        res.status(201).json(rows[0]);
      } catch (err) {
        fail(res, `Creating ${label}`, err);
      }
    });
    router.patch(`${path}/:id`, validateBody(patchSchema), requireFields, async (req, res) => {
      try {
        const replacingImage = imageColumn && imageColumn in req.body;
        const before = replacingImage
          ? await pool.query(`SELECT "${imageColumn}" AS key FROM ${table} WHERE id = $1 AND user_id = $2`, [
              req.params.id,
              req.uid,
            ])
          : null;
        const { rows } = await updateRow(table, req.body, req.params.id, req.uid);
        if (rows.length === 0) return sendError(res, 404, "not_found", `${label} not found`);
        const oldKey = before?.rows[0]?.key;
        if (oldKey && oldKey !== rows[0][imageColumn]) await discardImage(oldKey);
        res.json(rows[0]);
      } catch (err) {
        fail(res, `Updating ${label}`, err);
      }
    });
    router.delete(`${path}/:id`, async (req, res) => {
      try {
        const { rows } = await pool.query(
          `DELETE FROM ${table} WHERE id = $1 AND user_id = $2 RETURNING ${imageColumn ? `"${imageColumn}" AS key` : "id"}`,
          [req.params.id, req.uid],
        );
        if (rows.length === 0) return sendError(res, 404, "not_found", `${label} not found`);
        if (imageColumn) await discardImage(rows[0].key);
        res.status(204).end();
      } catch (err) {
        fail(res, `Deleting ${label}`, err);
      }
    });
  };

  // Single-record-per-user resources (safety plan, wellness plan).
  const singleton = (path, table, { schema, label }) => {
    router.get(path, async (req, res) => {
      try {
        const { rows } = await pool.query(`SELECT * FROM ${table} WHERE user_id = $1`, [req.uid]);
        if (rows.length === 0) return sendError(res, 404, "not_found", `No ${label} yet`);
        res.json(rows[0]);
      } catch (err) {
        fail(res, `Fetching ${label}`, err);
      }
    });
    router.put(path, validateBody(schema), async (req, res) => {
      const columns = Object.keys(req.body);
      try {
        const { rows } = await insertRow(
          table,
          req.body,
          req.uid,
          columns.length
            ? `ON CONFLICT (user_id) DO UPDATE SET ${columns.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ")}`
            : "ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id",
        );
        res.json(rows[0]);
      } catch (err) {
        fail(res, `Saving ${label}`, err);
      }
    });
    router.delete(path, async (req, res) => {
      try {
        await pool.query(`DELETE FROM ${table} WHERE user_id = $1`, [req.uid]);
        res.status(204).end();
      } catch (err) {
        fail(res, `Deleting ${label}`, err);
      }
    });
  };

  // === PROFILE & ACCOUNT ===
  router.get("/me", async (req, res) => {
    try {
      const { rows } = await pool.query(`SELECT ${PROFILE_COLUMNS} FROM users WHERE id = $1`, [req.uid]);
      if (rows.length === 0) return sendError(res, 404, "not_found", "Profile not created yet");
      res.json(rows[0]);
    } catch (err) {
      fail(res, "Fetching profile", err);
    }
  });

  // Creates the profile on first sign-in, applying the age gate:
  //   under 13  -> no account; the Firebase login is deleted too
  //   13-17     -> pending_guardian_consent (or refused while teen sign-up is off)
  //   18+       -> active
  // Calling it again for an existing profile returns that profile (200)
  // unchanged, and never re-runs the age gate.
  router.post("/me", validateBody(v1ProfileCreateSchema), async (req, res) => {
    try {
      const existing = await pool.query(`SELECT ${PROFILE_COLUMNS} FROM users WHERE id = $1`, [req.uid]);
      if (existing.rows.length > 0) return res.json(existing.rows[0]);

      const age = ageInYears(req.body.birth_year, req.body.birth_month, new Date(now()));
      if (age < MINIMUM_AGE || (age < ADULT_AGE && !teenSignupEnabled)) {
        // Keep nothing about someone we cannot serve, including their login.
        await deleteAuthUser(req.uid);
        return age < MINIMUM_AGE
          ? sendError(res, 403, "under_minimum_age", "Safe Space is for people aged 13 and over")
          : sendError(res, 403, "teen_signup_unavailable", "Sign-up for under-18s is not open yet");
      }

      const profile = {
        ...req.body,
        account_status: age < ADULT_AGE ? "pending_guardian_consent" : "active",
      };
      const columns = Object.keys(profile);
      const inserted = await pool.query(
        `INSERT INTO users (id, email${columns.map((c) => `, "${c}"`).join("")})
         VALUES ($1, $2${columns.map((_, i) => `, $${i + 3}`).join("")})
         ON CONFLICT (id) DO NOTHING RETURNING ${PROFILE_COLUMNS}`,
        [req.uid, req.user.email ?? "", ...columns.map((c) => profile[c])],
      );
      if (inserted.rows.length > 0) return res.status(201).json(inserted.rows[0]);
      // Lost a race with a concurrent request that created it first.
      const { rows } = await pool.query(`SELECT ${PROFILE_COLUMNS} FROM users WHERE id = $1`, [req.uid]);
      res.json(rows[0]);
    } catch (err) {
      fail(res, "Creating profile", err);
    }
  });

  router.patch("/me", validateBody(v1ProfilePatchSchema), requireFields, async (req, res) => {
    const columns = Object.keys(req.body);
    try {
      const before =
        "profile_pic_key" in req.body
          ? await pool.query("SELECT profile_pic_key AS key FROM users WHERE id = $1", [req.uid])
          : null;
      const { rows } = await pool.query(
        `UPDATE users SET ${columns.map((c, i) => `"${c}" = $${i + 1}`).join(", ")}
         WHERE id = $${columns.length + 1} RETURNING ${PROFILE_COLUMNS}`,
        [...columns.map((c) => req.body[c]), req.uid],
      );
      if (rows.length === 0) return sendError(res, 404, "not_found", "Profile not created yet");
      const oldKey = before?.rows[0]?.key;
      if (oldKey && oldKey !== rows[0].profile_pic_key) await discardImage(oldKey);
      res.json(rows[0]);
    } catch (err) {
      fail(res, "Updating profile", err);
    }
  });

  // Step 1 of adding a photo: ask for a signed upload URL, PUT the file to it
  // (exact Content-Type and size, within 5 minutes), then save the returned
  // key on the log (image_key) or profile (profile_pic_key).
  router.post("/me/uploads", validateBody(uploadSchema), async (req, res) => {
    if (!images) return sendError(res, 503, "uploads_unavailable", "Image uploads are not configured");
    const { purpose, content_type: contentType, size } = req.body;
    try {
      const key = newImageKey(req.uid, purpose === "profile" ? "profile" : "logs", contentType);
      res.status(201).json({
        key,
        upload_url: await images.uploadUrl(key, contentType, size),
        method: "PUT",
        headers: { "Content-Type": contentType },
        expires_in: UPLOAD_URL_SECONDS,
      });
    } catch (err) {
      fail(res, "Creating upload", err);
    }
  });

  router.get("/me/export", account.limiter, account.exportData);
  router.delete("/me", account.limiter, account.deleteAccount);

  // Calendar days (in the user's timezone) with at least one check-in, for a
  // gentle "days you checked in" view rather than a streak. Defaults to the
  // current month; at most 62 days per request.
  router.get("/me/checkins", async (req, res) => {
    const query = parseOr400(checkinsQuery, req.query, res);
    if (query === null) return;
    try {
      const { rows: users } = await pool.query("SELECT timezone FROM users WHERE id = $1", [req.uid]);
      const timezone = users[0]?.timezone ?? DEFAULT_TIMEZONE;
      const today = localDay(new Date(now()), timezone);
      const [monthStart, monthEnd] = monthBounds(today);
      const from = query.from ?? monthStart;
      const to = query.to ?? monthEnd;
      const span = daysBetween(from, to);
      if (span < 0 || span > 61) {
        return sendError(res, 400, "validation_failed", "from must be on or before to, at most 62 days apart");
      }

      const { rows } = await pool.query(
        `SELECT DISTINCT (created_at AT TIME ZONE $2)::date::text AS day FROM logs
         WHERE user_id = $1
           AND created_at >= ($3::date)::timestamp AT TIME ZONE $2
           AND created_at < ($4::date + 1)::timestamp AT TIME ZONE $2
         ORDER BY day`,
        [req.uid, timezone, from, to],
      );
      const days = rows.map((row) => row.day);
      res.json({ timezone, from, to, days, count: days.length });
    } catch (err) {
      fail(res, "Fetching check-ins", err);
    }
  });

  // === LOGS (paginated, newest first) ===
  router.get("/me/logs", async (req, res) => {
    const query = parseOr400(pageQuery, req.query, res);
    if (query === null) return;
    let cursor = null;
    if (query.cursor) {
      cursor = decodeCursor(query.cursor);
      if (!cursor) return sendError(res, 400, "validation_failed", "Invalid cursor");
    }
    try {
      const params = [req.uid, query.limit + 1];
      let where = "user_id = $1";
      if (cursor) {
        params.push(...cursor);
        where += " AND (created_at, id) < ($3::timestamptz, $4)";
      }
      const { rows } = await pool.query(
        `SELECT *, created_at::text AS cursor_ts FROM logs WHERE ${where}
         ORDER BY created_at DESC, id DESC LIMIT $2`,
        params,
      );
      const page = rows.slice(0, query.limit);
      const hasMore = rows.length > query.limit;
      res.json({
        items: page.map(({ cursor_ts, ...log }) => log),
        next_cursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
      });
    } catch (err) {
      fail(res, "Fetching logs", err);
    }
  });

  router.get("/me/logs/:id", async (req, res) => {
    try {
      const { rows } = await pool.query("SELECT * FROM logs WHERE id = $1 AND user_id = $2", [
        req.params.id,
        req.uid,
      ]);
      if (rows.length === 0) return sendError(res, 404, "not_found", "Log not found");
      res.json(rows[0]);
    } catch (err) {
      fail(res, "Fetching log", err);
    }
  });

  collection("/me/logs", "logs", {
    createSchema: logSchema,
    patchSchema: logSchema,
    label: "Log",
    imageColumn: "image_key",
    list: false, // paginated list route above
  });
  collection("/me/alarms", "alarms", {
    createSchema: alarmSchema,
    patchSchema: alarmPatchSchema,
    label: "Alarm",
  });
  collection("/me/contacts", "emergency_contacts", {
    createSchema: contactSchema,
    patchSchema: contactPatchSchema,
    label: "Contact",
  });

  singleton("/me/safety-plan", "safety_plans", { schema: safetyPlanSchema, label: "safety plan" });
  singleton("/me/wellness-plan", "wellness_plans", { schema: wellnessPlanSchema, label: "wellness plan" });

  return router;
}

module.exports = { createV1Router };
