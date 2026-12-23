import { replaceAll } from "./db.js";
import { artwork, identify, identifyByName } from "./igdb.js";
import { normaliseTitle } from "./match.js";

// Portrait covers for the Discover catalogue. GeForce NOW's own art is square,
// so it is only the fallback. Kept apart from gfn_entry, which every GeForce
// NOW Sync replaces, and keyed by title like the rest of Discover.
//
// Another game's cover is worse than a blurred one, so only two answers count:
//   - a Steam appid. NVIDIA's list gives one outright; otherwise it is the
//     appid for the title, trusted only where GeForce NOW lists the title under
//     Steam. Elsewhere it may be a different game with the same name.
//   - IGDB's own name for exactly one game. Alternative names are not used:
//     one game's alias is often another's title.
const PENDING = `SELECT g.norm_title, min(g.title) AS title,
              coalesce(
                (SELECT n.steam_appid FROM gfn_entry n WHERE n.norm_title = g.norm_title AND n.steam_appid IS NOT NULL LIMIT 1),
                (SELECT a.appid FROM steam_app a
                  WHERE a.norm_title = g.norm_title
                    AND EXISTS (SELECT 1 FROM gfn_entry s WHERE s.norm_title = g.norm_title AND s.store = 'STEAM'))
              ) AS appid
         FROM gfn_entry g
        WHERE g.steam_appid IS NULL
          AND g.store IS NOT NULL AND g.store NOT IN ('NONE', 'UNKNOWN')
          AND g.norm_title NOT IN (SELECT norm_title FROM catalogue_cover WHERE asked_at > ?)
        GROUP BY g.norm_title`;

// Misses are remembered as well as hits, and both are asked again after a
// month: IGDB gains covers, and replaces the ones it has.
const KEEP_DAYS = 30;
export const pendingCovers = (db, now = Date.now()) =>
  db.prepare(PENDING).all(new Date(now - KEEP_DAYS * 86_400_000).toISOString());

export const coverCounts = (db) =>
  db
    .prepare(
      `SELECT count(DISTINCT g.norm_title) AS titles,
              count(DISTINCT CASE WHEN c.cover_url IS NOT NULL THEN g.norm_title END) AS tall
         FROM gfn_entry g LEFT JOIN catalogue_cover c ON c.norm_title = g.norm_title
        WHERE g.steam_appid IS NULL AND g.store IS NOT NULL AND g.store NOT IN ('NONE', 'UNKNOWN')`,
    )
    .get();

// The whole catalogue is about thirty requests, paced to IGDB's limit by
// igdb.js. Nothing is written until every answer is in, so an outage partway
// leaves the titles pending rather than recorded as having no cover.
export async function fetchCovers(db) {
  const pending = pendingCovers(db);
  if (pending.length === 0) return;

  const byAppid = await identify(db, "steam", [...new Set(pending.map((t) => t.appid).filter(Boolean))]);
  const unknown = pending.filter((t) => !byAppid.has(t.appid));
  // IGDB writes titles without the marks a publisher adds, and compares exactly.
  const plain = (title) => title.replace(/[™®©]/g, "").replace(/\s+/g, " ").trim();
  const byName = await identifyByName(db, unknown.map((t) => plain(t.title)), normaliseTitle, { aliases: false });

  const idOf = (t) => (byAppid.get(t.appid) ?? byName.get(t.norm_title))?.igdb_id;
  const art = await artwork(db, [...new Set(pending.map(idOf).filter(Boolean))]);

  const save = db.prepare("INSERT OR REPLACE INTO catalogue_cover (norm_title, cover_url, asked_at) VALUES (?, ?, ?)");
  const now = new Date().toISOString();
  replaceAll(db, () => {
    for (const t of pending) save.run(t.norm_title, art.get(idOf(t))?.cover_url ?? null, now);
  });
}
