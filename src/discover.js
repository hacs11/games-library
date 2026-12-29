import { CATALOGUES } from "./sweep.js";

// GeForce NOW games you cannot stream yet, where you could buy them and for how
// much: the ones you do not own, and the ones you own only on a Store they do
// not stream from.

// Cheapest and biggest-saving sorts put the unpriced titles last: a title with
// no price is not a bargain, it is an unknown.
const DISCOVER_SORTS = {
  discount: "best_discount DESC,",
  rating: "rating IS NULL, rating DESC,",
  price: "best_price IS NULL, best_price,",
  saving: "best_saving DESC,",
};

// A price is only shown for a Store that GeForce NOW actually lists this title
// under. Support is per-Entitlement (docs/adr/0003): buying it on GOG when only
// the Steam variant streams would be a purchase that does not stream, so the
// cheaper price of a Store you cannot stream from is worse than no price.

// With a Store filter on, the deal signals must answer the question the filter
// asks: "on sale" and the deal sorts mean on sale at *that* Store. A Steam
// discount surfacing under an Xbox filter is a sale you cannot take — the same
// mistake sells() prevents across GeForce NOW, one level in.
const picked = (catalogueStore, col) => `CASE WHEN :store IN ('', '${catalogueStore}') THEN ${col} END`;

// The priced Stores, each with the name GeForce NOW's catalogue gives it. Every
// price column and join below is built from this one list, so a Store cannot be
// priced without also being gated by sells() and picked().
const PRICED = Object.entries(CATALOGUES).map(([store, at]) => ({ store, listed: store.toUpperCase(), ...at }));
const each = (sql) => PRICED.map(sql).join(", ");

// The price rows join on norm_title, so their columns are identical across
// every row of a group — a bare aggregate over them picks the one value there is.
const PRICE_COLUMNS = `${each(
  ({ store: s }) => `max(${s}.formatted) AS ${s}_price, max(${s}.discount_percent) AS ${s}_discount, max(${s}.final_cents) AS ${s}_cents`,
)},
              max(${each(({ store, listed }) => `coalesce(${picked(listed, `${store}.discount_percent`)}, 0)`)}) AS best_discount,
              nullif(min(${each(({ store, listed }) => `coalesce(${picked(listed, `${store}.final_cents`)}, 1e15)`)}), 1e15) AS best_price,
              max(${each(({ store, listed }) => `coalesce(${picked(listed, `${store}.initial_cents - ${store}.final_cents`)}, 0)`)}) AS best_saving`;

// The `sells` clause is what keeps a price tied to a Store you could actually
// stream from. Without it a GOG sale leaks into best_discount and badges a
// Steam-only title "-95%" next to Steam's full price.
const sells = (catalogueStore) =>
  `EXISTS (SELECT 1 FROM gfn_entry v WHERE v.norm_title = g.norm_title AND v.store = '${catalogueStore}')`;

const PRICE_JOINS = PRICED.map(
  ({ store, listed, table, id }) => `LEFT JOIN ${table} ${store}_id ON ${store}_id.norm_title = g.norm_title AND ${sells(listed)}
         LEFT JOIN catalogue_price ${store} ON ${store}.store = '${store}' AND ${store}.store_id = ${store}_id.${id}`,
).join("\n         ");

// The operating systems each Store's product installs on, held to the same two
// rules as its price: only a Store GeForce NOW lists the title under (the
// joins), and only the one a Store filter names (docs/adr/0008). Epic publishes
// nothing for a game you do not own, so its row has no columns here. The Xbox
// catalogue is Play Anywhere only, so being in it is the answer.
const SYSTEM_COLUMNS = `max(steam_os.windows) AS steam_windows, max(steam_os.mac) AS steam_mac,
              max(gog_os.windows) AS gog_windows, max(gog_os.mac) AS gog_mac,
              max(xbox_id.product_id IS NOT NULL) AS xbox_windows`;

// GeForce NOW's own appid covers a title the Steam resolver dropped as
// ambiguous, as it does for the Market Low. It is a Steam listing by itself, so
// it needs no sells().
const SYSTEM_JOINS = `LEFT JOIN store_system steam_os ON steam_os.store = 'steam' AND steam_os.store_id = coalesce(steam_id.appid, mn.steam_appid)
         LEFT JOIN store_system gog_os ON gog_os.store = 'gog' AND gog_os.store_id = gog_id.product_id`;

const systemsOf = (r) => ({
  ...(r.steam_windows != null && { steam: { windows: r.steam_windows, mac: r.steam_mac } }),
  ...(r.gog_windows != null && { gog: { windows: r.gog_windows, mac: r.gog_mac } }),
  ...(r.xbox_windows && { xbox: { windows: 1, mac: 0 } }),
});

// Whether a title answers the operating system filter. Unknown is no Store
// having said; one Store that has is enough to know something.
const runsOn = (t, os, store) => {
  if (!os) return true;
  const said = Object.entries(t.systems).filter(([s]) => !store || s === store.toLowerCase());
  return os === "unknown" ? said.length === 0 : said.some(([, systems]) => systems[os]);
};

// Metacritic's score for the Steam listing, reused for the catalogue. Unlike a
// price this is NOT gated by sells(): a review score is a property of the Game,
// not of the Store you would buy it from, so the Steam score stands even for a
// title GeForce NOW lists under GOG alone. Contrast PRICE_JOINS above.
const RATING_COLUMNS = `max(r.score) AS rating,
              max(r.url) AS rating_url,
              max(r.year) AS year`;

const RATING_JOIN = `LEFT JOIN steam_app ra ON ra.norm_title = g.norm_title
         LEFT JOIN steam_rating r ON r.appid = ra.appid`;

// The Market Low: cheapest anywhere and its all-time low, from gg.deals. Like
// the rating and unlike the prices above it is NOT gated by sells(), because it
// names no Store — and for the same reason it must never be badged as a
// discount on a store row or folded into best_discount (docs/adr/0006). The
// appid comes from the title→appid table, or from GeForce NOW's own NVIDIA rows
// for a title the resolver dropped as ambiguous.
const MARKET_COLUMNS = `max(ml.retail_cents) AS market_retail,
              max(ml.keyshop_cents) AS market_keyshop,
              max(ml.retail_low_cents) AS market_retail_low,
              max(ml.keyshop_low_cents) AS market_keyshop_low,
              max(ml.currency) AS market_currency,
              max(ml.url) AS market_url`;

// The one thing about a Market Low the grid may carry: whether the retail
// cheapest-anywhere is sitting at its all-time low. A boolean, not a figure —
// the grid has nowhere to put gg.deals' attribution link, and the panel does.
// gg.deals reports the current price *as* the historical low when the current
// price is the low, so equality is the signal. Retail only: a keyshop is a
// reseller of keys, its low is noisier, and it is not a Store price at all
// (docs/adr/0006).
//
// A title this app can price nowhere is not marked, however low gg.deals says
// the market is: there is no price on the tile for the mark to be a claim
// about, and nothing to buy at it. The test is any store price, not the
// filtered `best_price` — the store filter must not decide whether a storeless
// figure counts.
const AT_RETAIL_LOW = `(max(ml.retail_cents) IS NOT NULL
                AND max(ml.retail_cents) <= max(ml.retail_low_cents)
                AND coalesce(${each(({ store }) => `max(${store}.formatted)`)}) IS NOT NULL) AS at_retail_low`;

const MARKET_JOIN = `LEFT JOIN steam_app ma ON ma.norm_title = g.norm_title
         LEFT JOIN gfn_entry mn ON mn.norm_title = g.norm_title AND mn.steam_appid IS NOT NULL
         LEFT JOIN market_low ml ON ml.appid = coalesce(ma.appid, mn.steam_appid)`;

// Games you own on no Store GeForce NOW streams them from. Support belongs to
// the Entitlement (docs/adr/0003), so owning it on GOG does not make the Steam
// copy that streams any less of a suggestion. A title the catalogue lists under
// a Store you do own it on is left out: that is a badge the title match missed,
// not a copy to buy.
const OWNED_ELSEWHERE = `SELECT o.norm_title FROM game o
             WHERE o.is_game = 1
               AND NOT EXISTS (
                 SELECT 1 FROM game s JOIN entitlement e ON e.game_id = s.id
                  WHERE s.norm_title = o.norm_title
                    AND (e.gfn_status = 'AVAILABLE'
                         OR EXISTS (SELECT 1 FROM gfn_entry v WHERE v.norm_title = o.norm_title AND v.store = upper(e.store))))`;

// One row per catalogue title, for the grid and the panel alike.
const titles = (extra = "") => `SELECT g.norm_title,
              min(g.title) AS title,
              coalesce((SELECT c.cover_url FROM catalogue_cover c WHERE c.norm_title = g.norm_title), max(g.image_url)) AS cover_url,
              max(g.genres) AS genres,
              max(g.publisher) AS studio,
              group_concat(DISTINCT g.store) AS stores,
              EXISTS (SELECT 1 FROM watchlist w WHERE w.norm_title = g.norm_title) AS watched,
              (SELECT group_concat(DISTINCT e.store) FROM game o JOIN entitlement e ON e.game_id = o.id
                WHERE o.norm_title = g.norm_title AND o.is_game = 1) AS owned_on,
              ${PRICE_COLUMNS},
              ${RATING_COLUMNS},
              ${SYSTEM_COLUMNS},
              ${extra}
              ${AT_RETAIL_LOW}
         FROM gfn_entry g
         ${PRICE_JOINS}
         ${RATING_JOIN}
         ${MARKET_JOIN}
         ${SYSTEM_JOINS}`;

function readable(r) {
  return {
    ...r,
    stores: r.stores.split(",").sort(),
    prices: PRICED.map(({ store }) => ({
      store, formatted: r[`${store}_price`], discount: r[`${store}_discount`], cents: r[`${store}_cents`],
    })).filter((p) => p.formatted),
    systems: systemsOf(r),
    // Deliberately its own field and not a member of `prices`: nothing that
    // renders a store row may reach it (docs/adr/0006).
    market:
      r.market_retail != null || r.market_keyshop != null
        ? {
            retail: r.market_retail,
            keyshop: r.market_keyshop,
            retail_low: r.market_retail_low,
            keyshop_low: r.market_keyshop_low,
            currency: r.market_currency,
            url: r.market_url,
          }
        : null,
    at_retail_low: !!r.at_retail_low,
    best_discount: r.best_discount || null,
    watched: !!r.watched,
    owned_on: r.owned_on?.split(",").sort() ?? [],
  };
}

// The quick views. Each is counted on its own under every other filter, so a
// number is what clicking it alone would show — and on sale under a Store
// filter is on sale at that Store, because best_discount is already picked().
const VIEWS = {
  sale: (t) => t.best_discount > 0,
  low: (t) => t.at_retail_low,
  watch: (t) => t.watched,
  elsewhere: (t) => t.owned_on.length > 0,
};

// Games you already own somewhere stay out of the way unless they are what was
// asked for — or were starred, which is asking.
const show = (all, views) => {
  const on = Object.keys(VIEWS).filter((view) => views[view]);
  return all.filter((t) => (views.elsewhere || views.watch || !VIEWS.elsewhere(t)) && on.every((view) => VIEWS[view](t)));
};

// Everything the Discover page shows, from one query: the titles (`limit` 0 for
// all of them), how many match in total, and what each quick view would hold.
//
// The NVIDIA appid rows are excluded: they are a Steam-only supplement to the
// same catalogue and would double every Steam entry.
export function discover(db, { q = "", store = "", os = "", sort = "", genre = "", studio = "", minScore = 0, minDiscount = 0, maxPrice = 0, ...views } = {}, limit = 0) {
  const everySystem = db
    .prepare(
      `${titles()}
        WHERE g.steam_appid IS NULL
          AND g.store IS NOT NULL
          AND g.store NOT IN ('NONE', 'UNKNOWN')
          AND (g.norm_title NOT IN (SELECT norm_title FROM game) OR g.norm_title IN (${OWNED_ELSEWHERE}))
          AND g.norm_title NOT IN (SELECT gfn_title FROM entitlement WHERE gfn_title IS NOT NULL)
          AND (:q = '' OR g.title LIKE '%' || :q || '%')
          AND (:store = '' OR EXISTS (SELECT 1 FROM gfn_entry s WHERE s.norm_title = g.norm_title AND s.store = :store))
          AND (:genre = '' OR EXISTS (SELECT 1 FROM gfn_entry n WHERE n.norm_title = g.norm_title AND n.genres LIKE '%' || :genre || '%'))
          AND (:studio = '' OR EXISTS (SELECT 1 FROM gfn_entry u WHERE u.norm_title = g.norm_title AND u.publisher = :studio))
        GROUP BY g.norm_title
       HAVING (:minScore = 0 OR rating >= :minScore)
        ORDER BY ${DISCOVER_SORTS[sort] ?? ""} min(g.title) COLLATE NOCASE`,
    )
    .all({ q, store, genre, studio, minScore: Number(minScore) || 0 })
    .map(readable)
    // best_discount and best_price are already picked(), so with a Store filter
    // on these too are about that Store. An unpriced title is under no price.
    .filter((t) => (!minDiscount || t.best_discount >= minDiscount) && (!maxPrice || (t.best_price !== null && t.best_price <= maxPrice * 100)));

  const all = everySystem.filter((t) => runsOn(t, os, store));
  const matching = show(all, views);
  return {
    titles: limit > 0 ? matching.slice(0, limit) : matching,
    total: matching.length,
    // Left out of a Windows or Mac list because nobody has said, not because
    // they do not run there.
    unknown: show(everySystem.filter((t) => runsOn(t, "unknown", store)), views).length,
    tallies: {
      all: show(all, {}).length,
      ...Object.fromEntries(Object.keys(VIEWS).map((view) => [view, show(all, { [view]: true }).length])),
    },
  };
}

// One catalogue title for the Discover panel, keyed by the normalised title
// the rows are grouped on — Discover has no Game row to hang an id off. Only
// here does a Market Low's figure appear, beside the attribution it requires.
export function discoverDetail(db, normTitle) {
  const row = db
    .prepare(`${titles(`${MARKET_COLUMNS},`)} WHERE g.norm_title = :title GROUP BY g.norm_title`)
    .get({ title: String(normTitle), store: "" });
  return row ? readable(row) : null;
}

// Starring is a toggle: the same button both adds and removes.
export function toggleWatch(db, normTitle) {
  const { changes } = db.prepare("DELETE FROM watchlist WHERE norm_title = ?").run(String(normTitle));
  if (changes === 0) {
    db.prepare("INSERT INTO watchlist (norm_title, added_at) VALUES (?, ?)")
      .run(String(normTitle), new Date().toISOString());
  }
  return changes === 0;
}

export const watchCount = (db) => db.prepare("SELECT count(*) c FROM watchlist").get().c;
