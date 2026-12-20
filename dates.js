// Calendar-day helpers. Days are "YYYY-MM-DD" strings in the user's own
// timezone, so a check-in at 00:30 in Kuala Lumpur counts for that day rather
// than the previous UTC day.

const DEFAULT_TIMEZONE = "Asia/Kuala_Lumpur";

function isValidTimezone(timezone) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// The calendar day `date` falls on in `timezone`.
function localDay(date, timezone) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

const toUtcDate = (day) => new Date(`${day}T00:00:00Z`);

function addDays(day, n) {
  const date = toUtcDate(day);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

// First and last day of the month `day` is in.
function monthBounds(day) {
  const first = `${day.slice(0, 7)}-01`;
  const date = toUtcDate(first);
  date.setUTCMonth(date.getUTCMonth() + 1);
  date.setUTCDate(0); // day 0 of next month = last day of this month
  return [first, date.toISOString().slice(0, 10)];
}

// 0 = Sunday ... 6 = Saturday
const weekday = (day) => toUtcDate(day).getUTCDay();

const daysBetween = (from, to) => Math.round((toUtcDate(to) - toUtcDate(from)) / 86400000);

// Consecutive days with a check-in, ending today. A streak survives until the
// end of today, so if today has no check-in yet it is counted up to yesterday.
function currentStreak(checkInDays, today) {
  let day = checkInDays.has(today) ? today : addDays(today, -1);
  let streak = 0;
  while (checkInDays.has(day)) {
    streak += 1;
    day = addDays(day, -1);
  }
  return streak;
}

// Whole years of age, from birth month + year only. Within the birth month we
// cannot tell whether the birthday has passed, so assume it has not (younger):
// the conservative choice for the 13 and 18 thresholds.
function ageInYears(birthYear, birthMonth, now) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  return year - birthYear - (month <= birthMonth ? 1 : 0);
}

module.exports = {
  DEFAULT_TIMEZONE,
  isValidTimezone,
  localDay,
  addDays,
  weekday,
  daysBetween,
  monthBounds,
  currentStreak,
  ageInYears,
};
