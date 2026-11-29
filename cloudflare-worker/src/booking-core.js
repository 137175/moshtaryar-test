// Pure booking validation helpers. No Firebase access, credentials, or writes.
const ACTIVE_CONFIRMED = new Set(["تأیید شده", "تایید شده", "approved", "confirmed"]);
const MIN_SERVICE_DURATION = 5;
const MAX_SERVICE_DURATION = 720;

export function toMinutes(value) {
  if (typeof value !== "string" || !/^(?:[01]\\d|2[0-3]):[0-5]\\d$/.test(value)) {
    throw new TypeError("time must be HH:MM");
  }
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

export function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

function bookingTime(booking) {
  // The current Moshtariar Functions schema stores the appointment clock in "time".
  // "startTime" remains accepted for compatibility with isolated prototype fixtures.
  return typeof booking?.time === "string" ? booking.time : booking?.startTime;
}

function validDuration(value) {
  return Number.isInteger(value) &&
    value >= MIN_SERVICE_DURATION &&
    value <= MAX_SERVICE_DURATION;
}

export function findApprovedConflict(candidate, bookings) {
  if (!candidate || typeof candidate.date !== "string" ||
      !validDuration(candidate.durationMinutes)) {
    throw new TypeError("invalid candidate booking");
  }

  const start = toMinutes(bookingTime(candidate));
  const end = start + candidate.durationMinutes;
  if (end > 1440) throw new RangeError("booking cannot end after midnight");

  for (const booking of bookings) {
    if (!booking || !ACTIVE_CONFIRMED.has(String(booking.status || "").trim()) ||
        booking.date !== candidate.date) continue;
    if (!validDuration(booking.durationMinutes)) {
      throw new TypeError("invalid duration in existing approved booking");
    }
    const otherStart = toMinutes(bookingTime(booking));
    const otherEnd = otherStart + booking.durationMinutes;
    if (otherEnd > 1440) throw new RangeError("existing booking cannot end after midnight");
    if (intervalsOverlap(start, end, otherStart, otherEnd)) return booking;
  }
  return null;
}
