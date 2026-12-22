import { replaceAll } from "./db.js";
import {
  applyMetacritic, classifyGames, dropEmptyGames, enrichGames, fillArtwork, hideJunk, matchEntitlements,
  normaliseTitle, rateGames, resolveGame,
} from "./match.js";
import { identify, identifyByName, gameTypes, artwork, criticScores } from "./igdb.js";

// Brings every Game up to date with its Entitlements from what is already
// stored, so it is instant and works with IGDB down. Anything that changes an
// Entitlement or the GeForce NOW catalogue ends here; a caller that picked its
// own steps is how a Sync came to leave new Entitlements with no GeForce NOW
// support.
export function settle(db) {
  replaceAll(db, () => {
    dropEmptyGames(db);
    hideJunk(db);
    applyGfn(db);
    fillArtwork(db);
    applyMetacritic(db);
  });
}

// New Entitlements on one Store: the only change that asks IGDB who they are.
export async function settleArrivals(db, store) {
  await matchEntitlements(db, store, identify, identifyByName);
  await classifyGames(db, gameTypes);
  await enrichGames(db, artwork);
  await rateGames(db, criticScores);
  settle(db);
}

// Confirming locks the Entitlement so no later Sync can re-guess it.
export function confirmMatch(db, entitlementId, title) {
  db.prepare("UPDATE entitlement SET game_id = ?, locked = 1, confidence = 'manual' WHERE id = ?")
    .run(resolveGame(db, title.trim()), Number(entitlementId));
  settle(db);
}

// Merge one Game into another: an explicit decision, so the moved Entitlements
// are locked and no later Sync can split them apart again.
export function mergeGames(db, fromId, intoId) {
  if (!fromId || !intoId || Number(fromId) === Number(intoId)) return false;
  const into = db.prepare("SELECT id FROM game WHERE id = ?").get(Number(intoId));
  if (!into) return false;

  // Both sides are locked, not just the ones that moved: leaving the target
  // unlocked lets a later match reassign it and split the pair from the other
  // end, stranding the Entitlements that were moved onto it.
  db.prepare("UPDATE entitlement SET game_id = ?, locked = 1, confidence = 'manual' WHERE game_id IN (?, ?)")
    .run(Number(intoId), Number(fromId), Number(intoId));
  settle(db);
  return true;
}

// Pentanet's appStore values for the Stores we sync.
const GFN_STORE = { steam: "STEAM", gog: "GOG", epic: "EPIC", xbox: "XBOX" };

// Pentanet's variant ids are NVIDIA's own, not store ids, so there is nothing
// to match on but the title — per store, never across. Stores rename their
// products, though, so the Entitlement's own title is only the first one tried.
function applyGfn(db) {
  const byTitle = new Map();
  const byAppid = new Map();
  for (const e of db.prepare("SELECT norm_title, store, steam_appid, status FROM gfn_entry").all()) {
    if (e.steam_appid) byAppid.set(e.steam_appid, { status: e.status, title: e.norm_title });
    if (e.store) byTitle.set(`${e.store} ${e.norm_title}`, { status: e.status, title: e.norm_title });
  }

  // Steam's owned-games list can go on saying "BioShock Remastered" long after
  // its catalogue, and GeForce NOW, say "BioShock: Legacy Edition". The appid is
  // the same in both, so it leads to every name the catalogue has for it.
  const steamTitles = new Map();
  const ownedApps = db.prepare(
    `SELECT appid, norm_title FROM steam_app
      WHERE appid IN (SELECT store_game_id FROM entitlement WHERE store = 'steam')`,
  );
  for (const a of ownedApps.all()) {
    steamTitles.set(a.appid, [...(steamTitles.get(a.appid) ?? []), a.norm_title]);
  }

  const update = db.prepare("UPDATE entitlement SET gfn_status = ?, gfn_title = ? WHERE id = ?");
  for (const row of db.prepare("SELECT id, store, store_game_id, store_title, gfn_title FROM entitlement").all()) {
    // Steam gets the exact appid first and the title as a fallback: the appid
    // list is partial, so a miss there is not an answer.
    const steam = row.store === "steam";
    const titles = [
      normaliseTitle(row.store_title),
      ...((steam && steamTitles.get(row.store_game_id)) || []),
      // The entry it matched before: a Store renaming a product ("BioShock" to
      // "BioShock (2007)") is not GeForce NOW dropping it. An entry that has
      // left the catalogue is not in byTitle, so this cannot outlive it.
      row.gfn_title,
    ];
    const hit =
      (steam ? byAppid.get(row.store_game_id) : null) ??
      titles.map((t) => byTitle.get(`${GFN_STORE[row.store]} ${t}`)).find(Boolean);
    update.run(hit?.status ?? null, hit?.title ?? null, row.id);
  }
}
