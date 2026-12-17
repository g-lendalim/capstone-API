const { test } = require("node:test");
const assert = require("node:assert/strict");
const { storagePathFromUrl, createFirebaseFileDeleter } = require("../storage");

const BUCKET = "demo.firebasestorage.app";

test("extracts the object path from a download URL", () => {
  const url = `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/logs%2Fmy%20photo.jpg?alt=media&token=abc`;
  assert.equal(storagePathFromUrl(url, BUCKET), "logs/my photo.jpg");
});

test("rejects other buckets and non-storage URLs", () => {
  const other = "https://firebasestorage.googleapis.com/v0/b/other/o/logs%2Fa.jpg?alt=media";
  assert.equal(storagePathFromUrl(other, BUCKET), null);
  assert.equal(storagePathFromUrl("https://example.com/a.jpg", BUCKET), null);
  assert.equal(storagePathFromUrl("not a url", BUCKET), null);
  assert.equal(storagePathFromUrl("", BUCKET), null);
});

test("deleter clears the user's folder and each given file", async () => {
  const calls = [];
  const bucket = {
    deleteFiles: async (opts) => calls.push(["prefix", opts.prefix]),
    file: (path) => ({ delete: async (opts) => calls.push(["file", path, opts.ignoreNotFound]) }),
  };
  await createFirebaseFileDeleter(bucket)("alice", ["logs/a.jpg", "logs/b.jpg"]);
  assert.deepEqual(calls, [
    ["prefix", "users/alice/"],
    ["file", "logs/a.jpg", true],
    ["file", "logs/b.jpg", true],
  ]);
});
