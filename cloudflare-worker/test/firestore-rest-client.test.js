// Mock-only transport tests: no real Firebase project or credentials are contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { createFirestoreRestClient } from "../src/firestore-rest-client.js";

function response(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return data === null ? "" : JSON.stringify(data); }
  };
}

test("runs Firestore REST transaction requests with one transaction ID", async () => {
  const calls = [];
  const client = createFirestoreRestClient({
    projectId: "moshtariar-test-2026",
    getAccessToken: async () => "short-lived-test-token",
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init });
      if (url.includes(":beginTransaction")) return response({ transaction: "tx-123" });
      if (url.includes(":batchGet")) return response([{ found: { name: "projects/moshtariar-test-2026/databases/(default)/documents/vendors/vendor-1" } }]);
      if (url.includes(":runQuery")) return response([{ document: { name: "sample" } }]);
      if (url.includes(":commit")) return response({ writeResults: [{}] });
      if (url.includes(":rollback")) return response({});
      return response({ name: "projects/moshtariar-test-2026/databases/(default)/documents/vendors/vendor-1" });
    }
  });

  const begun = await client.beginTransaction();
  assert.equal(begun.transaction, "tx-123");

  const document = await client.getDocument("vendors/vendor-1", begun.transaction);
  assert.equal(document.name, "projects/moshtariar-test-2026/databases/(default)/documents/vendors/vendor-1");

  const query = await client.runQuery({ from: [{ collectionId: "bookings" }] }, begun.transaction);
  assert.equal(query[0].document.name, "sample");

  await client.commit([{ update: { name: "projects/p/databases/(default)/documents/bookings/b1" } }], begun.transaction);
  await client.rollback(begun.transaction);

  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call.init.headers.authorization, "Bearer short-lived-test-token");
  }
  assert.equal(JSON.parse(calls[1].init.body).transaction, "tx-123");
  assert.deepEqual(JSON.parse(calls[1].init.body).documents, [
    "https://firestore.googleapis.com/v1/projects/moshtariar-test-2026/databases/(default)/documents/vendors/vendor-1"
  ]);
  assert.equal(JSON.parse(calls[2].init.body).transaction, "tx-123");
  assert.equal(JSON.parse(calls[3].init.body).transaction, "tx-123");
  assert.equal(JSON.parse(calls[4].init.body).transaction, "tx-123");
  assert.equal(calls[0].url.pathname.endsWith("/documents:beginTransaction"), true);
  assert.equal(calls[1].url.pathname.endsWith("/documents:batchGet"), true);
  assert.equal(calls[3].url.pathname.endsWith("/documents:commit"), true);
});

test("rejects missing credentials and malformed transaction inputs before network calls", async () => {
  let calls = 0;
  const client = createFirestoreRestClient({
    projectId: "moshtariar-test-2026",
    getAccessToken: async () => "",
    fetchImpl: async () => { calls += 1; return response({}); }
  });

  await assert.rejects(() => client.beginTransaction(), /OAuth access token is required/);
  assert.equal(calls, 0);

  const validClient = createFirestoreRestClient({
    projectId: "moshtariar-test-2026",
    getAccessToken: async () => "token",
    fetchImpl: async () => { calls += 1; return response({}); }
  });
  assert.throws(() => validClient.getDocument("vendors/v1", ""), /transaction is required/);
  assert.throws(() => validClient.runQuery([], "tx"), /structuredQuery must be an object/);
  assert.throws(() => validClient.commit([], "tx"), /writes must be a non-empty array/);
  assert.equal(calls, 0);
});

test("surfaces Firestore REST errors without exposing the bearer token", async () => {
  const client = createFirestoreRestClient({
    projectId: "moshtariar-test-2026",
    getAccessToken: async () => "do-not-leak-this",
    fetchImpl: async () => response({ error: { message: "permission denied", status: "PERMISSION_DENIED" } }, 403)
  });

  await assert.rejects(
    () => client.beginTransaction(),
    error => error.message === "permission denied" &&
      error.status === 403 &&
      error.firestoreStatus === "PERMISSION_DENIED" &&
      !error.message.includes("do-not-leak-this")
  );
});
