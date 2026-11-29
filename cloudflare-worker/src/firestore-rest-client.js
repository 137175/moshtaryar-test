const API_ROOT = "https://firestore.googleapis.com/v1";

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${name} is required`);
  }
  return value.trim();
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * Minimal Firestore REST transaction transport.
 *
 * This module is deliberately not wired into the Worker request handler.
 * Callers must provide a short-lived OAuth token provider and implement
 * all authorization and booking invariants before using privileged writes.
 */
export function createFirestoreRestClient({
  projectId,
  getAccessToken,
  fetchImpl = fetch,
  databaseId = "(default)"
}) {
  const project = requiredString(projectId, "projectId");
  if (typeof getAccessToken !== "function") {
    throw new TypeError("getAccessToken must be a function");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  const database = requiredString(databaseId, "databaseId");
  const documentsRoot = `${API_ROOT}/projects/${encodeURIComponent(project)}/databases/${encodeURIComponent(database)}/documents`;

  async function request(path, { method = "GET", body, transaction } = {}) {
    const token = requiredString(await getAccessToken(), "OAuth access token");
    const url = new URL(`${documentsRoot}${path}`);
    if (transaction) url.searchParams.set("transaction", transaction);

    const response = await fetchImpl(url.toString(), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error("Firestore REST returned invalid JSON");
      }
    }
    if (!response.ok) {
      const error = new Error(data?.error?.message || `Firestore REST request failed (${response.status})`);
      error.status = response.status;
      error.firestoreStatus = data?.error?.status;
      throw error;
    }
    return data;
  }

  return Object.freeze({
    beginTransaction() {
      return request(":beginTransaction", {
        method: "POST",
        body: { options: { readWrite: {} } }
      });
    },

    getDocument(documentPath, transaction) {
      const path = requiredString(documentPath, "documentPath");
      const tx = requiredString(transaction, "transaction");
      return request(`/${encodePath(path)}`, { transaction: tx });
    },

    runQuery(structuredQuery, transaction) {
      const tx = requiredString(transaction, "transaction");
      if (!structuredQuery || typeof structuredQuery !== "object" || Array.isArray(structuredQuery)) {
        throw new TypeError("structuredQuery must be an object");
      }
      return request(":runQuery", {
        method: "POST",
        body: { structuredQuery, transaction: tx }
      });
    },

    commit(writes, transaction) {
      const tx = requiredString(transaction, "transaction");
      if (!Array.isArray(writes) || writes.length === 0) {
        throw new TypeError("writes must be a non-empty array");
      }
      return request(":commit", {
        method: "POST",
        body: { writes, transaction: tx }
      });
    },

    rollback(transaction) {
      const tx = requiredString(transaction, "transaction");
      return request(":rollback", {
        method: "POST",
        body: { transaction: tx }
      });
    }
  });
}
