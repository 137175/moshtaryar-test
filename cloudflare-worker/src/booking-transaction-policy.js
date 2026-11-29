import { findApprovedConflict, toMinutes } from "./booking-core.js";
import { authorizeBookingManagerContext, assertVendorApprovedForBookingApproval } from "./auth-policy.js";

const PENDING = "در انتظار تأیید";
const APPROVED = "تأیید شده";

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function serviceDuration(vendor, serviceName) {
  const services = Array.isArray(vendor?.services) ? vendor.services : [];
  const service = services.find(item =>
    String(item?.name || item?.title || "").trim() === String(serviceName || "").trim()
  );
  const duration = Number(service?.durationMinutes);
  return Number.isInteger(duration) && duration >= 5 && duration <= 720 ? duration : null;
}

/**
 * Pure approval planner. Inputs must be freshly read inside the caller's
 * Firestore transaction. This function performs no I/O and commits nothing.
 */
export function planBookingApproval({ identity, user, vendor, booking, existingBookings }) {
  if (!booking || typeof booking.id !== "string" || !booking.id.trim()) {
    fail("NOT_FOUND", "booking is missing");
  }
  if (!vendor || typeof vendor.id !== "string" || !vendor.id.trim()) {
    fail("NOT_FOUND", "vendor is missing");
  }
  if (booking.vendorId !== vendor.id) {
    fail("PERMISSION_DENIED", "booking/vendor relationship mismatch");
  }
  if (!validDate(booking.date)) fail("FAILED_PRECONDITION", "invalid booking date");
  if (booking.status !== PENDING) fail("FAILED_PRECONDITION", "booking is no longer pending");

  authorizeBookingManagerContext({ identity, user, vendor, booking });
  assertVendorApprovedForBookingApproval(vendor);

  const durationMinutes = serviceDuration(vendor, booking.service);
  if (durationMinutes === null) fail("FAILED_PRECONDITION", "service duration is invalid");
  const start = toMinutes(booking.time);
  if (start + durationMinutes > 1440) fail("FAILED_PRECONDITION", "booking ends after midnight");

  const confirmed = [];
  for (const item of existingBookings || []) {
    if (!item || item.id === booking.id || item.date !== booking.date ||
        item.vendorId !== vendor.id) continue;
    const active = ["تأیید شده", "تایید شده", "approved", "confirmed"]
      .includes(String(item.status || "").trim());
    if (!active) continue;

    const oldDuration = item.durationVerifiedAt
      ? Number(item.durationMinutes)
      : serviceDuration(vendor, item.service);
    if (!Number.isInteger(oldDuration) || oldDuration < 5 || oldDuration > 720) {
      fail("FAILED_PRECONDITION", "an existing confirmed booking has invalid duration");
    }
    confirmed.push({ ...item, durationMinutes: oldDuration });
  }

  const conflict = findApprovedConflict({
    id: booking.id,
    date: booking.date,
    time: booking.time,
    durationMinutes
  }, confirmed);
  if (conflict) fail("ALREADY_EXISTS", `booking overlaps with ${conflict.id}`);

  const entries = confirmed.map(item => ({
    bookingId: item.id,
    startMin: toMinutes(item.time),
    endMin: toMinutes(item.time) + item.durationMinutes
  }));
  entries.push({ bookingId: booking.id, startMin: start, endMin: start + durationMinutes });

  return Object.freeze({
    vendorId: vendor.id,
    date: booking.date,
    durationMinutes,
    lock: Object.freeze({
      vendorId: vendor.id,
      date: booking.date,
      entries: Object.freeze(entries),
      bookingIds: Object.freeze(entries.map(entry => entry.bookingId))
    }),
    bookingUpdate: Object.freeze({
      status: APPROVED,
      durationMinutes
    })
  });
}
