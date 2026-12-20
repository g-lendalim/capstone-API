const crypto = require("node:crypto");
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

// Images live in a private Cloudflare R2 bucket. Clients never get credentials:
// the API hands out short-lived signed URLs to upload (PUT) or view (GET) one
// object, after checking the object belongs to the signed-in user.

const IMAGE_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const UPLOAD_URL_SECONDS = 5 * 60;
const VIEW_URL_SECONDS = 10 * 60;

// users/<uid>/<logs|profile>/<uuid>.<ext>
const KEY_PATTERN = /^users\/([^/]+)\/(logs|profile)\/[0-9a-f-]{36}\.(jpg|png|webp|heic)$/;

function newImageKey(uid, folder, contentType) {
  return `users/${uid}/${folder}/${crypto.randomUUID()}.${IMAGE_TYPES[contentType]}`;
}

// True only for a key in this user's own folder of the expected kind, so a
// client cannot attach (and then get a view URL for) someone else's image.
function isOwnImageKey(uid, key, folder) {
  const match = KEY_PATTERN.exec(key);
  return Boolean(match) && match[1] === uid && match[2] === folder;
}

function createR2Storage({ accountId, accessKeyId, secretAccessKey, bucket }) {
  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const s3 = new S3Client({
    region: "auto",
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
    // R2 does not support the SDK's default extra checksums on every request.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  return {
    endpointHost: new URL(endpoint).host,

    // The signature covers Content-Type and Content-Length, so the upload must
    // be exactly the declared type and size (which the API has capped).
    uploadUrl: (key, contentType, size) =>
      getSignedUrl(
        s3,
        new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType, ContentLength: size }),
        { expiresIn: UPLOAD_URL_SECONDS, signableHeaders: new Set(["content-type", "content-length"]) },
      ),

    viewUrl: (key) =>
      getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: VIEW_URL_SECONDS }),

    putObject: (key, body, contentType) =>
      s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType })),

    deleteObject: (key) => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),

    // Deletes every object under a prefix, e.g. users/<uid>/ on account deletion.
    deletePrefix: async (prefix) => {
      let continuationToken;
      do {
        const page = await s3.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken }),
        );
        const objects = (page.Contents ?? []).map(({ Key }) => ({ Key }));
        if (objects.length > 0) {
          await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }));
        }
        continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (continuationToken);
    },
  };
}

module.exports = {
  IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  UPLOAD_URL_SECONDS,
  newImageKey,
  isOwnImageKey,
  createR2Storage,
};
