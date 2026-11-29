import test from "node:test";
import assert from "node:assert/strict";
import { findApprovedConflict, intervalsOverlap, toMinutes } from "../src/booking-core.js";

test("parses HH:MM", () => {
  assert.equal(toMinutes("09:30"), 570);
});

test("rejects invalid time", () => {
  assert.throws(() => toMinutes("9:30"), TypeError);
  assert.throws(() => toMinutes("24:00"), TypeError);
});

test("uses Moshtariar time field and Persian confirmed status", () => {
  const candidate = { date: "1405-08-25", time: "11:00", durationMinutes: 60 };
  const bookings = [{ date: candidate.date, time: "11:30", durationMinutes: 30, status: "تأیید شده" }];
  assert.equal(findApprovedConflict(candidate, bookings), bookings[0]);
});

test("accepts the current alternate confirmed status spelling", () => {
  const candidate = { date: "1405-08-25", time: "11:00", durationMinutes: 60 };
  const bookings = [{ date: candidate.date, time: "11:30", durationMinutes: 30, status: "تایید شده" }];
  assert.equal(findApprovedConflict(candidate, bookings), bookings[0]);
});

test("retains compatibility with startTime and English approved fixtures", () => {
  const candidate = { date: "1405-08-25", startTime: "11:00", durationMinutes: 60 };
  const bookings = [{ date: candidate.date, startTime: "11:30", durationMinutes: 30, status: "approved" }];
  assert.equal(findApprovedConflict(candidate, bookings), bookings[0]);
});

test("adjacent intervals do not conflict", () => {
  const candidate = { date: "1405-08-25", time: "11:30", durationMinutes: 30 };
  const bookings = [{ date: candidate.date, time: "11:00", durationMinutes: 30, status: "تأیید شده" }];
  assert.equal(findApprovedConflict(candidate, bookings), null);
});

test("different dates and non-confirmed bookings do not conflict", () => {
  const candidate = { date: "1405-08-25", time: "11:00", durationMinutes: 30 };
  const bookings = [
    { date: "1405-08-26", time: "11:00", durationMinutes: 30, status: "تأیید شده" },
    { date: candidate.date, time: "11:00", durationMinutes: 30, status: "در انتظار تأیید" },
    { date: candidate.date, time: "11:00", durationMinutes: 30, status: "رد شده" }
  ];
  assert.equal(findApprovedConflict(candidate, bookings), null);
});

test("enforces Moshtariar service duration bounds of 5 to 720 minutes", () => {
  for (const durationMinutes of [0, 4, 721, 1440]) {
    assert.throws(() => findApprovedConflict(
      { date: "1405-08-25", time: "11:00", durationMinutes }, []
    ), TypeError);
  }
  assert.equal(findApprovedConflict(
    { date: "1405-08-25", time: "11:00", durationMinutes: 5 }, []
  ), null);
  assert.equal(findApprovedConflict(
    { date: "1405-08-25", time: "11:00", durationMinutes: 720 }, []
  ), null);
});

test("rejects bookings extending beyond midnight", () => {
  assert.throws(() => findApprovedConflict(
    { date: "1405-08-25", time: "23:30", durationMinutes: 60 }, []
  ), RangeError);
  assert.equal(intervalsOverlap(600, 660, 630, 690), true);
});
