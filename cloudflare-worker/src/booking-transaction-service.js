import { planBookingApproval } from "./booking-transaction-policy.js";
import { authorizeBookingManagerContext } from "./auth-policy.js";

function fail(message, code = "FAILED_PRECONDITION") {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function decodeValue(value) {
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  if ("timestampValue" in value) return value.timestampValue;
  if ("arrayValue" in value) return (value.arrayValue.values || []).map(decodeValue);
  if ("mapValue" in value) return decodeFields(value.mapValue.fields || {});
  throw new TypeError("Unsupported Firestore REST value");
}

function decodeFields(fields) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeValue(value)]));
}

function encodeValue(value) {
  if (value === null) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Firestore numbers must be finite");
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (value && typeof value === "object") {
    return { mapValue: { fields: encodeFields(value) } };
  }
  throw new TypeError("Unsupported value for Firestore REST encoding");
}

function encodeFields(fields) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, encodeValue(value)]));
}

function documentId(document) {
  const name = document?.name;
  if (typeof name !== "string") fail("Firestore document response has no name");
  return decodeURIComponent(name.slice(name.lastIndexOf("/") + 1));
}

function documentData(document) {
  if (!document || typeof document !== "object") fail("Firestore document response is invalid");
  return { id: documentId(document), ...decodeFields(document.fields || {}) };
}

function safeId(value, name) {
  if (typeof value !== "string" || !value.trim() || value.includes("/")) {
    throw new TypeError(name + " is invalid");
  }
  return value.trim();
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}


const PENDING_BOOKING_STATUS = "در انتظار تأیید";
const REJECTED_BOOKING_STATUS = "رد شده";
const CONFIRMED_BOOKING_STATUSES = new Set(["تأیید شده", "تایید شده", "approved", "confirmed"]);

function firestoreUpdateWrite(name, fields, transforms = []) {
  const write = {
    update: { name, fields: encodeFields(fields) },
    updateMask: { fieldPaths: Object.keys(fields) }
  };
  if (transforms.length) write.updateTransforms = transforms;
  return write;
}

async function readBookingInTransaction(client, id, transaction) {
  try {
    return documentData(await client.getDocument(`bookings/${id}`, transaction));
  } catch (error) {
    if (error?.status === 404) fail("Booking was not found", "NOT_FOUND");
    throw error;
  }
}

async function readManagerContext(client, identity, vendorId, transaction) {
  const [userDocument, vendorDocument] = await Promise.all([
    client.getDocument(`users/${safeId(identity?.firebaseUid, "identity.firebaseUid")}`, transaction),
    client.getDocument(`vendors/${vendorId}`, transaction)
  ]);
  return { user: documentData(userDocument), vendor: documentData(vendorDocument) };
}

function validateTransactionClient(client) {
  if (!client || typeof client.beginTransaction !== "function" ||
      typeof client.getDocument !== "function" || typeof client.commit !== "function" ||
      typeof client.rollback !== "function") {
    throw new TypeError("A Firestore REST transaction client is required");
  }
}

/**
 * Executes approval using one Firestore REST read-write transaction.
 * client must be createFirestoreRestClient(); identity must come from the
 * verified Access and Firebase JWT validation pipeline.
 */
export async function approveBookingWithFirestore({ client, projectId, identity, bookingId }) {
  if (!client || typeof client.beginTransaction !== "function" ||
      typeof client.getDocument !== "function" || typeof client.runQuery !== "function" ||
      typeof client.commit !== "function" || typeof client.rollback !== "function") {
    throw new TypeError("A Firestore REST transaction client is required");
  }
  const project = safeId(projectId, "projectId");
  const id = safeId(bookingId, "bookingId");
  const root = `projects/${project}/databases/(default)/documents`;
  let transaction;
  let committed = false;

  try {
    const started = await client.beginTransaction();
    transaction = started?.transaction;
    if (typeof transaction !== "string" || !transaction) fail("Firestore did not return a transaction ID");

    let bookingDocument;
    try {
      bookingDocument = await client.getDocument(`bookings/${id}`, transaction);
    } catch (error) {
      if (error?.status === 404) fail("Booking was not found", "NOT_FOUND");
      throw error;
    }
    const booking = documentData(bookingDocument);
    const vendorId = safeId(booking.vendorId, "booking.vendorId");
    if (!validDate(booking.date)) fail("Booking date is invalid", "FAILED_PRECONDITION");

    const lockId = `${vendorId}__${booking.date}`;
    const lockPath = `bookingLocks/${lockId}`;
    const [userDocument, vendorDocument] = await Promise.all([
      client.getDocument(`users/${safeId(identity?.firebaseUid, "identity.firebaseUid")}`, transaction),
      client.getDocument(`vendors/${vendorId}`, transaction),
      // Read the shared lock in the same transaction before writing it. This
      // makes competing approvals for the same vendor/day contend on one doc.
      client.getDocument(lockPath, transaction).catch(error => {
        if (error?.status === 404) return null;
        throw error;
      })
    ]);
    const user = documentData(userDocument);
    const vendor = documentData(vendorDocument);

    const query = {
      from: [{ collectionId: "bookings" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath: "vendorId" }, op: "EQUAL", value: { stringValue: vendorId } } },
            { fieldFilter: { field: { fieldPath: "date" }, op: "EQUAL", value: { stringValue: booking.date } } }
          ]
        }
      }
    };
    const queryRows = await client.runQuery(query, transaction);
    const existingBookings = (Array.isArray(queryRows) ? queryRows : [])
      .filter(row => row?.document)
      .map(row => documentData(row.document));

    const plan = planBookingApproval({ identity, user, vendor, booking, existingBookings });
    const bookingName = `${root}/bookings/${encodeURIComponent(id)}`;
    const lockName = `${root}/bookingLocks/${encodeURIComponent(lockId)}`;

    const bookingFields = {
      status: plan.bookingUpdate.status,
      durationMinutes: plan.durationMinutes,
      approvedBy: identity.firebaseUid
    };
    const lockFields = {
      vendorId: plan.vendorId,
      date: plan.date,
      entries: plan.lock.entries,
      bookingIds: plan.lock.bookingIds
    };

    const writes = [
      {
        update: { name: bookingName, fields: encodeFields(bookingFields) },
        updateMask: { fieldPaths: Object.keys(bookingFields) },
        updateTransforms: [
          { fieldPath: "durationVerifiedAt", setToServerValue: "REQUEST_TIME" },
          { fieldPath: "approvedAt", setToServerValue: "REQUEST_TIME" },
          { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }
        ]
      },
      {
        update: { name: lockName, fields: encodeFields(lockFields) },
        updateMask: { fieldPaths: Object.keys(lockFields) },
        updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }]
      }
    ];

    const result = await client.commit(writes, transaction);
    committed = true;
    return { ok: true, bookingId: id, status: plan.bookingUpdate.status, commitTime: result?.commitTime || null };
  } catch (error) {
    if (transaction && !committed) {
      try { await client.rollback(transaction); } catch { /* preserve original failure */ }
    }
    throw error;
  }
}


/**
 * Reject a pending booking. Mirrors the current Functions policy:
 * only the assigned manager/owner or a super-admin may reject.
 */
export async function rejectBookingWithFirestore({ client, projectId, identity, bookingId }) {
  validateTransactionClient(client);
  const project = safeId(projectId, "projectId");
  const id = safeId(bookingId, "bookingId");
  safeId(identity?.firebaseUid, "identity.firebaseUid");
  const root = `projects/${project}/databases/(default)/documents`;
  let transaction;
  let committed = false;
  try {
    const started = await client.beginTransaction();
    transaction = started?.transaction;
    if (typeof transaction !== "string" || !transaction) fail("Firestore did not return a transaction ID");
    const booking = await readBookingInTransaction(client, id, transaction);
    const vendorId = safeId(booking.vendorId, "booking.vendorId");
    const { user, vendor } = await readManagerContext(client, identity, vendorId, transaction);
    authorizeBookingManagerContext({ identity, user, vendor, booking });
    if (booking.status !== PENDING_BOOKING_STATUS) {
      fail("Only a pending booking can be rejected", "FAILED_PRECONDITION");
    }
    const name = `${root}/bookings/${encodeURIComponent(id)}`;
    const writes = [firestoreUpdateWrite(name, {
      status: REJECTED_BOOKING_STATUS,
      rejectedBy: identity.firebaseUid
    }, [
      { fieldPath: "rejectedAt", setToServerValue: "REQUEST_TIME" },
      { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }
    ])];
    const result = await client.commit(writes, transaction);
    committed = true;
    return { ok: true, bookingId: id, status: REJECTED_BOOKING_STATUS, commitTime: result?.commitTime || null };
  } catch (error) {
    if (transaction && !committed) {
      try { await client.rollback(transaction); } catch { /* preserve original failure */ }
    }
    throw error;
  }
}

/**
 * Cancel a pending or confirmed booking for its customer or authorized manager.
 * Confirmed bookings are removed from the shared vendor/day lock atomically.
 */
export async function cancelBookingWithFirestore({ client, projectId, identity, bookingId }) {
  validateTransactionClient(client);
  const project = safeId(projectId, "projectId");
  const id = safeId(bookingId, "bookingId");
  const uid = safeId(identity?.firebaseUid, "identity.firebaseUid");
  const root = `projects/${project}/databases/(default)/documents`;
  let transaction;
  let committed = false;
  try {
    const started = await client.beginTransaction();
    transaction = started?.transaction;
    if (typeof transaction !== "string" || !transaction) fail("Firestore did not return a transaction ID");
    const booking = await readBookingInTransaction(client, id, transaction);
    const vendorId = safeId(booking.vendorId, "booking.vendorId");
    if (!validDate(booking.date)) fail("Booking date is invalid", "FAILED_PRECONDITION");

    const isCustomer = booking.customerUid === uid;
    const isConfirmed = CONFIRMED_BOOKING_STATUSES.has(String(booking.status || "").trim());
    if (isCustomer) {
      if (booking.status !== PENDING_BOOKING_STATUS && !isConfirmed) {
        fail("Customer can only cancel their own pending or confirmed booking", "PERMISSION_DENIED");
      }
    } else {
      const { user, vendor } = await readManagerContext(client, identity, vendorId, transaction);
      authorizeBookingManagerContext({ identity, user, vendor, booking });
      if (booking.status !== PENDING_BOOKING_STATUS && !isConfirmed) {
        fail("Booking status cannot be cancelled", "FAILED_PRECONDITION");
      }
    }

    const writes = [];
    if (isConfirmed) {
      const lockId = `${vendorId}__${booking.date}`;
      let lockDocument = null;
      try {
        lockDocument = await client.getDocument(`bookingLocks/${lockId}`, transaction);
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
      if (lockDocument) {
        const lock = documentData(lockDocument);
        const entries = Array.isArray(lock.entries)
          ? lock.entries.filter(entry => entry && entry.bookingId !== id)
          : [];
        const lockName = `${root}/bookingLocks/${encodeURIComponent(lockId)}`;
        if (entries.length) {
          writes.push(firestoreUpdateWrite(lockName, {
            vendorId,
            date: booking.date,
            entries,
            bookingIds: entries.map(entry => entry.bookingId)
          }, [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }]));
        } else {
          writes.push({ delete: lockName });
        }
      }
    }

    const status = isCustomer ? "لغو شده توسط مشتری" : "لغو شده توسط آرایشگر";
    const bookingName = `${root}/bookings/${encodeURIComponent(id)}`;
    writes.push(firestoreUpdateWrite(bookingName, {
      status,
      cancelledBy: uid
    }, [
      { fieldPath: "cancelledAt", setToServerValue: "REQUEST_TIME" },
      { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }
    ]));

    const result = await client.commit(writes, transaction);
    committed = true;
    return { ok: true, bookingId: id, status, commitTime: result?.commitTime || null };
  } catch (error) {
    if (transaction && !committed) {
      try { await client.rollback(transaction); } catch { /* preserve original failure */ }
    }
    throw error;
  }
}
