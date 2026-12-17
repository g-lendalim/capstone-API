-- Up Migration

-- 1. One safety plan / wellness plan per user (the app only ever shows one).
--    Keep the newest row (highest id) and delete older duplicates.
DELETE FROM safety_plans a USING safety_plans b
  WHERE a.user_id = b.user_id AND a.id < b.id;
DELETE FROM wellness_plans a USING wellness_plans b
  WHERE a.user_id = b.user_id AND a.id < b.id;

-- 2. Replace every foreign key to users (production has inconsistent names and
--    a duplicate on logs) with one ON DELETE CASCADE key per table, so deleting
--    a user deletes all of their data.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'users'::regclass
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

ALTER TABLE logs
  ALTER COLUMN user_id SET NOT NULL,
  ADD CONSTRAINT logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE alarms
  ALTER COLUMN user_id SET NOT NULL,
  ADD CONSTRAINT alarms_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE emergency_contacts
  ALTER COLUMN user_id SET NOT NULL,
  ADD CONSTRAINT emergency_contacts_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE safety_plans
  ALTER COLUMN user_id SET NOT NULL,
  ADD CONSTRAINT safety_plans_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  ADD CONSTRAINT safety_plans_user_id_key UNIQUE (user_id);
ALTER TABLE wellness_plans
  ADD CONSTRAINT wellness_plans_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  ADD CONSTRAINT wellness_plans_user_id_key UNIQUE (user_id);

-- 3. Indexes for "all of this user's rows" lookups (the UNIQUE constraints
--    above already index safety_plans and wellness_plans).
CREATE INDEX logs_user_id_created_at_idx ON logs (user_id, created_at DESC);
CREATE INDEX alarms_user_id_idx ON alarms (user_id);
CREATE INDEX emergency_contacts_user_id_idx ON emergency_contacts (user_id);

-- 4. Store real points in time. Existing values were written by a server
--    running in UTC, so interpret them as UTC.
ALTER TABLE users ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC';
ALTER TABLE logs ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC';
ALTER TABLE alarms ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC';
ALTER TABLE safety_plans ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC';
ALTER TABLE wellness_plans ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC';
ALTER TABLE emergency_contacts ADD COLUMN created_at timestamptz DEFAULT CURRENT_TIMESTAMP;
-- reminder holds ISO strings such as 2025-05-29T06:00:00.000Z
ALTER TABLE alarms ALTER COLUMN reminder TYPE timestamptz USING NULLIF(reminder, '')::timestamptz;

-- 5. 0-10 scales stored as text become integers with the same range check
--    that mood and energy_level already have.
ALTER TABLE logs
  ALTER COLUMN anxiety_level TYPE integer USING NULLIF(anxiety_level, '')::integer,
  ALTER COLUMN irritability_level TYPE integer USING NULLIF(irritability_level, '')::integer,
  ALTER COLUMN stress_level TYPE integer USING NULLIF(stress_level, '')::integer,
  ALTER COLUMN sleep_quality TYPE integer USING NULLIF(sleep_quality, '')::integer,
  ADD CONSTRAINT logs_anxiety_level_check CHECK (anxiety_level BETWEEN 0 AND 10),
  ADD CONSTRAINT logs_irritability_level_check CHECK (irritability_level BETWEEN 0 AND 10),
  ADD CONSTRAINT logs_stress_level_check CHECK (stress_level BETWEEN 0 AND 10),
  ADD CONSTRAINT logs_sleep_quality_check CHECK (sleep_quality BETWEEN 0 AND 10);

-- Down Migration

-- Restores the column types, nullability and non-cascading keys. Deleted
-- duplicate plans are not restored.
ALTER TABLE logs
  DROP CONSTRAINT logs_anxiety_level_check,
  DROP CONSTRAINT logs_irritability_level_check,
  DROP CONSTRAINT logs_stress_level_check,
  DROP CONSTRAINT logs_sleep_quality_check,
  ALTER COLUMN anxiety_level TYPE text,
  ALTER COLUMN irritability_level TYPE text,
  ALTER COLUMN stress_level TYPE text,
  ALTER COLUMN sleep_quality TYPE text;

ALTER TABLE alarms ALTER COLUMN reminder TYPE text
  USING to_char(reminder AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
ALTER TABLE emergency_contacts DROP COLUMN created_at;
ALTER TABLE users ALTER COLUMN created_at TYPE timestamp USING created_at AT TIME ZONE 'UTC';
ALTER TABLE logs ALTER COLUMN created_at TYPE timestamp USING created_at AT TIME ZONE 'UTC';
ALTER TABLE alarms ALTER COLUMN created_at TYPE timestamp USING created_at AT TIME ZONE 'UTC';
ALTER TABLE safety_plans ALTER COLUMN created_at TYPE timestamp USING created_at AT TIME ZONE 'UTC';
ALTER TABLE wellness_plans ALTER COLUMN created_at TYPE timestamp USING created_at AT TIME ZONE 'UTC';

DROP INDEX logs_user_id_created_at_idx;
DROP INDEX alarms_user_id_idx;
DROP INDEX emergency_contacts_user_id_idx;

ALTER TABLE wellness_plans
  DROP CONSTRAINT wellness_plans_user_id_key,
  DROP CONSTRAINT wellness_plans_user_id_fkey,
  ADD CONSTRAINT wellness_plans_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id);
ALTER TABLE safety_plans
  DROP CONSTRAINT safety_plans_user_id_key,
  DROP CONSTRAINT safety_plans_user_id_fkey,
  ALTER COLUMN user_id DROP NOT NULL,
  ADD CONSTRAINT safety_plans_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id);
ALTER TABLE emergency_contacts
  DROP CONSTRAINT emergency_contacts_user_id_fkey,
  ALTER COLUMN user_id DROP NOT NULL,
  ADD CONSTRAINT emergency_contacts_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id);
ALTER TABLE alarms
  DROP CONSTRAINT alarms_user_id_fkey,
  ALTER COLUMN user_id DROP NOT NULL,
  ADD CONSTRAINT alarms_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id);
ALTER TABLE logs
  DROP CONSTRAINT logs_user_id_fkey,
  ALTER COLUMN user_id DROP NOT NULL,
  ADD CONSTRAINT logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id);
