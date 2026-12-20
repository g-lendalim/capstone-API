# Safe Space API

Backend for Safe Space, a mental wellbeing app: mood check-ins, journal, reminders,
safety and wellness plans, and support contacts.

Express 5 on Vercel, Postgres on Neon, Firebase Auth for sign-in, Cloudflare R2 for
private image storage.

## Run locally

Requires Node 22 and Docker (for a local database).

```bash
npm install
cp .env.example .env            # then fill in the values

# Local Postgres for development and tests
docker run -d --name safespace-pg -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=safespace -p 54329:5432 postgres:17

DATABASE_URL=postgres://postgres:postgres@localhost:54329/safespace npm run migrate up
node index.js                    # http://localhost:3000
```

## Tests

```bash
npm test          # unit tests; database tests are skipped
npm run test:db   # everything, against the local Docker database
```

GitHub Actions runs the full suite, including database tests against a throwaway
Postgres, on every push.

## Database migrations

Schema changes live in `migrations/` as plain SQL with `-- Up Migration` and
`-- Down Migration` sections, applied in order by
[node-pg-migrate](https://salsita.github.io/node-pg-migrate/), which records what
has run in the `pgmigrations` table.

```bash
npx node-pg-migrate create my-change -j sql   # new migration file
npm run migrate up                            # apply pending (uses DATABASE_URL)
npm run migrate down                          # undo the most recent
```

**Deploy order:** run `npm run migrate up` against production *before* deploying
code that depends on it. Migrations are written to be additive so the
currently-deployed code keeps working while they run.

## API

New clients use `/v1`. Every route acts on the signed-in user and needs
`Authorization: Bearer <Firebase ID token>`.

| Route | |
|---|---|
| `GET` `POST` `PATCH /v1/me` | Profile. `POST` creates it on first sign-in and applies the age gate (needs `birth_year`, `birth_month`) |
| `GET /v1/me/export` | All the user's data as a JSON download |
| `DELETE /v1/me` | Delete the account, data, images and login (needs a sign-in within 5 minutes) |
| `GET /v1/me/logs?limit=&cursor=` | Check-ins, newest first, paginated (`next_cursor`) |
| `POST /v1/me/logs`, `GET` `PATCH` `DELETE /v1/me/logs/:id` | One check-in |
| `GET /v1/me/checkins?from=&to=` | Days with a check-in, in the user's timezone |
| `/v1/me/alarms`, `/v1/me/contacts` | List, create, `PATCH`, delete |
| `GET` `PUT` `DELETE /v1/me/safety-plan`, `/v1/me/wellness-plan` | One per user; `PUT` creates or updates |
| `POST /v1/me/uploads` | Signed URL to upload an image; save the returned `key` as `image_key` / `profile_pic_key` |

Errors are always `{ "error": "message", "code": "machine_code" }`, plus `fields`
for validation errors. Clients should branch on `code`.

The routes outside `/v1` exist only for the original web app and will be removed
once it is retired.

## Age and guardian consent

Under 13: no account. 13-17: the account waits for a parent or guardian's agreement
(`account_status = pending_guardian_consent`) and can store nothing until then.
Teen sign-up is off unless `TEEN_SIGNUP_ENABLED=true`, pending clinical and legal
review.

## Security notes

- Every data route checks the Firebase token and only touches the caller's rows.
- Input is validated with zod; unknown fields are dropped.
- Rate limits per IP and per user; stricter for export and deletion.
- Images are private in R2: uploads and views use signed URLs valid for minutes.
- Never commit `.env`. The R2 token should be scoped to the one bucket.
