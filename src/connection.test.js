import { test } from "node:test";
import assert from "node:assert/strict";
import { open } from "./db.js";
import { credential, failed, saveCredential, staleSources, succeeded } from "./connection.js";

// The row does not exist until a login has worked once, and an UPDATE of a
// missing row succeeds silently: the Connect page went on saying "Not connected".
test("a refused first login is recorded, though there is no Connection yet", () => {
  const db = open(":memory:");
  failed(db, "gog", Object.assign(new Error("GOG login failed (400)"), { reauth: true }));

  const row = credential(db, "gog");
  assert.deepEqual([row.status, row.last_error, row.data], ["needs_reauth", "GOG login failed (400)", null]);
  assert.deepEqual(staleSources(db), [], "never connected, so the Library does not nag about it");
});

test("a failure keeps the credential and the last good Sync, and a success clears it", () => {
  const db = open(":memory:");
  saveCredential(db, "steam", { api_key: "k" });
  const at = new Date().toISOString();
  succeeded(db, "steam", at);
  failed(db, "steam", new Error("Steam returned 503"));

  let row = credential(db, "steam");
  assert.deepEqual([row.status, row.last_synced_at, row.data.api_key], ["error", at, "k"]);

  succeeded(db, "steam");
  row = credential(db, "steam");
  assert.deepEqual([row.status, row.last_error, row.last_synced_at], ["connected", null, at]);
});
