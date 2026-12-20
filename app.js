const express = require("express");
const cors = require("cors");
const { rateLimit } = require("express-rate-limit");
const { createAccountHandlers } = require("./account");
const { sendError } = require("./errors");
const { createLegacyRouter } = require("./routes/legacy");
const { createV1Router } = require("./routes/v1");
const { createImageMiddleware } = require("./images");
const { LOG_FIELDS } = require("./validation");

// Requests allowed per window. Counters live in each server instance's memory,
// so on Vercel (many short-lived instances) these are a speed bump against
// scripted abuse, not an exact quota.
const DEFAULT_RATE_LIMITS = {
  windowMs: 15 * 60 * 1000,
  perIp: 600, // before auth: also caps attempts with invalid tokens
  perUser: 300, // after auth, keyed by Firebase uid
  sensitivePerUser: 5, // account export / deletion, per hour
};

function createApp({
  pool,
  verifyIdToken,
  deleteAuthUser,
  deleteUserFiles,
  storageBucket,
  allowedOrigins, // array of web origins; omit to allow any (development only)
  teenSignupEnabled = false, // 13-17 sign-up stays off until clinical and legal review
  images, // R2 storage (r2.js); omit to disable image uploads and signed URLs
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
      handler: (req, res) =>
        sendError(res, 429, "rate_limited", "Too many requests, please try again later"),
    });
  const byUser = (req) => req.uid;

  app.use(limiter(limits.perIp, limits.windowMs));

  // Middleware: Firebase Auth
  const checkAuth = async (req, res, next) => {
    const token = req.headers.authorization?.split("Bearer ")[1];
    if (!token) {
      return sendError(res, 401, "missing_token", "Missing token");
    }
    try {
      const decoded = await verifyIdToken(token);
      req.user = decoded;
      req.uid = decoded.uid || decoded.user_id;
      next();
    } catch {
      sendError(res, 403, "invalid_token", "Unauthorized");
    }
  };

  app.get("/", (req, res) => {
    res.status(200).json({ message: "Welcome to the Capstone Project API!" });
  });

  // Every route below requires a valid Firebase ID token.
  app.use(checkAuth);
  app.use(limiter(limits.perUser, limits.windowMs, byUser));

  const account = {
    ...createAccountHandlers({ pool, deleteAuthUser, deleteUserFiles, storageBucket, now }),
    limiter: limiter(limits.sensitivePerUser, 60 * 60 * 1000, byUser),
  };

  // Under-18 accounts waiting for a guardian's agreement may only see and manage
  // their own profile (including export and deletion); nothing else is stored
  // until the guardian agrees. Applies to legacy routes too.
  const CONSENT_FREE_PATHS = [/^\/v1\/me$/, /^\/v1\/me\/export$/, /^\/api\/users(\/me(\/export)?)?\/?$/];
  app.use(async (req, res, next) => {
    if (CONSENT_FREE_PATHS.some((path) => path.test(req.path))) return next();
    try {
      const { rows } = await pool.query("SELECT account_status FROM users WHERE id = $1", [req.uid]);
      if (rows[0]?.account_status === "pending_guardian_consent") {
        return sendError(
          res,
          403,
          "guardian_consent_required",
          "A parent or guardian needs to agree before this can be saved",
        );
      }
      next();
    } catch (err) {
      console.error("Checking account status:", err.message);
      sendError(res, 500, "internal_error", "Internal server error");
    }
  });

  const imageMiddleware = createImageMiddleware(images);
  app.use(imageMiddleware.checkImageKeys);
  app.use(imageMiddleware.signImageUrls);

  app.use(
    "/v1",
    createV1Router({
      pool,
      account,
      deleteAuthUser,
      teenSignupEnabled,
      now,
      images,
      discardImage: imageMiddleware.discardImage,
    }),
  );
  app.use(createLegacyRouter({ pool, account, now, discardImage: imageMiddleware.discardImage }));

  app.use((req, res) => sendError(res, 404, "not_found", "Not found"));

  // Malformed or oversized JSON bodies: answer in JSON without a stack trace.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed") {
      return sendError(res, 400, "malformed_json", "Malformed JSON");
    }
    if (err.type === "entity.too.large") {
      return sendError(res, 413, "payload_too_large", "Request too large");
    }
    console.error("Unhandled error:", err.message);
    sendError(res, 500, "internal_error", "Internal server error");
  });

  return app;
}

module.exports = { createApp, LOG_FIELDS };
