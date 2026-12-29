import { cutShort, priceWriter, replaceCatalogue } from "./sweep.js";

const OWNED = "https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/";

// Steam returns an empty `response` object — not an error — when the account's
// game details are private. Treat that as a connection problem, not zero games.
export async function fetchOwnedGames({ api_key, steam_id }) {
  const url = `${OWNED}?key=${encodeURIComponent(api_key)}&steamid=${encodeURIComponent(steam_id)}&include_appinfo=1&include_played_free_games=1&format=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Steam returned ${res.status} ${res.statusText}`);

  const { response } = await res.json();
  if (!response?.games) {
    throw new Error(
      "Steam returned no game list. Set your profile's Game Details to Public, or check the SteamID.",
    );
  }
  return response.games.map((g) => ({
    store_game_id: String(g.appid),
    store_title: g.name,
    playtime_minutes: g.playtime_forever ?? 0,
  }));
}

const APPDETAILS = "https://store.steampowered.com/api/appdetails";

// Steam writes the date as prose and localises it — "3 Aug, 2023", "Q1 2026",
// or a bare year for an old title — so the year is the only part worth reading.
const releaseYear = (data) =>
  Number(String(data?.release_date?.date ?? "").match(/\b(?:19|20)\d{2}\b/)?.[0]) || null;

// Steam's storefront API is undocumented and rate limited to roughly 200
// requests per 5 minutes, so appids are fetched once and remembered — misses
// included, since a game without a Metacritic score will not grow one.
export async function fetchMetacritic(db, { limit = 250, delay = 1600 } = {}) {
  const pending = db.prepare(`${PENDING} ORDER BY pri LIMIT ?`).all(limit);

  const remember = db.prepare(
    "INSERT OR REPLACE INTO steam_rating (appid, score, url, year, year_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?)",
  );

  let found = 0;
  for (const [i, row] of pending.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, delay));
    try {
      const res = await fetch(`${APPDETAILS}?appids=${row.appid}&filters=basic,metacritic,release_date&cc=au`);
      // 429 means the window is exhausted: stop and keep what we have rather
      // than hammering, since the rest can be picked up on the next Sync.
      if (res.status === 429) break;
      if (!res.ok) continue;

      const data = (await res.json())?.[row.appid]?.data;
      const m = data?.metacritic ?? null;
      const now = new Date().toISOString();
      remember.run(row.appid, m?.score ?? null, m?.url ?? null, releaseYear(data), now, now);
      if (m?.score) found++;
    } catch {
      // A single failed appid is not worth failing a Sync over; it stays
      // pending and is retried next time.
    }
  }
  return { asked: pending.length, found, remaining: pendingCount(db) };
}

// What still needs a score: the Steam Entitlements you own, then the Steam
// titles in the Discover catalogue. Scoped through gfn_entry the way pricing
// is — steam_app holds the whole of Steam, which is a hundred thousand appids
// nobody will ever look at. Owned appids sort first (pri 0): one request each
// at ~1.6s, so the Library's own scores must not queue behind the catalogue's.
// ponytail: one appid per request is Steam's own limit; a batched endpoint for
// metacritic would replace this whole sweep if one ever appears.
const PENDING = `SELECT appid, min(pri) AS pri FROM (
         SELECT store_game_id AS appid, 0 AS pri FROM entitlement WHERE store = 'steam'
          UNION ALL
         SELECT a.appid, 1 FROM gfn_entry g
           JOIN steam_app a ON a.norm_title = g.norm_title
          WHERE g.store = 'STEAM'
       )
       WHERE appid NOT IN (SELECT appid FROM steam_rating WHERE year_at IS NOT NULL)
       GROUP BY appid`;

export const pendingCount = (db) =>
  db.prepare(`SELECT count(*) c FROM (${PENDING})`).get().c;

// Steam's catalogue, used to turn a GeForce NOW title into an appid so it can
// be priced. Needs the API key.
export async function syncAppIds(db, { api_key }) {
  const products = [];
  let last = 0;
  for (let page = 0; page < 40; page++) {
    const url = `https://api.steampowered.com/IStoreService/GetAppList/v1/?key=${encodeURIComponent(api_key)}&include_games=true&max_results=50000&last_appid=${last}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Steam app list returned ${res.status} ${res.statusText}`);
    const { response } = await res.json();

    for (const app of response?.apps ?? []) products.push({ id: String(app.appid), title: app.name });
    if (!response?.have_more_results) break;
    last = response.last_appid;
  }
  return replaceCatalogue(db, "steam", products);
}

// Everything a panel can show a price history for: the whole GeForce NOW
// catalogue and every Game you own. Your own Steam copies go by their appid,
// which prices the ones whose title is claimed by two products.
export const PRICED_APPIDS = `SELECT a.appid FROM gfn_entry g JOIN steam_app a ON a.norm_title = g.norm_title
          UNION
         SELECT a.appid FROM game g JOIN steam_app a ON a.norm_title = g.norm_title WHERE g.is_game = 1
          UNION
         SELECT store_game_id FROM entitlement WHERE store = 'steam'`;

// appdetails takes 100 appids at a time when asked only for price, so the
// whole catalogue costs about thirty requests rather than three thousand.
//
// A batch that goes unanswered keeps the prices it had, and the run ends by
// saying how many: those prices are old, and nothing else would show it.
export async function fetchPrices(db, { delay = 1200 } = {}) {
  const appids = db.prepare(PRICED_APPIDS).all().map((r) => r.appid);

  const save = priceWriter(db, "steam");
  let priced = 0;
  let answered = 0;
  for (let i = 0; i < appids.length; i += 100) {
    const batch = appids.slice(i, i + 100);
    if (i > 0) await new Promise((r) => setTimeout(r, delay));
    const res = await fetch(
      `${APPDETAILS}?appids=${batch.join(",")}&filters=price_overview&cc=au&l=en`,
    );
    if (res.status === 429) break;
    if (!res.ok) continue;

    // Steam also answers a request it will not serve with a bare `null`. That
    // is no answer, not a hundred titles that lost their price.
    const json = await res.json().catch(() => null);
    if (!json) continue;
    answered += batch.length;
    for (const appid of batch) {
      const p = json[appid]?.data?.price_overview;
      // A free or unpriced app is recorded as a null price, not skipped, so it
      // is not re-asked on every refresh.
      save(appid, p && {
        currency: p.currency,
        final_cents: p.final,
        initial_cents: p.initial,
        discount_percent: p.discount_percent,
        formatted: p.final_formatted,
      });
      if (p?.final != null) priced++;
    }
  }
  if (answered < appids.length) throw new Error(cutShort("Steam", answered, appids.length));
  return { asked: appids.length, priced };
}
