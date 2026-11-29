import test from "node:test";
import assert from "node:assert/strict";
import { validateIdentityClaims, authorizeBookingManagerContext } from "../src/auth-policy.js";

const NOW = 2_000_000_000;
const config = {
  accessIssuer: "https://team.example.cloudflareaccess.com",
  accessAudience: "access-app-audience",
  firebaseProjectId: "moshtariar-test-2026",
  nowSeconds: NOW
};
const access = {
  iss: config.accessIssuer, aud: config.accessAudience, sub: "access-subject-123",
  email: "Manager@example.com", exp: NOW + 300, nbf: NOW - 10
};
const firebase = {
  iss: "https://securetoken.google.com/moshtariar-test-2026",
  aud: "moshtariar-test-2026", sub: "firebase-uid-123",
  email: "manager@example.com", email_verified: true, exp: NOW + 300, nbf: NOW - 10
};

test("accepts matching, unexpired Access and Firebase claims", () => {
  assert.deepEqual(validateIdentityClaims({ ...config, accessClaims: access, firebaseClaims: firebase }), {
    accessSubject: "access-subject-123", firebaseUid: "firebase-uid-123", email: "manager@example.com"
  });
});

test("rejects wrong Access issuer, audience, missing subject, and expired token", () => {
  for (const patch of [
    { iss: "https://attacker.example" }, { aud: "other-app" }, { sub: "" }, { exp: NOW }
  ]) {
    assert.throws(() => validateIdentityClaims({
      ...config, accessClaims: { ...access, ...patch }, firebaseClaims: firebase
    }));
  }
});

test("rejects wrong Firebase issuer/audience, unverified email, and expired token", () => {
  for (const patch of [
    { iss: "https://securetoken.google.com/other-project" },
    { aud: "other-project" }, { email_verified: false }, { exp: NOW }
  ]) {
    assert.throws(() => validateIdentityClaims({
      ...config, accessClaims: access, firebaseClaims: { ...firebase, ...patch }
    }));
  }
});

test("rejects mismatched emails and missing not-before time validity", () => {
  assert.throws(() => validateIdentityClaims({
    ...config, accessClaims: access, firebaseClaims: { ...firebase, email: "someone-else@example.com" }
  }));
  assert.throws(() => validateIdentityClaims({
    ...config, accessClaims: { ...access, nbf: NOW + 1 }, firebaseClaims: firebase
  }));
});

const identity = { firebaseUid: "firebase-uid-123", email: "manager@example.com" };
const user = { uid: identity.firebaseUid, email: identity.email, role: "store_manager" };
const vendor = { id: "vendor-1", status: "approved", managerUid: identity.firebaseUid, ownerUid: "other" };
const booking = { id: "booking-1", vendorId: "vendor-1" };

test("authorizes the current manager for a freshly-read approved vendor booking", () => {
  assert.deepEqual(authorizeBookingManagerContext({ identity, user, vendor, booking }), {
    uid: identity.firebaseUid, vendorId: "vendor-1", bookingId: "booking-1", isAdmin: false
  });
});

test("rejects mismatched profile, foreign manager, inactive vendor, and mismatched booking", () => {
  assert.throws(() => authorizeBookingManagerContext({
    identity, user: { ...user, email: "wrong@example.com" }, vendor, booking
  }), { code: "PERMISSION_DENIED" });
  assert.throws(() => authorizeBookingManagerContext({
    identity, user: { ...user, uid: "other-uid" }, vendor, booking
  }), { code: "PERMISSION_DENIED" });
  assert.throws(() => authorizeBookingManagerContext({
    identity, user, vendor: { ...vendor, managerUid: "other", ownerUid: "other" }, booking
  }), { code: "PERMISSION_DENIED" });
  assert.throws(() => authorizeBookingManagerContext({
    identity, user, vendor: { ...vendor, status: "rejected" }, booking
  }), { code: "FAILED_PRECONDITION" });
  assert.throws(() => authorizeBookingManagerContext({
    identity, user, vendor, booking: { ...booking, vendorId: "another-vendor" }
  }), { code: "PERMISSION_DENIED" });
});
