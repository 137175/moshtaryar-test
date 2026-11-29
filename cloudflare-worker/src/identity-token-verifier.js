import { createRemoteJWKSet, jwtVerify } from "jose";
import { validateIdentityClaims } from "./auth-policy.js";

const FIREBASE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

function normalizeIssuer(value) {
  return String(value || "").replace(/\/+$/, "");
}

/**
 * Creates a verifier for Cloudflare Access and Firebase ID tokens.
 * JWT signatures are checked against issuer-specific remote JWKS.
 * jose caches keys and refreshes them when a key ID is not found.
 */
export function createIdentityTokenVerifier({
  accessIssuer,
  accessAudience,
  firebaseProjectId,
  clockToleranceSeconds = 5
}) {
  const issuer = normalizeIssuer(accessIssuer);
  if (!issuer || !accessAudience || !firebaseProjectId) {
    throw new TypeError("Access issuer, Access audience, and Firebase project ID are required");
  }

  const accessJwks = createRemoteJWKSet(
    new URL(`${issuer}/cdn-cgi/access/certs`)
  );
  const firebaseJwks = createRemoteJWKSet(new URL(FIREBASE_JWKS_URL));
  const firebaseIssuer = `https://securetoken.google.com/${firebaseProjectId}`;

  return async function verifyIdentityTokens({
    accessToken,
    firebaseIdToken,
    nowSeconds = Math.floor(Date.now() / 1000)
  }) {
    if (typeof accessToken !== "string" || !accessToken ||
        typeof firebaseIdToken !== "string" || !firebaseIdToken) {
      throw new TypeError("Both Access and Firebase bearer tokens are required");
    }

    const currentDate = new Date(nowSeconds * 1000);
    const [{ payload: accessClaims }, { payload: firebaseClaims }] = await Promise.all([
      jwtVerify(accessToken, accessJwks, {
        issuer,
        audience: accessAudience,
        algorithms: ["RS256"],
        clockTolerance: clockToleranceSeconds,
        currentDate
      }),
      jwtVerify(firebaseIdToken, firebaseJwks, {
        issuer: firebaseIssuer,
        audience: firebaseProjectId,
        algorithms: ["RS256"],
        clockTolerance: clockToleranceSeconds,
        currentDate
      })
    ]);

    return validateIdentityClaims({
      accessClaims,
      firebaseClaims,
      accessIssuer: issuer,
      accessAudience,
      firebaseProjectId,
      nowSeconds
    });
  };
}

/**
 * Test seam: accepts caller-supplied JOSE key resolvers.
 * Production code must use createIdentityTokenVerifier above with remote JWKS.
 */
export async function verifyIdentityTokensWithKeySets({
  accessToken,
  firebaseIdToken,
  accessKeySet,
  firebaseKeySet,
  accessIssuer,
  accessAudience,
  firebaseProjectId,
  nowSeconds = Math.floor(Date.now() / 1000),
  clockToleranceSeconds = 0
}) {
  const currentDate = new Date(nowSeconds * 1000);
  const [{ payload: accessClaims }, { payload: firebaseClaims }] = await Promise.all([
    jwtVerify(accessToken, accessKeySet, {
      issuer: normalizeIssuer(accessIssuer),
      audience: accessAudience,
      algorithms: ["RS256"],
      clockTolerance: clockToleranceSeconds,
      currentDate
    }),
    jwtVerify(firebaseIdToken, firebaseKeySet, {
      issuer: `https://securetoken.google.com/${firebaseProjectId}`,
      audience: firebaseProjectId,
      algorithms: ["RS256"],
      clockTolerance: clockToleranceSeconds,
      currentDate
    })
  ]);

  return validateIdentityClaims({
    accessClaims,
    firebaseClaims,
    accessIssuer: normalizeIssuer(accessIssuer),
    accessAudience,
    firebaseProjectId,
    nowSeconds
  });
}
