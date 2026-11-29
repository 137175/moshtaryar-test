# Moshtariar Cloudflare Worker prototype

Status: **isolated transactional prototype; not deployed and not connected to Firebase**.

## Verified on 2026-11-29

GitHub Actions run [46240724038](https://github.com/137175/moshtaryar-test/actions/runs/46240724038), commit `cdd4bbb284347f35219dbd5cbbb40644fbfe9f5c`, completed successfully:

- `worker-unit-tests`: success.
- `firebase-emulator-concurrency`: success.

The Worker unit suite includes isolated tests for:
- booking time/overlap policy and service duration;
- verified Access/Firebase identity-claim policy;
- Firestore REST transaction transport using mocked fetch;
- transactional approval planning and booking/day-lock writes;
- rejection of pending bookings;
- customer/manager cancellation and lock-entry release.

The Firebase Emulator job separately verifies the existing callable-functions concurrency policy. These are **two separate test suites**; the Worker transaction service tests use a fake Firestore client. The successful run does not prove that the Worker is connected to Firestore Emulator or real Firestore.

## Current implementation

- `src/booking-core.js`: pure time parsing and overlap checks.
- `src/identity-token-verifier.js`: cryptographic token verification primitives.
- `src/auth-policy.js`: claim validation and authorization policy; it expects signatures to have been verified by its caller.
- `src/firestore-rest-client.js`: Firestore REST transaction transport with injected OAuth token provider and fetch implementation.
- `src/booking-transaction-policy.js`: pure approval planner.
- `src/booking-transaction-service.js`: transaction service functions for approval, rejection, and cancellation.
- `src/index.js`: Worker shell only; privileged request routes are not wired to these modules and still return HTTP 501.
- `test/`: isolated unit tests; Firestore service tests use fake clients.

## Important limitations

- No end-to-end Worker-to-Firestore Emulator test exists yet.
- No real Google STS / Workload Identity Federation token exchange has been proven.
- No OAuth token provider is wired into the Worker.
- The Worker request handler does not yet invoke the transaction services.
- No Cloudflare Worker deployment, Firebase deployment, or real Firestore write has been performed.
- No production data, Firestore rules, or main branch were changed.

## Next stage

Build a **local-only end-to-end integration test** that exercises the Worker request handler, identity verification boundary, Firestore REST adapter, and Firebase Emulator using disposable test data. Keep credentials injected in tests; do not provision cloud resources, enable billing, deploy, or access the real project. First inspect and test Firestore REST transaction semantics (including concurrent creation of a previously missing vendor/day lock). Do not mark the integration complete until the emulator-backed test proves the expected behavior.

## Security gates before any real connection

1. Verify both identity tokens cryptographically and validate issuer, audience, expiry, subject, and verified email.
2. Read authoritative user, vendor, and booking documents server-side for every action.
3. Permit only the intended manager/owner or super-admin for that vendor; customers may cancel only their own bookings.
4. Re-read all confirmed bookings for the vendor/date inside the transaction and atomically update booking and lock documents.
5. Never trust role, vendorId, duration, date, or status supplied by the browser without re-reading authoritative Firestore data.
6. Keep credentials out of Git, source files, logs, chat, and browser code.
7. A service-account credential can bypass Firestore Security Rules; independently enforce every authorization and data-integrity invariant and review least-privilege IAM.
8. Apply strict CORS, method/path allowlists, request validation, and rate limiting before deployment.

## Explicitly out of scope without separate approval

- No edits to `main`.
- No edits to production Firestore rules or data.
- No deployment to Cloudflare or Firebase.
- No billing-plan upgrade, paid API enablement, or paid resource creation.
- No service-account private keys, secrets, or credentials committed to this repository.

