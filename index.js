require("dotenv").config();
const { Pool } = require("pg");
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getStorage } = require("firebase-admin/storage");
const { createApp } = require("./app");
const { createFirebaseFileDeleter } = require("./storage");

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
  deleteUserFiles: createFirebaseFileDeleter(getStorage().bucket()),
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
