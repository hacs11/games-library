import { PRICED_APPIDS } from "./steam.js";

// Which operating systems a Store's copy of a Game installs on. It belongs to
// the Store's product, not the Game: one Store can sell a Mac build that
// another does not (docs/adr/0008). Streaming is not in here; GeForce NOW
// playing a Game on a Mac does not make it a Mac game.
//
// No row, or a row of nulls, is a Store that has not said. That is not a no.
export const SYSTEMS = { windows: "Windows", mac: "Mac" };

// `systems` is { windows, mac }, or null for a product that was asked about and
// gave no answer. A null never erases an answer already held: Steam stops
// describing a delisted game, but the copy you own still installs.
export function systemWriter(db, store) {
  const save = db.prepare(
    `INSERT INTO store_system (store, store_id, windows, mac, asked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (store, store_id) DO UPDATE SET
       windows  = coalesce(excluded.windows, windows),
       mac      = coalesce(excluded.mac, mac),
       asked_at = excluded.asked_at`,
  );
  const now = new Date().toISOString();
  const bit = (systems, name) => (systems ? Number(!!systems[name]) : null);
  return (id, systems) => save.run(store, String(id), bit(systems, "windows"), bit(systems, "mac"), now);
}

const KEEP_DAYS = 30;
// Built when asked, not on load: steam.js and this module import each other by
// way of db.js.
const pending = () => `SELECT appid FROM (
          ${PRICED_APPIDS}
          UNION
         SELECT steam_appid FROM gfn_entry WHERE steam_appid IS NOT NULL
       )
       WHERE appid NOT IN (SELECT store_id FROM store_system WHERE store = 'steam' AND asked_at > ?)`;

export const pendingSystems = (db, now = Date.now()) =>
  db.prepare(pending()).all(new Date(now - KEEP_DAYS * 86_400_000).toISOString()).map((r) => r.appid);

const ITEMS = "https://api.steampowered.com/IStoreBrowseService/GetItems/v1/";

// Steam's own storefront service: no key, and many appids to a request where
// appdetails takes one. GOG and Epic say theirs in answers already being
// fetched, so only Steam needs asking.
export async function fetchSteamSystems(db, { delay = 1200 } = {}) {
  const appids = pendingSystems(db);
  const save = systemWriter(db, "steam");
  for (let i = 0; i < appids.length; i += 100) {
    if (i > 0) await new Promise((r) => setTimeout(r, delay));
    const batch = appids.slice(i, i + 100);
    const input = {
      ids: batch.map((appid) => ({ appid: Number(appid) })),
      context: { language: "english", country_code: "AU" },
      data_request: { include_platforms: true },
    };
    const res = await fetch(`${ITEMS}?input_json=${encodeURIComponent(JSON.stringify(input))}`);
    if (!res.ok) throw new Error(`Steam store items returned ${res.status} ${res.statusText}`);
    const items = (await res.json())?.response?.store_items;
    // An empty answer is Steam not answering, not a hundred delisted games.
    if (!items?.length) throw new Error("Steam store items came back empty");
    const said = new Map(items.map((item) => [String(item.appid ?? item.id), item.platforms]));
    for (const appid of batch) {
      const p = said.get(appid);
      // Steam leaves out what is false, so neither being true is no answer.
      save(appid, p?.windows || p?.mac ? p : null);
    }
  }
}

// Every Xbox Entitlement and catalogue row is Play Anywhere, which is a Windows
// build by definition and never a Mac one (docs/adr/0002).
export const ENTITLEMENT_SYSTEMS = `SELECT e.id, e.game_id, e.store,
              CASE e.store WHEN 'xbox' THEN 1 ELSE o.windows END AS windows,
              CASE e.store WHEN 'xbox' THEN 0 ELSE o.mac END AS mac
         FROM entitlement e
         LEFT JOIN store_system o ON o.store = e.store AND o.store_id = e.store_game_id`;
