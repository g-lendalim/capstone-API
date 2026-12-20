const { isOwnImageKey } = require("./r2");
const { sendError } = require("./errors");

// Which body field holds which kind of image, and where its signed URL goes.
const IMAGE_FIELDS = [
  { key: "image_key", url: "image_url", folder: "logs" },
  { key: "profile_pic_key", url: "profile_pic_url", folder: "profile" },
];

function createImageMiddleware(images) {
  // Rejects image keys outside the caller's own folder, and drops signed R2
  // URLs the web app echoes back on edit (they expire; the key is what's kept).
  const checkImageKeys = (req, res, next) => {
    const body = req.body;
    if (!body || typeof body !== "object") return next();
    for (const field of IMAGE_FIELDS) {
      const key = body[field.key];
      if (key != null && !isOwnImageKey(req.uid, key, field.folder)) {
        return sendError(res, 400, "validation_failed", "Invalid request", {
          fields: [{ field: field.key, message: "Not one of your uploaded images" }],
        });
      }
      const url = body[field.url];
      if (images && typeof url === "string" && url.includes(images.endpointHost)) {
        delete body[field.url];
      }
    }
    next();
  };

  // Every JSON response: rows with an image key get a fresh view URL that
  // expires after a few minutes. Covers single rows, lists and exports.
  const signImageUrls = (req, res, next) => {
    if (!images) return next();
    const sendJson = res.json.bind(res);
    const sign = async (value, depth) => {
      if (depth > 3 || value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {
        await Promise.all(value.map((item) => sign(item, depth + 1)));
        return;
      }
      for (const field of IMAGE_FIELDS) {
        if (typeof value[field.key] === "string" && value[field.key]) {
          value[field.url] = await images.viewUrl(value[field.key]);
        }
      }
      await Promise.all(Object.values(value).map((child) => sign(child, depth + 1)));
    };
    res.json = (body) => {
      sign(body, 0).then(
        () => sendJson(body),
        (err) => {
          console.error("Signing image URLs:", err.message);
          res.json = sendJson;
          sendError(res, 500, "internal_error", "Internal server error");
        },
      );
      return res;
    };
    next();
  };

  // Best effort: a leftover object is a storage cost, not a correctness problem.
  const discardImage = async (key) => {
    if (!images || !key) return;
    try {
      await images.deleteObject(key);
    } catch (err) {
      console.error("Deleting image:", err.message);
    }
  };

  return { checkImageKeys, signImageUrls, discardImage };
}

module.exports = { createImageMiddleware };
