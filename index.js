require("dotenv").config();
const { Pool } = require("pg");
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getStorage } = require("firebase-admin/storage");
const { createApp } = require("./app");
const { createFirebaseFileDeleter } = require("./storage");
const { createR2Storage } = require("./r2");

const storageBucket =
  process.env.FIREBASE_STORAGE_BUCKET || `${process.env.FIREBASE_PROJECT_ID}.firebasestorage.app`;

// PostgreSQL
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

initializeApp({
  credential: cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    clientId: process.env.FIREBASE_CLIENT_ID,
    privateKeyId: process.env.FIREBASE_PRIVATE_KEY_ID,
    clientX509CertUrl: process.env.FIREBASE_CLIENT_X509_CERT_URL,
  }),
  storageBucket,
});

// Cloudflare R2 for images. Without these variables uploads are disabled.
const images = process.env.R2_ACCOUNT_ID
  ? createR2Storage({
      accountId: process.env.R2_ACCOUNT_ID,
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      bucket: process.env.R2_BUCKET,
    })
  : undefined;
const deleteFirebaseFiles = createFirebaseFileDeleter(getStorage().bucket());

const app = createApp({
  pool,
  verifyIdToken: (token) => getAuth().verifyIdToken(token),
  deleteAuthUser: async (uid) => {
    try {
      await getAuth().deleteUser(uid);
    } catch (err) {
      // Already deleted (e.g. a retried request) counts as success.
      if (err.code !== "auth/user-not-found") throw err;
    }
  },
  // Old Firebase Storage files (until migrated) and the user's R2 folder.
  // Firebase is best effort: its bucket is unreachable while the Firebase
  // project has no active billing account, and that must not block account
  // deletion. R2 holds the images from now on, so it must succeed.
  deleteUserFiles: async (uid, firebasePaths) => {
    try {
      await deleteFirebaseFiles(uid, firebasePaths);
    } catch (err) {
      console.error("Deleting legacy Firebase files (continuing):", err.message);
    }
    if (images) await images.deletePrefix(`users/${uid}/`);
  },
  images,
  storageBucket,
  // Comma-separated, e.g. "https://safe-space.vercel.app,http://localhost:5173".
  // Unset allows any origin, which is only appropriate for local development.
  allowedOrigins: process.env.ALLOWED_ORIGINS?.split(",").map((origin) => origin.trim()),
  // Off unless explicitly "true"; turn on only after clinician and lawyer review.
  teenSignupEnabled: process.env.TEEN_SIGNUP_ENABLED === "true",
});

app.listen(3000, () => {
  console.log("App is listening on port 3000");
});

module.exports = app;
