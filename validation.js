const { z } = require("zod");
const { sendError } = require("./errors");
const { isValidTimezone } = require("./dates");
const { IMAGE_TYPES, MAX_IMAGE_BYTES } = require("./r2");

// The web app sends "" for empty inputs and numbers from <input type="number">
// as strings, so number fields accept "" (stored as NULL) and numeric strings.
const toNumber = (value) => {
  if (value === "") return null;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return value;
};
const int = (min, max) => z.preprocess(toNumber, z.number().int().min(min).max(max).nullable()).optional();
const decimal = (min, max) => z.preprocess(toNumber, z.number().min(min).max(max).nullable()).optional();
const text = (max) => z.string().max(max).nullable().optional();
const bool = () => z.boolean().nullable().optional();
const httpsUrl = () =>
  z.string().max(2048).regex(/^(https:\/\/\S+)?$/, "Must be an https URL").nullable().optional();
const list = (maxItems, maxLength) => z.array(z.string().max(maxLength)).max(maxItems).nullable().optional();

// An R2 object key from POST /v1/me/uploads. Ownership is checked per request
// in app.js, since it depends on the signed-in user.
const imageKey = () => z.string().max(200).nullable().optional();

const scale = () => int(0, 10);
const level = () =>
  z.preprocess(
    (value) => (value === "" ? null : value),
    z.enum(["none", "low", "medium", "high", "light", "moderate", "intense"]).nullable(),
  ).optional();

const logSchema = z.object({
  mood: scale(),
  energy_level: scale(),
  sleep_hours: decimal(0, 24),
  sleep_quality: scale(),
  night_awakenings: int(0, 50),
  medication_taken: bool(),
  journal: text(10000),
  anxiety_level: scale(),
  irritability_level: scale(),
  stress_level: scale(),
  cognitive_clarity: bool(),
  negative_thoughts: bool(),
  intrusive_thoughts: bool(),
  intrusive_thoughts_description: text(2000),
  social_interaction_level: level(),
  physical_activity_level: level(),
  screen_time_minutes: int(0, 1440),
  substance_use: bool(),
  medication_details: text(2000),
  gratitude_entry: text(2000),
  psychotic_symptoms: bool(),
  image_url: httpsUrl(),
  image_key: imageKey(),
});

// Columns a client may write on a log. Anything else in the body (id, user_id,
// created_at, ...) is stripped by the schema and never reaches the SQL text.
const LOG_FIELDS = Object.keys(logSchema.shape);

const profileSchema = z.object({
  name: text(100),
  gender: text(50),
  age: int(0, 120),
  profile_pic_url: httpsUrl(),
  profile_pic_key: imageKey(),
  location: text(100),
});

const timezone = () =>
  z.string().max(64).refine(isValidTimezone, "Must be an IANA timezone, e.g. Asia/Kuala_Lumpur").optional();

// /v1 profile. Age comes from birth month + year (asked once at sign-up and not
// editable afterwards, so the age gate cannot be undone by a later edit).
const v1ProfileFields = profileSchema.omit({ age: true }).extend({ timezone: timezone() });
const v1ProfileCreateSchema = v1ProfileFields.extend({
  birth_year: z.preprocess(toNumber, z.number().int().min(1900).max(2100)),
  birth_month: z.preprocess(toNumber, z.number().int().min(1).max(12)),
});
const v1ProfilePatchSchema = v1ProfileFields;

const dayString = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD");
const checkinsQuery = z.object({ from: dayString().optional(), to: dayString().optional() });

const blankToNull = (schema) => z.preprocess((value) => (value === "" ? null : value), schema).optional();

const alarmFields = z.object({
  type: z.enum(["Morning", "Bedtime", "Therapy", "Medication"]),
  time: blankToNull(z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, "Must be HH:MM").nullable()),
  label: text(100),
  checklist: list(20, 200),
  sound_url: blankToNull(httpsUrl()),
  // A date (YYYY-MM-DD), or the ISO timestamp the API itself returns for dates.
  date: blankToNull(z.string().regex(/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/, "Must be a date").nullable()),
  reminder: blankToNull(z.iso.datetime().nullable()),
  isEnabled: z.boolean().optional(),
});
// Creating or replacing an alarm: enabled unless the client says otherwise.
const alarmSchema = alarmFields.extend({ isEnabled: z.boolean().optional().default(true) });
// PATCH: any subset of fields, e.g. { "isEnabled": false } to switch one off.
const alarmPatchSchema = alarmFields.partial();

const contactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  phone: z.string().trim().regex(/^[0-9+()\-\s]{3,30}$/, "Must be a phone number"),
});

const safetyPlanSchema = z.object({
  warning_signs: list(30, 500),
  coping_strategies: list(30, 500),
  safe_places: list(30, 500),
  reasons_for_living: list(30, 500),
});

const wellnessPlanSchema = z.object({
  items: z.array(z.string().max(200)).max(50),
});

const contactPatchSchema = contactSchema.partial();

const wellnessItemQuery = z.object({
  label: z.string().min(1).max(200),
});

const uploadSchema = z.object({
  purpose: z.enum(["log", "profile"]),
  content_type: z.enum(Object.keys(IMAGE_TYPES)),
  size: z.number().int().min(1).max(MAX_IMAGE_BYTES),
});

const pageQuery = z.object({
  limit: z.preprocess(toNumber, z.number().int().min(1).max(100)).optional().default(20),
  cursor: z.string().max(200).optional(),
});

// Replaces req.body (or returns req.query's parsed copy) with the validated,
// unknown-key-stripped data, or answers 400 with the failing fields.
const parseOr400 = (schema, input, res) => {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  sendError(res, 400, "validation_failed", "Invalid request", {
    fields: result.error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    })),
  });
  return null;
};

const validateBody = (schema) => (req, res, next) => {
  const data = parseOr400(schema, req.body, res);
  if (data === null) return;
  req.body = data;
  next();
};

module.exports = {
  LOG_FIELDS,
  logSchema,
  profileSchema,
  alarmSchema,
  alarmPatchSchema,
  contactSchema,
  contactPatchSchema,
  safetyPlanSchema,
  wellnessPlanSchema,
  wellnessItemQuery,
  pageQuery,
  uploadSchema,
  v1ProfileCreateSchema,
  v1ProfilePatchSchema,
  checkinsQuery,
  validateBody,
  parseOr400,
};
