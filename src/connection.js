// The stored state of each outside source: its credential, where it needs one,
// and whether it last worked. Callers say what happened; only this module knows
// what that does to the row — including that there may not be one yet, which is
// how a refused first login used to disappear without a word.
export function credential(db, store) {
  const row = db.prepare("SELECT * FROM store_credential WHERE store = ?").get(store);
  return row ? { ...row, data: row.data ? JSON.parse(row.data) : null } : null;
}

export function saveCredential(db, store, data) {
  db.prepare(
    `INSERT INTO store_credential (store, data, status) VALUES (?, ?, 'connected')
       ON CONFLICT (store) DO UPDATE SET data = excluded.data, status = 'connected', last_error = NULL`,
  ).run(store, JSON.stringify(data));
}

// It answered. `syncedAt` dates a completed Sync; a source with no Sync of its
// own (IGDB) leaves it out and keeps whatever date it had.
export function succeeded(db, source, syncedAt = null) {
  db.prepare(
    `INSERT INTO store_credential (store, status, last_synced_at) VALUES (?, 'connected', ?)
       ON CONFLICT (store) DO UPDATE SET status = 'connected', last_error = NULL,
             last_synced_at = coalesce(excluded.last_synced_at, last_synced_at)`,
  ).run(source, syncedAt);
}

// An expired login is a different problem from a broken source: it needs you,
// not a retry. The credential and the last good Sync's date are both kept.
export function failed(db, source, err) {
  db.prepare(
    `INSERT INTO store_credential (store, status, last_error) VALUES (?, ?, ?)
       ON CONFLICT (store) DO UPDATE SET status = excluded.status, last_error = excluded.last_error`,
  ).run(source, err.reauth ? "needs_reauth" : "error", err.message);
}

export function connections(db) {
  return db.prepare("SELECT * FROM store_credential ORDER BY store").all();
}

// A Store whose data is old enough to be misleading. GeForce NOW moves fastest
// — NVIDIA adds and drops titles weekly — so it goes stale soonest.
const STALE_DAYS = { gfn: 7 };
const DEFAULT_STALE_DAYS = 30;

export function staleSources(db, now = Date.now()) {
  return db
    // igdb and ggdeals are credentials for services, not Stores with a Sync:
    // nothing ever stamps last_synced_at on them, so they are never stale.
    // A Store whose first login was refused was never connected, so there is
    // nothing to be stale: the Connect page has the reason.
    .prepare(
      `SELECT store, status, last_synced_at FROM store_credential
        WHERE store NOT IN ('igdb', 'ggdeals')
          AND NOT (data IS NULL AND last_synced_at IS NULL AND store <> 'gfn')`,
    )
    .all()
    .map((row) => {
      const days = row.last_synced_at ? (now - Date.parse(row.last_synced_at)) / 86_400_000 : Infinity;
      return { ...row, days: Math.floor(days) };
    })
    .filter((row) => row.status === "needs_reauth" || row.days >= (STALE_DAYS[row.store] ?? DEFAULT_STALE_DAYS));
}
