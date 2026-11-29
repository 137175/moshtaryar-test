import test from "node:test";
import assert from "node:assert/strict";
import { createFirestoreRestClient } from "../src/firestore-rest-client.js";
import { approveBookingWithFirestore } from "../src/booking-transaction-service.js";

const projectId = process.env.GCLOUD_PROJECT || "demo-moshtariar-emulator";
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080";
const apiRoot = `http://${emulatorHost}/v1`;
const documentsRoot = `${apiRoot}/projects/${projectId}/databases/(default)/documents`;
const vendorId = "worker-integration-vendor";
const managerUid = "worker-integration-manager";
const bookingIds = ["worker-integration-booking-a", "worker-integration-booking-b"];
const bookingDate = "2026-12-01";
const lockId = `${vendorId}__${bookingDate}`;

function firestoreValue(value) {
  if (value === null) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(firestoreValue) } };
  return { mapValue: { fields: Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, firestoreValue(item)])
  ) } };
}

function firestoreFields(value) {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, firestoreValue(item)]));
}

async function emulatorRequest(path, options = {}) {
  const response = await fetch(`${documentsRoot}/${path}`, {
    ...options,
    headers: {
      authorization: "Bearer owner",
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });
  const body = await response.text();
  if (!response.ok) {
    const error = new Error(`Firestore Emulator ${options.method || "GET"} ${path}: ${response.status} ${body}`);
    error.status = response.status;
    throw error;
  }
  return body ? JSON.parse(body) : null;
}

async function putDocument(path, fields) {
  return emulatorRequest(path, {
    method: "PATCH",
    body: JSON.stringify({ fields: firestoreFields(fields) })
  });
}

async function deleteIfPresent(path) {
  try {
    await emulatorRequest(path, { method: "DELETE" });
  } catch (error) {
    if (error.status !== 404) throw error;
  }
}

test("Firestore Emulator serializes concurrent approvals when the shared day lock is initially missing", { timeout: 100000 }, async () => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "run this test inside firebase emulators:exec");

  await Promise.all([
    ...bookingIds.map(id => deleteIfPresent(`bookings/${id}`)),
    deleteIfPresent(`bookingLocks/${lockId}`),
    deleteIfPresent(`users/${managerUid}`),
    deleteIfPresent(`vendors/${vendorId}`)
  ]);

  await putDocument(`users/${managerUid}`, {
    uid: managerUid,
    email: "worker-integration-manager@example.test",
    role: "store_manager"
  });
  await putDocument(`vendors/${vendorId}`, {
    managerUid,
    status: "approved",
    services: [{ name: "Haircut", durationMinutes: 30 }]
  });
  for (const id of bookingIds) {
    await putDocument(`bookings/${id}`, {
      vendorId,
      date: bookingDate,
      time: "10:00",
      service: "Haircut",
      status: "در انتظار تأیید"
    });
  }

  const client = createFirestoreRestClient({
    projectId,
    apiRoot,
    getAccessToken: async () => "owner",
    fetchImpl: async (url, options) => {
      const startedAt = Date.now();
      try {
        return await fetch(url, {
          ...options,
          signal: AbortSignal.timeout(45000)
        });
      } catch (error) {
        console.error("Firestore Emulator REST request failed", {
          method: options?.method || "GET",
          url: String(url),
          elapsedMs: Date.now() - startedAt,
          name: error?.name,
          message: error?.message,
          code: error?.code
        });
        throw error;
      }
    }
  });
  const identity = {
    firebaseUid: managerUid,
    email: "worker-integration-manager@example.test",
    accessSubject: "emulator-test-subject"
  };

  const outcomes = await Promise.allSettled(bookingIds.map(bookingId =>
    approveBookingWithFirestore({ client, projectId, identity, bookingId })
  ));

  const succeeded = outcomes.filter(item => item.status === "fulfilled");
  const failed = outcomes.filter(item => item.status === "rejected");
  const outcomeDetails = outcomes.map((item, index) => item.status === "fulfilled"
    ? { bookingId: bookingIds[index], status: item.status, value: item.value }
    : { bookingId: bookingIds[index], status: item.status, error: {
        name: item.reason?.name, message: item.reason?.message,
        code: item.reason?.code, status: item.reason?.status,
        firestoreStatus: item.reason?.firestoreStatus
      } });
  assert.equal(succeeded.length, 1, JSON.stringify(outcomeDetails));
  assert.equal(failed.length, 1, JSON.stringify(outcomeDetails));

  const [bookingA, bookingB, lock] = await Promise.all([
    emulatorRequest(`bookings/${bookingIds[0]}`),
    emulatorRequest(`bookings/${bookingIds[1]}`),
    emulatorRequest(`bookingLocks/${lockId}`)
  ]);
  const statuses = [bookingA.fields.status.stringValue, bookingB.fields.status.stringValue];
  assert.equal(statuses.filter(status => status === "تأیید شده").length, 1);
  assert.equal(statuses.filter(status => status === "در انتظار تأیید").length, 1);
  assert.deepEqual(
    lock.fields.bookingIds.arrayValue.values.map(item => item.stringValue),
    [succeeded[0].value.bookingId]
  );

  await Promise.all([
    ...bookingIds.map(id => deleteIfPresent(`bookings/${id}`)),
    deleteIfPresent(`bookingLocks/${lockId}`),
    deleteIfPresent(`users/${managerUid}`),
    deleteIfPresent(`vendors/${vendorId}`)
  ]);
});
