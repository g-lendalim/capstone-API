// Firebase Storage helpers used for account deletion. Images move to
// Cloudflare R2 in a later milestone; only this file should need to change.

// Download URLs look like
// https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<url-encoded path>?alt=media&token=...
// Returns the object path, or null if the URL is not an object in `bucketName`.
function storagePathFromUrl(url, bucketName) {
  try {
    const match = new URL(url).pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
    if (!match || match[1] !== bucketName) return null;
    return decodeURIComponent(match[2]);
  } catch {
    return null;
  }
}

// Deletes everything under users/<uid>/ (profile pictures) plus the given
// object paths (journal images, which the web app stored under a shared logs/
// folder). Missing files are ignored so a retried deletion succeeds.
function createFirebaseFileDeleter(bucket) {
  return async (uid, paths) => {
    await bucket.deleteFiles({ prefix: `users/${uid}/` });
    await Promise.all(paths.map((path) => bucket.file(path).delete({ ignoreNotFound: true })));
  };
}

module.exports = { storagePathFromUrl, createFirebaseFileDeleter };
