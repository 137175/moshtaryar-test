import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from "jose";
import { verifyIdentityTokensWithKeySets } from "../src/identity-token-verifier.js";

const NOW = 2_000_000_000;
const accessIssuer = "https://team.example.cloudflareaccess.com";
const accessAudience = "access-app-audience";
const firebaseProjectId = "moshtariar-test-2026";

async function makeSigner(kid) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  Object.assign(jwk, { kid, alg: "RS256", use: "sig" });
  return { privateKey, keySet: createLocalJWKSet({ keys: [jwk] }) };
}

async function signToken(privateKey, kid, claims) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
    .setIssuedAt(NOW - 10)
    .setExpirationTime(NOW + 300)
    .sign(privateKey);
}

async function setup() {
  const accessSigner = await makeSigner("access-key-1");
  const firebaseSigner = await makeSigner("firebase-key-1");
  const accessClaims = {
    iss: accessIssuer, aud: accessAudience, sub: "access-subject-123",
    email: "manager@example.com"
  };
  const firebaseClaims = {
    iss: `https://securetoken.google.com/${firebaseProjectId}`,
    aud: firebaseProjectId, sub: "firebase-uid-123",
    email: "manager@example.com", email_verified: true
  };
  const accessToken = await signToken(accessSigner.privateKey, "access-key-1", accessClaims);
  const firebaseIdToken = await signToken(firebaseSigner.privateKey, "firebase-key-1", firebaseClaims);
  const verify = (overrides = {}) => verifyIdentityTokensWithKeySets({
    accessToken, firebaseIdToken,
    accessKeySet: accessSigner.keySet,
    firebaseKeySet: firebaseSigner.keySet,
    accessIssuer, accessAudience, firebaseProjectId,
    nowSeconds: NOW,
    ...overrides
  });
  return {
    accessPrivateKey: accessSigner.privateKey,
    firebasePrivateKey: firebaseSigner.privateKey,
    accessToken, firebaseIdToken, verify, accessClaims, firebaseClaims
  };
}

test("verifies both RSA signatures and returns the bound identity", async () => {
  const ctx = await setup();
  assert.deepEqual(await ctx.verify(), {
    accessSubject: "access-subject-123",
    firebaseUid: "firebase-uid-123",
    email: "manager@example.com"
  });
});

test("rejects a tampered Access token", async () => {
  const ctx = await setup();
  const tampered = ctx.accessToken.slice(0, -2) + "aa";
  await assert.rejects(() => ctx.verify({ accessToken: tampered }));
});

test("rejects a Firebase token signed by an untrusted key", async () => {
  const ctx = await setup();
  const attacker = await makeSigner("attacker-key");
  const forged = await signToken(attacker.privateKey, "attacker-key", ctx.firebaseClaims);
  await assert.rejects(() => ctx.verify({ firebaseIdToken: forged }));
});

test("rejects wrong issuer, audience, expired tokens and mismatched emails", async () => {
  const ctx = await setup();
  const wrongIssuer = await signToken(ctx.accessPrivateKey, "access-key-1", {
    ...ctx.accessClaims, iss: "https://attacker.example"
  });
  await assert.rejects(() => ctx.verify({ accessToken: wrongIssuer }));

  const wrongAudience = await signToken(ctx.accessPrivateKey, "access-key-1", {
    ...ctx.accessClaims, aud: "other-app"
  });
  await assert.rejects(() => ctx.verify({ accessToken: wrongAudience }));

  const expired = await new SignJWT(ctx.firebaseClaims)
    .setProtectedHeader({ alg: "RS256", kid: "firebase-key-1" })
    .setIssuedAt(NOW - 600).setExpirationTime(NOW - 1)
    .sign(ctx.firebasePrivateKey);
  await assert.rejects(() => ctx.verify({ firebaseIdToken: expired }));

  const mismatchedFirebase = await signToken(ctx.firebasePrivateKey, "firebase-key-1", {
    ...ctx.firebaseClaims, email: "different@example.com"
  });
  await assert.rejects(() => ctx.verify({ firebaseIdToken: mismatchedFirebase }));
});
