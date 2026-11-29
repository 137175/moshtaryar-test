import test from "node:test";
import assert from "node:assert/strict";
import { planBookingApproval } from "../src/booking-transaction-policy.js";

const identity = { firebaseUid: "manager-1", email: "manager@example.com" };
const user = { uid: "manager-1", email: "manager@example.com", role: "store_manager" };
const vendor = {
  id: "vendor-1",
  managerUid: "manager-1",
  status: "approved",
  services: [{ name: "اصلاح مو", durationMinutes: 30 }]
};
const booking = {
  id: "booking-new",
  vendorId: "vendor-1",
  date: "2026-11-30",
  time: "10:00",
  service: "اصلاح مو",
  status: "در انتظار تأیید"
};

test("plans an approval and a lock entry from current vendor and booking data", () => {
  const plan = planBookingApproval({
    identity, user, vendor, booking, existingBookings: []
  });
  assert.equal(plan.durationMinutes, 30);
  assert.deepEqual(plan.lock.entries, [
    { bookingId: "booking-new", startMin: 600, endMin: 630 }
  ]);
  assert.deepEqual(plan.bookingUpdate, {
    status: "تأیید شده",
    durationMinutes: 30
  });
});

test("rejects an overlapping confirmed booking", () => {
  const existing = [{
    id: "booking-old",
    vendorId: "vendor-1",
    date: booking.date,
    time: "10:15",
    service: "اصلاح مو",
    status: "approved"
  }];
  assert.throws(
    () => planBookingApproval({ identity, user, vendor, booking, existingBookings: existing }),
    error => error.code === "ALREADY_EXISTS"
  );
});

test("allows adjacent bookings without treating them as overlapping", () => {
  const existing = [{
    id: "booking-old",
    vendorId: "vendor-1",
    date: booking.date,
    time: "09:30",
    service: "اصلاح مو",
    status: "confirmed"
  }];
  const plan = planBookingApproval({ identity, user, vendor, booking, existingBookings: existing });
  assert.equal(plan.lock.entries.length, 2);
});

test("requires approved vendor and current manager ownership", () => {
  assert.throws(
    () => planBookingApproval({
      identity, user, vendor: { ...vendor, status: "rejected" }, booking, existingBookings: []
    }),
    error => error.code === "FAILED_PRECONDITION"
  );
  assert.throws(
    () => planBookingApproval({
      identity, user: { ...user, uid: "other-user" }, vendor, booking, existingBookings: []
    }),
    error => error.code === "PERMISSION_DENIED"
  );
});

test("rejects invalid service duration and invalid booking state", () => {
  assert.throws(
    () => planBookingApproval({
      identity, user, vendor: { ...vendor, services: [{ name: "اصلاح مو", durationMinutes: 0 }] },
      booking, existingBookings: []
    }),
    error => error.code === "FAILED_PRECONDITION"
  );
  assert.throws(
    () => planBookingApproval({
      identity, user, vendor, booking: { ...booking, status: "رد شده" }, existingBookings: []
    }),
    error => error.code === "FAILED_PRECONDITION"
  );
});
