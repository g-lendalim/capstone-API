-- Up Migration

-- Age gate and guardian consent (13-17 need a guardian's agreement), and the
-- user's timezone so check-ins are counted on their local calendar day.
-- Birth month + year only (not full date of birth): enough to apply the
-- 13 / 18 thresholds while collecting as little as possible.
ALTER TABLE users
  ADD COLUMN birth_year smallint CHECK (birth_year BETWEEN 1900 AND 2100),
  ADD COLUMN birth_month smallint CHECK (birth_month BETWEEN 1 AND 12),
  ADD COLUMN account_status text NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'pending_guardian_consent')),
  ADD COLUMN timezone text NOT NULL DEFAULT 'Asia/Kuala_Lumpur';

-- Down Migration

ALTER TABLE users
  DROP COLUMN timezone,
  DROP COLUMN account_status,
  DROP COLUMN birth_month,
  DROP COLUMN birth_year;
