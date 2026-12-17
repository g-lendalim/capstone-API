-- Up Migration

-- Snapshot of the production schema as it existed before migrations were
-- introduced (read from Neon on 2026-12-13). Every statement is IF NOT EXISTS,
-- so on production this is a no-op and on a fresh database it recreates the
-- original schema. Later migrations change it from here.

CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  email text NOT NULL,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP,
  name text,
  gender text,
  age integer,
  profile_pic_url text,
  location text
);

CREATE TABLE IF NOT EXISTS logs (
  id serial PRIMARY KEY,
  user_id text REFERENCES users(id),
  mood integer CHECK (mood >= 0 AND mood <= 10),
  energy_level integer CHECK (energy_level >= 0 AND energy_level <= 10),
  sleep_hours numeric,
  sleep_quality text,
  night_awakenings integer,
  medication_taken boolean,
  journal text,
  anxiety_level text,
  irritability_level text,
  stress_level text,
  cognitive_clarity boolean,
  negative_thoughts boolean,
  intrusive_thoughts boolean,
  intrusive_thoughts_description text,
  social_interaction_level text,
  physical_activity_level text,
  screen_time_minutes integer,
  substance_use boolean,
  medication_details text,
  gratitude_entry text,
  psychotic_symptoms boolean,
  image_url text,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP,
  type varchar DEFAULT 'log'
);

CREATE TABLE IF NOT EXISTS alarms (
  id serial PRIMARY KEY,
  user_id text REFERENCES users(id),
  type text,
  time time,
  label text,
  checklist text[],
  created_at timestamp DEFAULT CURRENT_TIMESTAMP,
  sound_url text,
  date date,
  reminder text,
  "isEnabled" boolean DEFAULT true
);

CREATE TABLE IF NOT EXISTS emergency_contacts (
  id serial PRIMARY KEY,
  user_id text REFERENCES users(id),
  name text NOT NULL,
  phone text NOT NULL
);

CREATE TABLE IF NOT EXISTS safety_plans (
  id serial PRIMARY KEY,
  user_id text REFERENCES users(id),
  warning_signs text[],
  coping_strategies text[],
  safe_places text[],
  reasons_for_living text[],
  created_at timestamp DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS wellness_plans (
  id serial PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  items text[] DEFAULT '{}',
  created_at timestamp DEFAULT CURRENT_TIMESTAMP
);

-- Down Migration

-- Deliberately not reversible: rolling back the baseline would drop every
-- table (and all data) on production.
DO $$ BEGIN RAISE EXCEPTION 'The baseline migration cannot be rolled back'; END $$;
