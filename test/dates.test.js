const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  isValidTimezone,
  localDay,
  addDays,
  weekday,
  daysBetween,
  monthBounds,
  currentStreak,
  ageInYears,
} = require("../dates");

test("local day follows the user's timezone, not UTC", () => {
  const halfPastMidnightInKL = new Date("2026-12-19T16:30:00Z");
  assert.equal(localDay(halfPastMidnightInKL, "Asia/Kuala_Lumpur"), "2026-12-20");
  assert.equal(localDay(halfPastMidnightInKL, "UTC"), "2026-12-19");
});

test("timezone validation", () => {
  assert.ok(isValidTimezone("Asia/Kuala_Lumpur"));
  assert.ok(!isValidTimezone("Mars/Olympus_Mons"));
});

test("day arithmetic across months, years and leap days", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2028-03-01", -1), "2028-02-29");
  assert.equal(weekday("2026-12-20"), 0); // Sunday
  assert.equal(daysBetween("2026-12-01", "2026-12-31"), 30);
  assert.deepEqual(monthBounds("2028-02-10"), ["2028-02-01", "2028-02-29"]);
  assert.deepEqual(monthBounds("2026-12-20"), ["2026-12-01", "2026-12-31"]);
});

test("streak counts today once (old version double-counted it)", () => {
  const days = new Set(["2026-12-18", "2026-12-19", "2026-12-20"]);
  assert.equal(currentStreak(days, "2026-12-20"), 3);
});

test("streak survives until today ends, and breaks on a missed day", () => {
  const days = new Set(["2026-12-18", "2026-12-19"]);
  assert.equal(currentStreak(days, "2026-12-20"), 2, "no check-in yet today");
  assert.equal(currentStreak(days, "2026-12-21"), 0, "missed yesterday");
  assert.equal(currentStreak(new Set(), "2026-12-20"), 0);
});

test("age from birth month and year is conservative within the birth month", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  assert.equal(ageInYears(2013, 11, now), 13, "birthday last month");
  assert.equal(ageInYears(2013, 12, now), 12, "birthday this month: assume not yet");
  assert.equal(ageInYears(2008, 11, now), 18);
  assert.equal(ageInYears(2008, 12, now), 17);
});
