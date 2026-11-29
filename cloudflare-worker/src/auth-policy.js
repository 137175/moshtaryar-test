// Claim and authorization policy only. This module does NOT verify JWT signatures.
// Callers must first verify each JWT cryptographically against trusted JWKS/certificates.
const fail = (message) => {
  const error = new Error(message);
  error.code = "UNAUTHENTICATED";
  throw error;
};

function validTimeClaims(claims, nowSeconds) {
  if (!Number.isFinite(claims.exp) || claims.exp <= nowSeconds) fail("token expired or missing exp");
  if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > nowSeconds)) {
    fail("token is not active");
  }
}

function hasExactAudience(aud, expected) {
  return typeof aud === "string" ? aud === expected : Array.isArray(aud) && aud.includes(expected);
}

function normalizedEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Validate claims AFTER the caller has verified JWT signatures.
 * Cloudflare Access sub and Firebase UID are different identity namespaces;
 * bind them through the same verified email, while retaining both identifiers.
 */
export function validateIdentityClaims({
  accessClaims,
  firebaseClaims,
  accessIssuer,
  accessAudience,
  firebaseProjectId,
  nowSeconds = Math.floor(Date.now() / 1000)
}) {
  if (!accessClaims || !firebaseClaims) fail("both verified identity tokens are required");
  if (!accessIssuer || !accessAudience || !firebaseProjectId) {
    throw new TypeError("expected issuer, audience, and Firebase project ID are required");
  }

  if (accessClaims.iss !== accessIssuer) fail("unexpected Access issuer");
  if (!hasExactAudience(accessClaims.aud, accessAudience)) fail("unexpected Access audience");
  if (typeof accessClaims.sub !== "string" || !accessClaims.sub.trim()) fail("Access subject is missing");
  validTimeClaims(accessClaims, nowSeconds);

  const expectedFirebaseIssuer = `https://securetoken.google.com/${firebaseProjectId}`;
  if (firebaseClaims.iss !== expectedFirebaseIssuer) fail("unexpected Firebase issuer");
  if (firebaseClaims.aud !== firebaseProjectId) fail("unexpected Firebase audience");
  if (typeof firebaseClaims.sub !== "string" || !firebaseClaims.sub.trim()) fail("Firebase UID is missing");
  if (firebaseClaims.email_verified !== true) fail("Firebase email is not verified");
  validTimeClaims(firebaseClaims, nowSeconds);

  const accessEmail = normalizedEmail(accessClaims.email);
  const firebaseEmail = normalizedEmail(firebaseClaims.email);
  if (!accessEmail || !firebaseEmail || accessEmail !== firebaseEmail) {
    fail("Access and Firebase identities do not match");
  }

  return Object.freeze({
    accessSubject: accessClaims.sub,
    firebaseUid: firebaseClaims.sub,
    email: firebaseEmail
  });
}

/**
 * Approval only: current Moshtariar Functions require the vendor to be approved
 * before a pending booking can be approved. Rejection/cancellation do not share
 * this restriction, so do not put it in the generic manager authorization.
 */
export function assertVendorApprovedForBookingApproval(vendor) {
  if (!vendor || vendor.status !== "approved") {
    const error = new Error("vendor is not approved");
    error.code = "FAILED_PRECONDITION";
    throw error;
  }
}

/**
 * Authorize a manager/admin against freshly-read Firestore documents.
 * Documents must be fetched server-side for this request; never trust client copies.
 */
export function authorizeBookingManagerContext({ identity, user, vendor, booking }) {
  if (!identity?.firebaseUid || !identity?.email) fail("validated identity is required");
  if (!user || user.uid !== identity.firebaseUid ||
      normalizedEmail(user.email) !== identity.email) {
    const error = new Error("Firestore user profile does not match authenticated identity");
    error.code = "PERMISSION_DENIED";
    throw error;
  }
  if (!vendor || !booking || booking.vendorId == null) {
    const error = new Error("booking or vendor not found");
    error.code = "NOT_FOUND";
    throw error;
  }

  const role = String(user.role || "").normalize("NFKC").toLowerCase().replace(/[\s_\-\u200c]/g, "");
  const isAdmin = ["superadmin", "سوپرمدیر", "مدیرکل", "سوپرادمین"].includes(role);
  const isManager = vendor.managerUid === identity.firebaseUid || vendor.ownerUid === identity.firebaseUid;
  if (!isAdmin && !isManager) {
    const error = new Error("user is not authorized for this vendor");
    error.code = "PERMISSION_DENIED";
    throw error;
  }
  if (booking.vendorId !== vendor.id) {
    const error = new Error("booking/vendor relationship mismatch");
    error.code = "PERMISSION_DENIED";
    throw error;
  }
  return Object.freeze({ uid: identity.firebaseUid, vendorId: vendor.id, bookingId: booking.id, isAdmin });
}
