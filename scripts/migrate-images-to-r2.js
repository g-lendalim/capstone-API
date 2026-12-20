// One-off: copy images referenced by Firebase download URLs into the private R2
// bucket and point the rows at the new keys.
//
//   node scripts/migrate-images-to-r2.js           # dry run: report only
//   node scripts/migrate-images-to-r2.js --apply   # copy and update rows
//   ... --apply --clear-unreachable                 # also clear links to files
//                                                     that cannot be fetched
//
// Uses DATABASE_URL, FIREBASE_* and R2_* from .env. Safe to re-run: rows that
// already have a key are skipped. Firebase originals are left in place; delete
// them from the Firebase console once the app shows the migrated images.
require("dotenv").config({ quiet: true });
const { Pool } = require("pg");
const { initializeApp, cert } = require("firebase-admin/app");
const { getStorage } = require("firebase-admin/storage");
const { storagePathFromUrl } = require("../storage");
const { createR2Storage, newImageKey, IMAGE_TYPES } = require("../r2");

const apply = process.argv.includes("--apply");
const clearUnreachable = process.argv.includes("--clear-unreachable");
const env = process.env;
const storageBucket = env.FIREBASE_STORAGE_BUCKET || `${env.FIREBASE_PROJECT_ID}.firebasestorage.app`;

// Rows to migrate: [table, url column, key column, R2 folder, row id column].
const SOURCES = [
  ["logs", "image_url", "image_key", "logs", "id"],
  ["users", "profile_pic_url", "profile_pic_key", "profile", "id"],
];

async function main() {
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    ssl: env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
  });
  initializeApp({
    credential: cert({
      projectId: env.FIREBASE_PROJECT_ID,
      clientEmail: env.FIREBASE_CLIENT_EMAIL,
      privateKey: env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n"),
    }),
    storageBucket,
  });
  const firebase = getStorage().bucket();
  const r2 = createR2Storage({
    accountId: env.R2_ACCOUNT_ID,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    bucket: env.R2_BUCKET,
  });

  console.log(apply ? "APPLYING changes\n" : "DRY RUN (pass --apply to copy files and update rows)\n");
  const totals = { migrated: 0, skipped: 0, cleared: 0 };

  for (const [table, urlColumn, keyColumn, folder, idColumn] of SOURCES) {
    const userColumn = table === "users" ? "id" : "user_id";
    const { rows } = await pool.query(
      `SELECT ${idColumn} AS row_id, ${userColumn} AS uid, ${urlColumn} AS url FROM ${table}
       WHERE ${urlColumn} <> '' AND ${keyColumn} IS NULL ORDER BY ${idColumn}`,
    );
    for (const row of rows) {
      const label = `${table} ${row.row_id}`;
      const skip = async (reason, unreachable = false) => {
        if (unreachable && clearUnreachable) {
          totals.cleared += 1;
          console.log(`${apply ? "CLEAR" : "WOULD CLEAR"}  ${label}: ${reason}`);
          if (apply) {
            await pool.query(`UPDATE ${table} SET ${urlColumn} = NULL WHERE ${idColumn} = $1`, [row.row_id]);
          }
          return;
        }
        totals.skipped += 1;
        console.log(`SKIP  ${label}: ${reason}`);
      };

      const path = storagePathFromUrl(row.url, storageBucket);
      if (!path) {
        await skip("not a file in this project's Firebase bucket");
        continue;
      }
      const file = firebase.file(path);
      let metadata;
      try {
        const [exists] = await file.exists();
        if (!exists) {
          await skip(`${path} no longer exists in Firebase`, true);
          continue;
        }
        [metadata] = await file.getMetadata();
      } catch (err) {
        await skip(`${path} cannot be read from Firebase (${err.message})`, true);
        continue;
      }
      const contentType = metadata.contentType;
      if (!IMAGE_TYPES[contentType]) {
        await skip(`${path} has unsupported type ${contentType}`);
        continue;
      }

      const key = newImageKey(row.uid, folder, contentType);
      console.log(`${apply ? "COPY" : "WOULD COPY"}  ${label}: ${path} (${contentType}, ${metadata.size} bytes) -> ${key}`);
      totals.migrated += 1;
      if (!apply) continue;

      const [contents] = await file.download();
      await r2.putObject(key, contents, contentType);
      await pool.query(
        `UPDATE ${table} SET ${keyColumn} = $1, ${urlColumn} = NULL WHERE ${idColumn} = $2 AND ${keyColumn} IS NULL`,
        [key, row.row_id],
      );
    }
  }

  console.log(
    `\n${apply ? "Migrated" : "Would migrate"} ${totals.migrated}, cleared ${totals.cleared}, skipped ${totals.skipped}.`,
  );
  await pool.end();
}

main().catch((err) => {
  console.error("Failed:", err.message);
  process.exit(1);
});
