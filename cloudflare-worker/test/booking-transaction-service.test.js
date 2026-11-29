import test from "node:test";
import assert from "node:assert/strict";
import {
  approveBookingWithFirestore,
  rejectBookingWithFirestore,
  cancelBookingWithFirestore
} from "../src/booking-transaction-service.js";

const root = "projects/demo-project/databases/(default)/documents";
const identity = { firebaseUid: "manager-1", email: "manager@example.com", accessSubject: "access-sub-1" };

function value(v) {
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "number") return { integerValue: String(v) };
  if (typeof v === "boolean") return { booleanValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(value) } };
  if (v && typeof v === "object") return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k,x]) => [k,value(x)])) } };
  return { nullValue: null };
}
function doc(path, fields) {
  return { name: `${root}/${path}`, fields: Object.fromEntries(Object.entries(fields).map(([k,v]) => [k,value(v)])) };
}
function fixture({ conflict = false } = {}) {
  const calls = [];
  const booking = doc("bookings/b-1", {
    vendorId: "v-1", date: "2026-11-30", time: "10:00", service: "Haircut", status: "در انتظار تأیید"
  });
  const user = doc("users/manager-1", { uid: "manager-1", email: "manager@example.com", role: "store_manager" });
  const vendor = doc("vendors/v-1", {
    managerUid: "manager-1", status: "approved", services: [{ name: "Haircut", durationMinutes: 30 }]
  });
  const rows = conflict ? [{ document: doc("bookings/b-old", {
    vendorId: "v-1", date: "2026-11-30", time: "10:15", service: "Haircut", status: "approved"
  }) }] : [];
  const client = {
    async beginTransaction() { calls.push("begin"); return { transaction: "tx-1" }; },
    async getDocument(path, tx) {
      calls.push(["get", path, tx]);
      if (path === "bookings/b-1") return booking;
      if (path === "users/manager-1") return user;
      if (path === "vendors/v-1") return vendor;
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async runQuery(q, tx) { calls.push(["query", q, tx]); return rows; },
    async commit(writes, tx) { calls.push(["commit", writes, tx]); return { commitTime: "now" }; },
    async rollback(tx) { calls.push(["rollback", tx]); }
  };
  return { client, calls };
}

test("reads identity, vendor, booking and same-day bookings in one transaction then commits booking and lock", async () => {
  const { client, calls } = fixture();
  const result = await approveBookingWithFirestore({ client, projectId: "demo-project", identity, bookingId: "b-1" });
  assert.equal(result.ok, true);
  assert.equal(result.status, "تأیید شده");
  assert.equal(calls[0], "begin");
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === "get" &&
    call[1] === "bookingLocks/v-1__2026-11-30" && call[2] === "tx-1"),
    "shared vendor/day lock must be read in the transaction");
  const commit = calls.find(call => Array.isArray(call) && call[0] === "commit");
  assert.ok(commit);
  assert.equal(commit[1].length, 2);
  assert.equal(commit[1][0].update.name, `${root}/bookings/b-1`);
  assert.equal(commit[1][1].update.name, `${root}/bookingLocks/v-1__2026-11-30`);
  assert.ok(commit[1][0].updateTransforms.some(x => x.fieldPath === "durationVerifiedAt"));
});

test("rolls back when a same-day confirmed booking overlaps", async () => {
  const { client, calls } = fixture({ conflict: true });
  await assert.rejects(
    approveBookingWithFirestore({ client, projectId: "demo-project", identity, bookingId: "b-1" }),
    error => error.code === "ALREADY_EXISTS"
  );
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === "rollback"));
  assert.ok(!calls.some(call => Array.isArray(call) && call[0] === "commit"));
});

test("does not commit when the vendor is not approved", async () => {
  const { client, calls } = fixture();
  const originalGet = client.getDocument;
  client.getDocument = async (path, tx) => {
    const result = await originalGet(path, tx);
    if (path === "vendors/v-1") {
      return { ...result, fields: { ...result.fields, status: value("rejected") } };
    }
    return result;
  };
  await assert.rejects(
    approveBookingWithFirestore({ client, projectId: "demo-project", identity, bookingId: "b-1" }),
    error => error.code === "FAILED_PRECONDITION"
  );
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === "rollback"));
});

test("rejects malformed booking dates before deriving or reading a lock path", async () => {
  const { client, calls } = fixture();
  const originalGet = client.getDocument;
  client.getDocument = async (path, tx) => {
    const result = await originalGet(path, tx);
    if (path === "bookings/b-1") {
      return { ...result, fields: { ...result.fields, date: value("2026/11/30") } };
    }
    return result;
  };
  await assert.rejects(
    approveBookingWithFirestore({ client, projectId: "demo-project", identity, bookingId: "b-1" }),
    error => error.code === "FAILED_PRECONDITION"
  );
  assert.ok(!calls.some(call => Array.isArray(call) && call[0] === "get" &&
    call[1].startsWith("bookingLocks/")));
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === "rollback"));
});

test("rejects invalid IDs before opening a transaction", async () => {
  const { client, calls } = fixture();
  await assert.rejects(
    approveBookingWithFirestore({ client, projectId: "demo-project", identity, bookingId: "../bad" }),
    TypeError
  );
  assert.deepEqual(calls, []);
});


test("rejects a pending booking transactionally for its authorized manager", async () => {
  const { client, calls } = fixture();
  const result = await rejectBookingWithFirestore({
    client, projectId: "demo-project", identity, bookingId: "b-1"
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, "رد شده");
  const commit = calls.find(call => Array.isArray(call) && call[0] === "commit");
  assert.ok(commit);
  assert.equal(commit[1].length, 1);
  assert.equal(commit[1][0].update.fields.status.stringValue, "رد شده");
  assert.ok(commit[1][0].updateTransforms.some(x => x.fieldPath === "rejectedAt"));
});

test("manager cancellation atomically removes a confirmed booking from the shared lock", async () => {
  const { client, calls } = fixture();
  const originalGet = client.getDocument;
  client.getDocument = async (path, tx) => {
    if (path === "bookings/b-1") {
      const result = await originalGet(path, tx);
      return { ...result, fields: {
        ...result.fields,
        status: value("تأیید شده"),
        customerUid: value("customer-1"),
        durationMinutes: value(30)
      } };
    }
    if (path === "bookingLocks/v-1__2026-11-30") {
      return doc(path, {
        vendorId: "v-1",
        date: "2026-11-30",
        entries: [
          { bookingId: "b-1", startMin: 600, endMin: 630 },
          { bookingId: "b-2", startMin: 660, endMin: 690 }
        ],
        bookingIds: ["b-1", "b-2"]
      });
    }
    return originalGet(path, tx);
  };
  const result = await cancelBookingWithFirestore({
    client, projectId: "demo-project", identity, bookingId: "b-1"
  });
  assert.equal(result.status, "لغو شده توسط آرایشگر");
  const commit = calls.find(call => Array.isArray(call) && call[0] === "commit");
  assert.ok(commit);
  assert.equal(commit[1].length, 2);
  assert.equal(commit[1][0].update.name, `${root}/bookingLocks/v-1__2026-11-30`);
  assert.equal(commit[1][0].update.fields.entries.arrayValue.values.length, 1);
  assert.equal(
    commit[1][0].update.fields.entries.arrayValue.values[0].mapValue.fields.bookingId.stringValue,
    "b-2"
  );
  assert.equal(commit[1][1].update.fields.status.stringValue, "لغو شده توسط آرایشگر");
});

test("customer cancellation deletes an emptied lock in the same transaction", async () => {
  const { client, calls } = fixture();
  const customerIdentity = { firebaseUid: "customer-1", email: "customer@example.com" };
  const originalGet = client.getDocument;
  client.getDocument = async (path, tx) => {
    if (path === "bookings/b-1") {
      const result = await originalGet(path, tx);
      return { ...result, fields: {
        ...result.fields,
        status: value("approved"),
        customerUid: value("customer-1")
      } };
    }
    if (path === "bookingLocks/v-1__2026-11-30") {
      return doc(path, {
        vendorId: "v-1",
        date: "2026-11-30",
        entries: [{ bookingId: "b-1", startMin: 600, endMin: 630 }],
        bookingIds: ["b-1"]
      });
    }
    return originalGet(path, tx);
  };
  const result = await cancelBookingWithFirestore({
    client, projectId: "demo-project", identity: customerIdentity, bookingId: "b-1"
  });
  assert.equal(result.status, "لغو شده توسط مشتری");
  const commit = calls.find(call => Array.isArray(call) && call[0] === "commit");
  assert.ok(commit);
  assert.equal(commit[1].length, 2);
  assert.equal(commit[1][0].delete, `${root}/bookingLocks/v-1__2026-11-30`);
  assert.equal(commit[1][1].update.fields.status.stringValue, "لغو شده توسط مشتری");
});

