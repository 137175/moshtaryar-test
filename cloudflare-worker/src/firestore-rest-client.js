const API_ROOT = "https://firestore.googleapis.com/v1";

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(name + " is required");
  }
  return value.trim();
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * Minimal Firestore REST transaction transport.
 *
 * apiRoot is injectable for local Firestore Emulator integration tests.
 * Production callers must use the default Google API endpoint and supply
 * a short-lived OAuth token provider.
 */
export function createFirestoreRestClient({
  projectId,
  getAccessToken,
  fetchImpl = fetch,
  databaseId = "(default)",
  apiRoot = API_ROOT
}) {
  const project = requiredString(projectId, "projectId");
  if (typeof getAccessToken !== "function") {
    throw new TypeError("getAccessToken must be a function");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  const database = requiredString(databaseId, "databaseId");
  let root = requiredString(apiRoot, "apiRoot");
  while (root.endsWith("/")) root = root.slice(0, -1);
  const parsedRoot = new URL(root);
  if (parsedRoot.protocol !== "https:" && parsedRoot.hostname !== "127.0.0.1" &&
      parsedRoot.hostname !== "localhost") {
    throw new TypeError("apiRoot must use HTTPS except for a local emulator");
  }
  const documentsRoot = root + "/projects/" + encodeURIComponent(project) +
    "/databases/" + encodeURIComponent(database) + "/documents";

  async function request(path, { method = "GET", body, transaction } = {}) {
    const token = requiredString(await getAccessToken(), "OAuth access token");
    const url = new URL(documentsRoot + path);
    if (transaction) url.searchParams.set("transaction", transaction);

    const response = await fetchImpl(url.toString(), {
      method,
      headers: {
        authorization: "Bearer " + token,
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
        // Firestore streaming REST methods (batchGet/runQuery) may return
        // newline-delimited JSON rather than one JSON document.
        try {
          data = text.split(/\\r?\\n/).filter(Boolean).map(line => JSON.parse(line));
        } catch {
          throw new Error("Firestore REST returned invalid JSON");
        }
      }
    }
    if (!response.ok) {
      const error = new Error(data?.error?.message || "Firestore REST request failed (" + response.status + ")");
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
      const documentName = "projects/" + encodeURIComponent(project) +
        "/databases/" + encodeURIComponent(database) + "/documents/" + encodePath(path);

      // The Firestore Emulator has a known hang in GET documents/{id}?transaction=...
      // Use the supported batchGet transaction selector for both emulator and production.
      return request(":batchGet", {
        method: "POST",
        body: { documents: [documentName], transaction: tx }
      }).then(result => {
        const rows = Array.isArray(result) ? result : [result];
        const found = rows.find(row => row?.found)?.found;
        if (found) return found;
        if (rows.some(row => row?.missing)) {
          const error = new Error("Firestore document was not found");
          error.status = 404;
          error.firestoreStatus = "NOT_FOUND";
          throw error;
        }
        throw new Error("Firestore batchGet returned no document result");
      });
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
