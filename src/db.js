import { DatabaseSync } from "node:sqlite";
import { ENTITLEMENT_SYSTEMS } from "./systems.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS store_credential (
  store          TEXT PRIMARY KEY,
  data           TEXT,
  status         TEXT NOT NULL DEFAULT 'disconnected',
  last_synced_at TEXT,
  last_error     TEXT
);

CREATE TABLE IF NOT EXISTS game (
  id         INTEGER PRIMARY KEY,
  igdb_id    INTEGER UNIQUE,
  title      TEXT NOT NULL,
  norm_title TEXT NOT NULL,
  is_game    INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS game_norm_title ON game (norm_title);

CREATE TABLE IF NOT EXISTS entitlement (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  store_game_id TEXT NOT NULL,
  store_title   TEXT NOT NULL,
  game_id       INTEGER REFERENCES game(id),
  locked        INTEGER NOT NULL DEFAULT 0,
  first_seen    TEXT NOT NULL,
  last_seen     TEXT NOT NULL,
  gfn_status    TEXT,
  UNIQUE (store, store_game_id)
);

CREATE TABLE IF NOT EXISTS gfn_entry (
  id           INTEGER PRIMARY KEY,
  gfn_id       INTEGER UNIQUE,
  title        TEXT NOT NULL,
  sort_name    TEXT,
  store        TEXT,
  steam_appid  TEXT,
  status       TEXT
);
`;

// Columns added after the fact, so an existing library.db survives a schema
// change without being thrown away.
function addColumn(db, table, definition) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  } catch (err) {
    if (!/duplicate column/i.test(err.message)) throw err;
  }
}

// Each migration runs once, in order, tracked by SQLite's own user_version.
// Everything before this point was expressed as an idempotent bootstrap, which
// is migration 0. Xbox Entitlements are typed by hand and cannot be re-synced,
// so "delete the database and start again" is no longer an available answer.
const MIGRATIONS = [
  (db) => {
    db.exec(SCHEMA);
    addColumn(db, "entitlement", "confidence TEXT");
    addColumn(db, "entitlement", "alt_id TEXT");
    addColumn(db, "gfn_entry", "norm_title TEXT");
  },
  // Records which catalogue entry an Entitlement matched, so the discover page
  // can exclude what you own exactly rather than by guessing at titles again.
  (db) => addColumn(db, "entitlement", "gfn_title TEXT"),
  (db) => {
    addColumn(db, "game", "cover_url TEXT");
    addColumn(db, "game", "genres TEXT");
    addColumn(db, "gfn_entry", "image_url TEXT");
    addColumn(db, "gfn_entry", "genres TEXT");
  },
  (db) => {
    addColumn(db, "game", "rating INTEGER");
    addColumn(db, "game", "rating_source TEXT");
    addColumn(db, "game", "rating_url TEXT");
    // Steam scores are fetched one appid at a time and rate limited, so what
    // has been asked is remembered — including the misses, which are permanent.
    db.exec(`CREATE TABLE IF NOT EXISTS steam_rating (
      appid      TEXT PRIMARY KEY,
      score      INTEGER,
      url        TEXT,
      fetched_at TEXT NOT NULL
    )`);
  },
  (db) => {
    addColumn(db, "game", "year INTEGER");
    addColumn(db, "entitlement", "playtime_minutes INTEGER");
  },
  // Catalogue prices. Kept out of gfn_entry, which is replaced wholesale on
  // every GeForce NOW sync — appid resolution and prices should outlive that.
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS steam_app (
      norm_title TEXT PRIMARY KEY,
      appid      TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS steam_price (
      appid            TEXT PRIMARY KEY,
      currency         TEXT,
      final_cents      INTEGER,
      initial_cents    INTEGER,
      discount_percent INTEGER,
      formatted        TEXT,
      fetched_at       TEXT NOT NULL
    )`);
  },
  // A second Store sells the same catalogue, so prices stop being Steam's.
  // GOG's own ids are its product ids; Steam's are appids, and the pair
  // (store, id) is what a price actually belongs to.
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS gog_app (
      norm_title TEXT PRIMARY KEY,
      product_id TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS catalogue_price (
      store            TEXT NOT NULL,
      store_id         TEXT NOT NULL,
      currency         TEXT,
      final_cents      INTEGER,
      initial_cents    INTEGER,
      discount_percent INTEGER,
      formatted        TEXT,
      fetched_at       TEXT NOT NULL,
      PRIMARY KEY (store, store_id)
    )`);
    db.exec(`INSERT OR REPLACE INTO catalogue_price
               SELECT 'steam', appid, currency, final_cents, initial_cents,
                      discount_percent, formatted, fetched_at FROM steam_price`);
    db.exec("DROP TABLE steam_price");
  },
  // Starred discover titles. Keyed by norm_title like the rest of Discover:
  // these are catalogue entries with no Game row behind them.
  (db) =>
    db.exec(`CREATE TABLE IF NOT EXISTS watchlist (
      norm_title TEXT PRIMARY KEY,
      added_at   TEXT NOT NULL
    )`),
  // A third catalogue. Xbox ids are Store product ids ("9P6HVHDP2PGK"), and
  // only Play Anywhere titles are in it — the same rule the Entitlements follow.
  (db) =>
    db.exec(`CREATE TABLE IF NOT EXISTS xbox_app (
      norm_title TEXT PRIMARY KEY,
      product_id TEXT NOT NULL
    )`),
  // Who made it. IGDB names the developer for an identified Game; the GeForce
  // NOW catalogue only ever names a publisher, which is all Discover can show.
  (db) => {
    addColumn(db, "game", "studio TEXT");
    addColumn(db, "gfn_entry", "publisher TEXT");
  },
  // Market Lows. Keyed by Steam appid rather than (store, store_id) because
  // gg.deals' free tier names no store — which is exactly why these cannot go
  // in catalogue_price and cannot be Store prices (docs/adr/0006).
  (db) =>
    db.exec(`CREATE TABLE IF NOT EXISTS market_low (
      appid             TEXT PRIMARY KEY,
      currency          TEXT,
      retail_cents      INTEGER,
      keyshop_cents     INTEGER,
      retail_low_cents  INTEGER,
      keyshop_low_cents INTEGER,
      title             TEXT,
      url               TEXT,
      fetched_at        TEXT NOT NULL
    )`),
  // Steam hands the release date back in the same request as the score, so the
  // year costs nothing extra to collect. `year_at` is the "asked" marker the
  // score gets for free by having a row at all: every appid already memoised
  // predates the year, so it re-enters the sweep exactly once, and an appid
  // Steam gives no date for is stamped and never asked again.
  (db) => {
    addColumn(db, "steam_rating", "year INTEGER");
    addColumn(db, "steam_rating", "year_at TEXT");
  },
  // Discover joins gfn_entry back onto itself by title (and store, for sells())
  // on every row, and the Library counts Entitlements by Game. Unindexed, one
  // Discover query took ~470ms against the real catalogue, and a page runs two.
  (db) =>
    db.exec(`
      CREATE INDEX IF NOT EXISTS gfn_entry_norm_title ON gfn_entry (norm_title, store);
      CREATE INDEX IF NOT EXISTS entitlement_game_id ON entitlement (game_id);
      CREATE INDEX IF NOT EXISTS entitlement_gfn_title ON entitlement (gfn_title);
    `),
  // What each Store has charged, one row per change (docs/adr/0007). It starts
  // from the prices already known, which is as far back as anything here goes.
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS price_history (
      store            TEXT NOT NULL,
      store_id         TEXT NOT NULL,
      seen_at          TEXT NOT NULL,
      currency         TEXT,
      final_cents      INTEGER,
      initial_cents    INTEGER,
      discount_percent INTEGER,
      PRIMARY KEY (store, store_id, seen_at)
    )`);
    db.exec(`INSERT OR IGNORE INTO price_history
               SELECT store, store_id, fetched_at, currency, final_cents, initial_cents, discount_percent
                 FROM catalogue_price WHERE final_cents IS NOT NULL`);
  },
  // How each price source's last refresh went. In the database because the
  // daily refresh has to survive a restart without starting over.
  (db) =>
    db.exec(`CREATE TABLE IF NOT EXISTS price_refresh (
      source       TEXT PRIMARY KEY,
      attempted_at TEXT NOT NULL,
      completed_at TEXT,
      error        TEXT
    )`),
  // IGDB's portrait covers for the Discover catalogue. A null cover is a title
  // that was asked about and has none to trust.
  (db) =>
    db.exec(`CREATE TABLE IF NOT EXISTS catalogue_cover (
      norm_title TEXT PRIMARY KEY,
      cover_url  TEXT,
      asked_at   TEXT NOT NULL
    )`),
  // The operating systems each Store's product installs on (docs/adr/0008).
  // Nulls are a product that was asked about and gave no answer.
  (db) =>
    db.exec(`CREATE TABLE IF NOT EXISTS store_system (
      store    TEXT NOT NULL,
      store_id TEXT NOT NULL,
      windows  INTEGER,
      mac      INTEGER,
      asked_at TEXT NOT NULL,
      PRIMARY KEY (store, store_id)
    )`),
];

export function open(path = "data/library.db") {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  // Long writes (pricing the catalogue, fetching Metacritic) run for minutes
  // while pages are being served. WAL lets readers work through a write, and
  // without a busy timeout a second connection fails instantly instead of
  // waiting its turn.
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 10000");

  const { user_version: from } = db.prepare("PRAGMA user_version").get();
  for (let v = from; v < MIGRATIONS.length; v++) MIGRATIONS[v](db);
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);

  return db;
}

// One row per Game, with the Stores it was bought in. Entitlements with no
// Game yet (unmatched) are deliberately absent — they live in the tray.
const SORTS = {
  rating: "g.rating IS NULL, g.rating DESC,",
  year: "g.year IS NULL, g.year DESC,",
};

// Rendering 614 covers inline makes a 560KB page on every navigation, so the
// grid is capped and the count says so; ?limit=all renders everything.
export function listGames(db, { q = "", store = "", os = "", gfn = false, all = false, genre = "", studio = "", sort = "", minScore = 0 } = {}, limit = 240) {
  return db
    .prepare(
      `SELECT g.id,
              g.title,
              g.cover_url,
              g.genres,
              g.studio,
              g.rating,
              g.rating_source,
              g.rating_url,
              g.year,
              (SELECT sum(playtime_minutes) FROM entitlement p WHERE p.game_id = g.id) AS playtime_minutes,
              group_concat(e.store || ':' || coalesce(e.gfn_status, ''), ',') AS stores,
              max(e.gfn_status = 'AVAILABLE') AS streamable
         FROM game g
         JOIN entitlement e ON e.game_id = g.id
        WHERE (:all = 1 OR g.is_game = 1)
          AND (:q = '' OR g.title LIKE '%' || :q || '%')
          AND (:store = '' OR EXISTS (SELECT 1 FROM entitlement s WHERE s.game_id = g.id AND s.store = :store))
          AND (:os = '' OR (:os = 'unknown') = NOT EXISTS (
                SELECT 1 FROM (${ENTITLEMENT_SYSTEMS}) s
                 WHERE s.game_id = g.id
                   AND (:store = '' OR s.store = :store)
                   AND CASE :os WHEN 'windows' THEN s.windows = 1 WHEN 'mac' THEN s.mac = 1 ELSE s.windows IS NOT NULL END))
          AND (:genre = '' OR g.genres LIKE '%' || :genre || '%')
          AND (:studio = '' OR g.studio = :studio)
          AND (:minScore = 0 OR g.rating >= :minScore)
        GROUP BY g.id
       HAVING (:gfn = 0 OR streamable = 1)
        ORDER BY ${SORTS[sort] ?? ""} g.title COLLATE NOCASE
        ${limit > 0 ? `LIMIT ${Number(limit)}` : ""}`,
    )
    .all({ q, store, os, gfn: gfn ? 1 : 0, all: all ? 1 : 0, genre, studio, minScore: Number(minScore) || 0 })
    .map((r) => ({
      ...r,
      streamable: !!r.streamable,
      // "steam:AVAILABLE" -> { store, status }: GFN support belongs to the
      // Entitlement, so each badge carries its own. Two copies on one Store
      // are one badge, streamable if either copy is.
      stores: [
        ...r.stores
          .split(",")
          .reduce((by, s) => {
            const [store, status] = s.split(":");
            if (!by.get(store)) by.set(store, status || null);
            return by;
          }, new Map()),
      ].map(([store, status]) => ({ store, status })),
    }));
}

// A sweep that replaces a table wholesale must not be visible half-done. The
// fetch is already collected in memory first, but the DELETE and the inserts
// that follow it are separate statements: a page rendered between them sees an
// empty catalogue and loses every price, score and badge it had. One
// transaction makes the swap atomic to anyone reading through it. IMMEDIATE
// takes the write lock up front rather than discovering it mid-sweep.
export function replaceAll(db, write) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// Only title-clustered Entitlements that actually got *merged* with another
// need review — a cluster of one merged nothing, so there is no wrong decision
// hiding in it and asking about it is pure busywork.
export function unmatched(db, afterId = 0) {
  return db
    .prepare(
      `SELECT e.id, e.store, e.store_title, g.title AS guess
         FROM entitlement e
         JOIN game g ON g.id = e.game_id
        WHERE e.locked = 0
          AND (e.confidence IS NULL OR e.confidence NOT IN ('igdb', 'igdb_name', 'manual'))
          AND e.id > ?
          AND (SELECT count(*) FROM entitlement o WHERE o.game_id = e.game_id) > 1
        ORDER BY e.id`,
    )
    .all(afterId);
}

// Prices and scores are not a Store with a Connection, so nothing was ever
// written to store_credential for them and the card said "never synced" no
// matter how recently it ran. Their own rows carry when they were fetched.
export const priceCounts = (db) => ({
  fetched: db.prepare("SELECT max(fetched_at) t FROM catalogue_price").get().t,
  apps: db.prepare("SELECT count(*) c FROM steam_app").get().c,
  products: db.prepare("SELECT count(*) c FROM gog_app").get().c,
  titles: db.prepare("SELECT count(*) c FROM xbox_app").get().c,
  market: {
    fetched: db.prepare("SELECT max(fetched_at) t FROM market_low").get().t,
    priced: db.prepare("SELECT count(*) c FROM market_low WHERE retail_cents IS NOT NULL OR keyshop_cents IS NOT NULL").get().c,
    asked: db.prepare("SELECT count(*) c FROM market_low").get().c,
  },
  ...Object.fromEntries(
    ["steam", "gog", "xbox"].map((store) => [
      store,
      {
        priced: db.prepare("SELECT count(*) c FROM catalogue_price WHERE store = ? AND final_cents IS NOT NULL").get(store).c,
        onSale: db.prepare("SELECT count(*) c FROM catalogue_price WHERE store = ? AND discount_percent > 0").get(store).c,
      },
    ]),
  ),
});

// Genres arrive as comma-separated lists; the filter needs them split out.
export function genreList(db, table = "game") {
  const seen = new Set();
  for (const r of db.prepare(`SELECT genres FROM ${table === "gfn_entry" ? "gfn_entry" : "game"} WHERE genres IS NOT NULL`).all()) {
    for (const g of r.genres.split(",")) seen.add(g.trim());
  }
  return [...seen].filter(Boolean).sort();
}

// Studios are single values, unlike the comma-separated genres above.
export function studioList(db, table = "game") {
  const column = table === "gfn_entry" ? "publisher" : "studio";
  return db
    .prepare(`SELECT DISTINCT ${column} AS s FROM ${table === "gfn_entry" ? "gfn_entry" : "game"} WHERE ${column} IS NOT NULL AND ${column} <> '' ORDER BY s COLLATE NOCASE`)
    .all()
    .map((r) => r.s);
}

export const ratingCounts = (db) => ({
  fetched: db.prepare("SELECT max(fetched_at) t FROM steam_rating").get().t,
  metacritic: db.prepare("SELECT count(*) c FROM game WHERE rating_source = 'metacritic'").get().c,
  igdb: db.prepare("SELECT count(*) c FROM game WHERE rating_source LIKE 'igdb:%'").get().c,
});

export const hiddenCount = (db) =>
  db.prepare("SELECT count(*) c FROM game WHERE is_game = 0").get().c;

export const gameById = (db, id) => db.prepare("SELECT id, title FROM game WHERE id = ?").get(Number(id));

export const gameByTitle = (db, title) =>
  db.prepare("SELECT id, title FROM game WHERE title = ? ORDER BY id LIMIT 1").get(title);

export function gameTitles(db) {
  return db.prepare("SELECT title FROM game ORDER BY title COLLATE NOCASE").all().map((r) => r.title);
}

export function countGames(db, filters = {}) {
  return listGames(db, filters, 0).length;
}

export const ownedCount = (db) =>
  db.prepare("SELECT count(*) c FROM game WHERE is_game = 1 AND EXISTS (SELECT 1 FROM entitlement e WHERE e.game_id = game.id)").get().c;

// Everything the detail panel shows about one Game, including per-Store rows.
export function gameDetail(db, id) {
  const game = db
    .prepare(
      `SELECT g.*, (SELECT sum(playtime_minutes) FROM entitlement p WHERE p.game_id = g.id) AS playtime_minutes
         FROM game g WHERE g.id = ?`,
    )
    .get(Number(id));
  if (!game) return null;

  game.entitlements = db
    .prepare(
      `SELECT e.store, e.store_game_id, e.store_title, e.gfn_status, e.playtime_minutes, s.windows, s.mac
         FROM entitlement e JOIN (${ENTITLEMENT_SYSTEMS}) s ON s.id = e.id
        WHERE e.game_id = ? ORDER BY e.store`,
    )
    .all(Number(id));
  return game;
}
