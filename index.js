require("dotenv").config();
const { Pool } = require("pg");
const admin = require("firebase-admin");
const { createApp } = require("./app");

// PostgreSQL
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    clientId: process.env.FIREBASE_CLIENT_ID,
    privateKeyId: process.env.FIREBASE_PRIVATE_KEY_ID,
    clientX509CertUrl: process.env.FIREBASE_CLIENT_X509_CERT_URL,
  }),
});

const app = createApp({
  pool,
  verifyIdToken: (token) => admin.auth().verifyIdToken(token),
});

app.listen(3000, () => {
  console.log("App is listening on port 3000");
});

module.exports = app;
