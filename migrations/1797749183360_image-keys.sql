-- Up Migration

-- Images move from public Firebase download URLs to a private Cloudflare R2
-- bucket. Rows store the object key (e.g. users/<uid>/logs/<uuid>.jpg); the API
-- turns it into a short-lived signed URL when returning the row. The old
-- *_url columns stay until every image has been migrated and the web app has
-- stopped writing them.
ALTER TABLE logs ADD COLUMN image_key text;
ALTER TABLE users ADD COLUMN profile_pic_key text;

-- Down Migration

ALTER TABLE users DROP COLUMN profile_pic_key;
ALTER TABLE logs DROP COLUMN image_key;
