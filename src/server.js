import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import {
  open, listGames, unmatched, gameTitles, gameById, gameByTitle,
  hiddenCount, genreList, studioList, ratingCounts,
  ownedCount, gameDetail, countGames, priceCounts,
} from "./db.js";
import { discover, discoverDetail, toggleWatch } from "./discover.js";
import { connections, credential, failed, saveCredential, staleSources } from "./connection.js";
import { syncStore } from "./sync.js";
import { syncGfn } from "./gfn.js";
import { confirmMatch, mergeGames, settleArrivals } from "./settle.js";
import { pendingCount } from "./steam.js";
import { failures, priceRefreshes, queue, refreshDaily, refreshPrices, refreshScores, running, start } from "./refresh.js";
import { coverCounts } from "./covers.js";
import { priceHistory } from "./history.js";
import { discoverFilters, libraryFilters, qs } from "./page.js";
import * as gog from "./gog.js";
import * as epic from "./epic.js";
import * as xbox from "./xbox.js";
import {
  layout, listPage, connectPage, unmatchedPage, xboxPage, mergePage, discoverPage, detailPanel,
  discoverPanel, STORE_NAMES,
} from "./views.js";

const STORE_OAUTH = { gog, epic };
// The database is opened on import, so a test must be able to ask for one that
// is not the real file — writing to data/library.db from outside the container
// corrupts the running container's view of it.
const db = open(process.env.LIBRARY_DB ?? "data/library.db");

const html = (res, body) =>
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
const seeOther = (res, to) => res.writeHead(303, { location: to }).end();

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
}

const page = (title, content, path, extra = {}) =>
  layout(title, content, { path, pending: unmatched(db).length, ...extra });

// What the Library panel shows: the Game, what its price has done, and — where
// none of your copies stream — the Stores one would stream from.
const libraryPanel = (id) => {
  const game = gameDetail(db, id);
  if (!game) return null;
  const streams = game.entitlements.some((e) => e.gfn_status === "AVAILABLE");
  return {
    ...game,
    history: priceHistory(db, game.norm_title, game.entitlements),
    catalogue: streams ? null : discoverDetail(db, game.norm_title),
  };
};

const cataloguePanel = (title) => {
  const item = discoverDetail(db, title);
  return item && { ...item, history: priceHistory(db, item.norm_title) };
};

const entitlementCounts = () =>
  Object.fromEntries(
    db.prepare("SELECT store, count(*) c FROM entitlement GROUP BY store").all().map((r) => [r.store, r.c]),
  );

const routes = {
  "GET /": (req, res) => {
    const p = new URL(req.url, "http://x").searchParams;
    const filters = libraryFilters(req.url);
    // The view mode lives in the URL and is remembered in a cookie, so a link
    // carries the view and a return visit keeps the last one chosen.
    const cookie = /view=(grid|rows)/.exec(req.headers.cookie ?? "")?.[1];
    const view = p.get("view") === "rows" || (!p.get("view") && cookie === "rows") ? "rows" : "grid";

    const selected = p.get("game") ? libraryPanel(p.get("game")) : null;
    const closeHref = `/${qs(filters, { view })}`;
    // The page's own script asks for just the panel, so opening and closing
    // one swaps a fragment instead of re-rendering the whole list.
    if (req.headers["x-panel"]) return html(res, detailPanel(selected, closeHref));

    res.setHeader("set-cookie", `view=${view}; Path=/; Max-Age=31536000; SameSite=Lax`);
    html(
      res,
      page("Library", listPage(listGames(db, filters, filters.limit ? 0 : 240), filters, {
        matching: countGames(db, filters),
        unknown: filters.os ? countGames(db, { ...filters, os: "unknown" }) : 0,
        hidden: hiddenCount(db),
        stale: staleSources(db),
        genres: genreList(db),
        studios: studioList(db),
        total: ownedCount(db),
        view,
      }), "/", { panel: detailPanel(selected, closeHref) }),
    );
  },

  "GET /nocturne.css": async (_req, res) => {
    const css = await readFile(new URL("../static/nocturne.css", import.meta.url));
    res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "max-age=3600" }).end(css);
  },

  ...Object.fromEntries(
    ["inter-latin.woff2", "inter-latin-ext.woff2"].map((file) => [
      `GET /${file}`,
      async (_req, res) => {
        const font = await readFile(new URL(`../static/${file}`, import.meta.url));
        res.writeHead(200, { "content-type": "font/woff2", "cache-control": "max-age=31536000, immutable" }).end(font);
      },
    ]),
  ),

  "GET /connect": (_req, res) =>
    html(
      res,
      page(
        "Connect",
        connectPage(connections(db), pendingCount(db), ratingCounts(db), {
          running: running(),
          failures: { prices: failures("prices"), ratings: [...failures("ratings"), ...failures("covers"), ...failures("systems")] },
          ...entitlementCounts(),
          gfn: db.prepare("SELECT count(*) c FROM gfn_entry").get().c,
          prices: priceCounts(db),
          refreshes: priceRefreshes(db),
          covers: coverCounts(db),
        }),
        "/connect",
      ),
      "/connect",
    ),

  "GET /discover": (req, res) => {
    const p = new URL(req.url, "http://x").searchParams;
    const filters = discoverFilters(req.url);
    // Same shape as the Library panel: its own URL, so it is linkable and the
    // back button closes it.
    const selected = p.get("title") ? cataloguePanel(p.get("title")) : null;
    if (req.headers["x-panel"]) return html(res, discoverPanel(selected, `/discover${qs(filters)}`));
    const { titles, total, unknown, tallies } = discover(db, filters, filters.limit ? 0 : 200);
    html(
      res,
      page("Discover", discoverPage(titles, filters, total, tallies, genreList(db, "gfn_entry"), studioList(db, "gfn_entry"), unknown), "/discover", {
        panel: discoverPanel(selected, `/discover${qs(filters)}`),
      }),
    );
  },

  // Starring returns to the exact Discover URL it was pressed on, so the
  // filters and any open panel survive the round trip.
  "POST /watch": async (req, res) => {
    const { title, back = "/discover" } = await body(req);
    toggleWatch(db, title);
    seeOther(res, back.startsWith("/discover") ? back : "/discover");
  },

  "GET /unmatched": (req, res) => {
    const after = Number(new URL(req.url, "http://x").searchParams.get("after") ?? 0);
    html(res, page("Unmatched", unmatchedPage(unmatched(db, after), gameTitles(db)), "/unmatched"));
  },

  "POST /unmatched": async (req, res) => {
    const { id, title } = await body(req);
    confirmMatch(db, id, title);
    seeOther(res, "/unmatched");
  },

  "GET /merge": (req, res) => {
    const from = gameById(db, new URL(req.url, "http://x").searchParams.get("from"));
    if (!from) return seeOther(res, "/");
    html(res, page("Merge", mergePage(from, gameTitles(db)), "/"));
  },

  "POST /merge": async (req, res) => {
    const { from, into } = await body(req);
    const target = gameByTitle(db, (into ?? "").trim());
    if (target) mergeGames(db, from, target.id);
    seeOther(res, target ? "/" : `/merge?from=${encodeURIComponent(from)}`);
  },

  "GET /xbox": (_req, res) => {
    const items = xbox.list(db);
    html(res, page("Xbox", xboxPage(items, {
      owned: items.length,
      streamable: items.filter((i) => i.gfn_status === "AVAILABLE").length,
      shared: db.prepare(
        `SELECT count(*) c FROM entitlement x WHERE x.store = 'xbox'
           AND EXISTS (SELECT 1 FROM entitlement o WHERE o.game_id = x.game_id AND o.store <> 'xbox')`,
      ).get().c,
    }, running().xbox, failures("xbox")), "/xbox"));
  },

  // Pasted titles are matched straight away — Xbox has no Sync to do it later —
  // but in the background, because it asks IGDB as many questions as a Sync.
  "POST /xbox/add": async (req, res) => {
    const { pasted } = await body(req);
    if (pasted?.trim()) {
      xbox.addTitles(db, pasted);
      queue("xbox", ["Matching your Xbox titles", () => settleArrivals(db, xbox.XBOX)]);
    }
    seeOther(res, "/xbox");
  },

  "POST /xbox/remove": async (req, res) => {
    xbox.remove(db, (await body(req)).id);
    seeOther(res, "/xbox");
  },

  "POST /prices": (_req, res) => {
    refreshPrices(db);
    seeOther(res, "/connect");
  },

  "POST /ratings": (_req, res) => {
    refreshScores(db);
    seeOther(res, "/connect");
  },

  // Polled by the Connect page while a refresh is running.
  "GET /jobs": (_req, res) =>
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(running())),

  // The page never echoes a saved secret, so a blank one means "unchanged"
  // rather than "erase it".
  "POST /connect/steam": async (req, res) => {
    const { api_key, steam_id } = await body(req);
    const saved = credential(db, "steam")?.data ?? {};
    saveCredential(db, "steam", { api_key: api_key.trim() || saved.api_key, steam_id: steam_id.trim() });
    seeOther(res, "/connect");
  },

  "POST /connect/igdb": async (req, res) => {
    const { client_id, client_secret } = await body(req);
    const saved = credential(db, "igdb")?.data ?? {};
    saveCredential(db, "igdb", {
      client_id: client_id.trim(),
      client_secret: client_secret.trim() || saved.client_secret,
    });
    seeOther(res, "/connect");
  },

  "POST /connect/ggdeals": async (req, res) => {
    const { key } = await body(req);
    saveCredential(db, "ggdeals", { key: key.trim() || credential(db, "ggdeals")?.data?.key });
    seeOther(res, "/connect");
  },

  ...Object.fromEntries(
    Object.entries(STORE_OAUTH).map(([store, api]) => [
      `POST /connect/${store}`,
      async (req, res) => {
        const code = api.extractCode((await body(req)).pasted ?? "");
        if (code) {
          await api
            .exchangeCode(code)
            .then((tokens) => saveCredential(db, store, tokens))
            .catch((err) => failed(db, store, err));
        }
        seeOther(res, "/connect");
      },
    ]),
  ),
};

// Every Store syncs through the same route, in the background like a price
// refresh: a Sync asks IGDB about every Entitlement and can take minutes, and
// pressing the button again while one runs must not start a second. A failure
// is recorded on that Store's own row, and the Connect page shows it.
const syncRoute = (path) => {
  const store = path.match(/^\/sync\/(\w+)$/)?.[1];
  if (!store) return null;
  // GeForce NOW is a public catalogue, not a Store with a Connection.
  const run =
    store === "gfn"
      ? () => syncGfn(db)
      : () => syncStore(db, store);
  const label = store === "gfn" ? "GeForce NOW" : STORE_NAMES[store] ?? store;
  return (_req, res) => {
    start(`sync-${store}`, [[`Syncing ${label}`, run]]);
    seeOther(res, "/connect");
  };
};

// A form POST needs no CORS preflight, so any page the browser happens to be
// on could aim one at localhost:3000 — and every write here is destructive
// (hand-typed Xbox Entitlements cannot be re-synced, docs/adr/0002). Only a
// navigation that came from this app may write. Clients that send no fetch
// metadata at all (curl, a script) are not a browser being used against you.
const sameOrigin = (req) => {
  const site = req.headers["sec-fetch-site"];
  if (site) return site === "same-origin";
  const origin = req.headers.origin;
  return !origin || origin === `http://${req.headers.host}`;
};

// Exported so the routing rules — the CSRF guard above especially — can be
// exercised without a socket. Importing this module still opens the database
// and builds the route table; only listening is conditional.
export function handle(req, res) {
  const path = new URL(req.url, "http://x").pathname;
  if (req.method === "POST" && !sameOrigin(req)) return res.writeHead(403).end("Cross-origin POST refused");
  const handler =
    routes[`${req.method} ${path}`] || (req.method === "POST" ? syncRoute(path) : null);
  if (!handler) return res.writeHead(404).end("Not found");
  return Promise.resolve(handler(req, res)).catch((err) => {
    console.error(err);
    if (!res.headersSent) res.writeHead(500).end("Server error");
  });
}

if (import.meta.main) {
  createServer(handle).listen(3000, () => console.log("http://localhost:3000"));
  refreshDaily(db);
}
