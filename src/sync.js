import { credential, failed, succeeded } from "./connection.js";
import { systemWriter } from "./systems.js";
import { settleArrivals } from "./settle.js";
import { fetchOwnedGames as steam } from "./steam.js";
import { fetchOwnedGames as gog } from "./gog.js";
import { fetchOwnedGames as epic } from "./epic.js";

const FETCHERS = { steam, gog, epic };

// Each Store syncs alone: a failure marks that Store and leaves every other
// Store's Entitlements untouched. Entitlements that stop appearing keep their
// old last_seen and are never deleted.
export async function syncStore(db, store, fetcher = FETCHERS[store]) {
  const cred = credential(db, store);
  if (!cred?.data) throw new Error(`${store} is not connected`);

  try {
    return await sync(db, store, fetcher, cred);
  } catch (err) {
    // Recorded wherever it happened — the fetch or the matching after it — so
    // the Connect page says why.
    failed(db, store, err);
    throw err;
  }
}

async function sync(db, store, fetcher, cred) {
  const entitlements = await fetcher(cred.data, db);

  const now = new Date().toISOString();
  const upsert = db.prepare(
    `INSERT INTO entitlement (store, store_game_id, store_title, alt_id, playtime_minutes, first_seen, last_seen)
          VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (store, store_game_id) DO UPDATE SET
          store_title      = excluded.store_title,
          alt_id           = excluded.alt_id,
          playtime_minutes = coalesce(excluded.playtime_minutes, entitlement.playtime_minutes),
          last_seen   = excluded.last_seen`,
  );

  // game_id is not touched here: matchEntitlements owns the assignment, and
  // re-matches every unlocked row anyway. Clearing it first would drop those
  // Games from the Library for as long as IGDB takes to answer — and for good,
  // if the process dies in between.
  const saveSystems = systemWriter(db, store);
  for (const e of entitlements) {
    if (e.systems) saveSystems(e.store_game_id, e.systems);
    upsert.run(store, e.store_game_id, e.store_title, e.alt_id ?? null, e.playtime_minutes ?? null, now, now);
  }

  await settleArrivals(db, store);
  succeeded(db, store, now);

  return entitlements.length;
}
