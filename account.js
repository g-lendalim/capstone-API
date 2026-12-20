const { storagePathFromUrl } = require("./storage");
const { sendError, dbFail: fail } = require("./errors");

// Deleting an account needs a sign-in from the last few minutes, so a stolen
// (still valid, up to 1 hour old) ID token cannot be used to wipe someone's data.
const RECENT_LOGIN_SECONDS = 5 * 60;

// Export and deletion handlers, shared by the legacy and /v1 routes.
function createAccountHandlers({ pool, deleteAuthUser, deleteUserFiles, storageBucket, now }) {
  // Everything stored about the signed-in user, as a downloadable JSON file.
  const exportData = async (req, res) => {
    const rowsFor = (sql) => pool.query(sql, [req.uid]).then((result) => result.rows);
    try {
      const [profile] = await rowsFor(
        "SELECT id, email, name, gender, age, profile_pic_url, location, birth_year, birth_month, account_status, timezone, created_at FROM users WHERE id = $1",
      );
      if (!profile) {
        return sendError(res, 404, "not_found", "User not found");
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
  };

  // Permanently delete the signed-in user: uploaded images, every database row
  // (child tables cascade from users), then the Firebase Auth account. Each step
  // is idempotent, so the client can simply retry after a failure.
  const deleteAccount = async (req, res) => {
    const authTime = req.user.auth_time;
    if (!authTime || now() / 1000 - authTime > RECENT_LOGIN_SECONDS) {
      return sendError(res, 401, "reauth_required", "Please sign in again before deleting your account");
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
  };

  return { exportData, deleteAccount };
}

module.exports = { createAccountHandlers };
