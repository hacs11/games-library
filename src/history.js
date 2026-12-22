import { CATALOGUES } from "./sweep.js";

// What each Store has charged, kept as changes: a row is written when a price
// differs from the last one, so a daily refresh of ten thousand products adds
// only what moved. Rows are keyed by the Store's own product id, not by title,
// so they outlive a renamed product and a rebuilt title→id table.
//
// Unlike catalogue_price this cannot be fetched again once lost: no Store will
// say what it charged last month (docs/adr/0007).
export function historyWriter(db, store, at) {
  const last = db.prepare(
    "SELECT final_cents, initial_cents FROM price_history WHERE store = ? AND store_id = ? ORDER BY seen_at DESC LIMIT 1",
  );
  const add = db.prepare(
    `INSERT OR REPLACE INTO price_history (store, store_id, seen_at, currency, final_cents, initial_cents, discount_percent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  return (id, p) => {
    const now = p?.final_cents ?? null;
    const before = last.get(store, id);
    // A product that has never had a price has no history to end.
    if (!before && now === null) return;
    if (before && before.final_cents === now && (now === null || before.initial_cents === (p.initial_cents ?? null))) return;
    add.run(store, id, at, p?.currency ?? null, now, p?.initial_cents ?? null, p?.discount_percent ?? null);
  };
}

// The product each priced Store sells this title as. A copy you own names its
// product exactly; otherwise the title→id table does.
function products(db, normTitle, entitlements) {
  return Object.entries(CATALOGUES).flatMap(([store, { table, id }]) => {
    const priced = db.prepare("SELECT 1 FROM price_history WHERE store = ? AND store_id = ? LIMIT 1");
    const owned = entitlements.find((e) => e.store === store && priced.get(store, String(e.store_game_id)));
    const store_id = owned
      ? String(owned.store_game_id)
      : db.prepare(`SELECT ${id} AS id FROM ${table} WHERE norm_title = ?`).get(normTitle)?.id;
    return store_id ? [{ store, store_id }] : [];
  });
}

// Every priced Store's history for one title, Stores GeForce NOW cannot stream
// it from included: this is what the game has cost, not where to buy it, so
// `streams` says which is which rather than hiding any (docs/adr/0007).
export function priceHistory(db, normTitle, entitlements = []) {
  const listed = new Set(
    db.prepare("SELECT DISTINCT store FROM gfn_entry WHERE norm_title = ?").all(normTitle).map((r) => r.store),
  );
  return products(db, normTitle, entitlements).flatMap(({ store, store_id }) => {
    const changes = db
      .prepare(
        `SELECT seen_at, currency, final_cents, initial_cents, discount_percent
           FROM price_history WHERE store = ? AND store_id = ? ORDER BY seen_at`,
      )
      .all(store, store_id);
    if (changes.length === 0) return [];
    const checked = db
      .prepare("SELECT fetched_at FROM catalogue_price WHERE store = ? AND store_id = ?")
      .get(store, store_id)?.fetched_at;
    return [{
      store,
      streams: listed.has(store.toUpperCase()),
      changes,
      checked: checked ?? changes.at(-1).seen_at,
      low: Math.min(...changes.filter((c) => c.final_cents !== null).map((c) => c.final_cents)),
    }];
  });
}
