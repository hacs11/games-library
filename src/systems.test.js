import { test } from "node:test";
import assert from "node:assert/strict";
import { countGames, gameDetail, listGames, open } from "./db.js";
import { discover, discoverDetail } from "./discover.js";
import { fetchOwnedGames as epicOwned } from "./epic.js";
import { fetchOwnedGames as gogOwned, syncCatalogue } from "./gog.js";
import { libraryFilters } from "./page.js";
import { failures, refreshSystems } from "./refresh.js";
import { fetchSteamSystems, pendingSystems, systemWriter } from "./systems.js";
import { syncStore } from "./sync.js";
import { saveCredential } from "./connection.js";
import { detailPanel, discoverPanel, listPage } from "./views.js";

const withFetch = async (handler, fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
};
const login = { access_token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() };
const BOTH = { windows: true, mac: true };
const WINDOWS = { windows: true };

// Hades has a Mac build on Steam and not on GOG; nobody has described Prey.
const library = () => {
  const db = open(":memory:");
  const own = db.prepare("INSERT INTO entitlement (store, store_game_id, store_title, game_id, first_seen, last_seen, gfn_status) VALUES (?, ?, ?, ?, '', '', ?)");
  for (const [id, title, ...copies] of [
    [1, "Hades", ["steam", "1", null], ["gog", "10", null]],
    [2, "Halo", ["xbox", "halo", "AVAILABLE"]],
    [3, "Prey", ["epic", "e3", "AVAILABLE"]],
  ]) {
    db.prepare("INSERT INTO game (id, title, norm_title) VALUES (?, ?, ?)").run(id, title, title.toLowerCase());
    for (const [store, sid, gfn] of copies) own.run(store, sid, title, id, gfn);
  }
  systemWriter(db, "steam")("1", BOTH);
  systemWriter(db, "gog")("10", WINDOWS);
  return db;
};
const owned = (db, filters) => listGames(db, filters).map((g) => g.title);

test("a Game with builds for both shows under either, and streaming on a Mac is not a Mac build", () => {
  const db = library();
  assert.deepEqual(owned(db, { os: "windows" }), ["Hades", "Halo"]);
  assert.deepEqual(owned(db, { os: "mac" }), ["Hades"]);
  assert.deepEqual(owned(db, {}), ["Hades", "Halo", "Prey"]);
});

test("with a Store filter, the operating system is that Store's copy (ADR-0008)", () => {
  const db = library();
  assert.deepEqual(owned(db, { os: "mac", store: "steam" }), ["Hades"]);
  assert.deepEqual(owned(db, { os: "mac", store: "gog" }), []);
});

test("a Game no Store has described is counted and linked, not passed off as unsupported (ADR-0008)", () => {
  const db = library();
  assert.deepEqual(owned(db, { os: "unknown" }), ["Prey"]);
  const filters = libraryFilters("/?os=mac");
  const unknown = countGames(db, { ...filters, os: "unknown" });
  const html = listPage(listGames(db, filters), filters, { unknown });
  assert.match(html, /1 more title isn't shown[\s\S]*href="\/\?os=unknown&view=grid"/);
  assert.doesNotMatch(listPage([], libraryFilters("/"), { unknown }), /no store has said/);
  assert.match(detailPanel(gameDetail(db, 3), "/"), /System not known/);
  assert.match(detailPanel(gameDetail(db, 1), "/"), /GOG[^<]*<span class="muted">· Windows<[\s\S]*Steam[^<]*<span class="muted">· Windows and Mac</);
});

test("Discover's operating system is held to the Stores GeForce NOW lists a title under", () => {
  const db = open(":memory:");
  const list = db.prepare("INSERT INTO gfn_entry (title, norm_title, store, status) VALUES (?, ?, ?, 'AVAILABLE')");
  for (const [title, store] of [["Hades", "GOG"], ["Myst", "STEAM"], ["Myst", "GOG"], ["Anno", "UPLAY"], ["Halo", "XBOX"]]) list.run(title, title.toLowerCase(), store);
  db.exec("INSERT INTO steam_app (norm_title, appid) VALUES ('hades', '1'), ('myst', '2'), ('anno', '3')");
  db.exec("INSERT INTO gog_app (norm_title, product_id) VALUES ('hades', '10'), ('myst', '20')");
  db.exec("INSERT INTO xbox_app (norm_title, product_id) VALUES ('halo', 'x')");
  for (const id of ["1", "2", "3"]) systemWriter(db, "steam")(id, BOTH);
  for (const id of ["10", "20"]) systemWriter(db, "gog")(id, WINDOWS);
  const shown = (filters) => discover(db, filters).titles.map((t) => t.title);

  assert.deepEqual(shown({ os: "mac" }), ["Myst"], "Hades streams from GOG, whose copy is Windows only");
  assert.deepEqual(shown({ os: "mac", store: "GOG" }), [], "Myst's Mac build is Steam's");
  assert.deepEqual(shown({ os: "windows" }), ["Hades", "Halo", "Myst"]);
  assert.deepEqual(shown({ os: "unknown" }), ["Anno"]);
  const { total, unknown, tallies } = discover(db, { os: "mac" });
  assert.deepEqual([total, unknown, tallies.all], [1, 1, 1]);
  assert.match(discoverPanel(discoverDetail(db, "anno"), "/discover"), /System not known/);
});

const steamAsked = (url) => JSON.parse(new URL(url).searchParams.get("input_json")).ids.map((i) => i.appid);

test("Steam is asked once about each title, and a delisted game keeps the answer it had", async () => {
  const db = library();
  db.prepare("INSERT INTO entitlement (store, store_game_id, store_title, first_seen, last_seen) VALUES ('steam', '2', 'Myst', '', '')").run();
  db.exec("UPDATE store_system SET asked_at = '2020-01-01' WHERE store = 'steam'");
  assert.deepEqual(pendingSystems(db).toSorted(), ["1", "2"]);

  const asked = [];
  await withFetch(async (url) => (asked.push(steamAsked(url)), Response.json({
    response: { store_items: [{ id: 1, appid: 1, success: 15 }, { id: 2, appid: 2, success: 1, platforms: { windows: true } }] },
  })), () => fetchSteamSystems(db, { delay: 0 }));

  assert.deepEqual(asked.map((a) => a.toSorted()), [[1, 2]]);
  assert.deepEqual(pendingSystems(db), []);
  const row = (id) => ({ ...db.prepare("SELECT windows, mac FROM store_system WHERE store = 'steam' AND store_id = ?").get(id) });
  assert.deepEqual(row("1"), { windows: 1, mac: 1 });
  assert.deepEqual(row("2"), { windows: 1, mac: 0 });
});

test("an empty answer from Steam leaves titles pending, says why, and waits an hour", async () => {
  const db = library();
  db.exec("DELETE FROM store_system");
  await withFetch(async () => Response.json({ response: {} }), () => refreshSystems(db));
  assert.match(failures("systems")[0], /came back empty/);
  assert.deepEqual(pendingSystems(db), ["1"]);
  assert.equal(refreshSystems(db), undefined);
});

test("GOG and Epic say what your copies install on when they are Synced", async () => {
  const db = open(":memory:");
  const gog = await withFetch(async () => Response.json({ totalPages: 1, products: [
    { id: 1, title: "Myst", worksOn: { Windows: true, Mac: true, Linux: false } },
    { id: 2, title: "Prey", worksOn: { Windows: true, Mac: false, Linux: false } },
    { id: 3, title: "Riven" },
  ] }), () => gogOwned(login, db));
  assert.deepEqual(gog.map((g) => g.systems), [BOTH, { windows: true, mac: false }, null]);

  const meta = (releaseInfo) => ({ title: "x", categories: [{ path: "games" }], releaseInfo });
  const epic = await withFetch(async (url) => Response.json(
    String(url).includes("/assets/")
      ? ["a", "b", "c"].map((catalogItemId) => ({ catalogItemId, namespace: "n" }))
      : { a: meta([{ platform: ["Windows"] }, { platform: ["Mac"] }]), b: meta([{ platform: ["Windows", "Win32"] }]), c: meta() },
  ), () => epicOwned(login, db));
  assert.deepEqual(epic.map((g) => g.systems), [BOTH, { windows: true, mac: false }, null]);

  saveCredential(db, "gog", { t: 1 });
  await syncStore(db, "gog", async () => gog);
  assert.deepEqual(owned(db, { os: "mac" }), ["Myst"]);
  assert.deepEqual(owned(db, { os: "unknown" }), ["Riven"]);
});

test("GOG's catalogue describes every product, including ones its title cannot tell apart", async () => {
  const db = open(":memory:");
  await withFetch(async () => Response.json({ pages: 1, products: [
    { id: "1", title: "Myst", operatingSystems: ["windows", "osx"] },
    { id: "2", title: "Prey", operatingSystems: ["windows"] },
    { id: "3", title: "Prey", operatingSystems: ["windows", "linux"] },
  ] }), () => syncCatalogue(db));
  assert.deepEqual(
    db.prepare("SELECT store_id, windows, mac FROM store_system ORDER BY store_id").all().map((r) => Object.values(r)),
    [["1", 1, 1], ["2", 1, 0], ["3", 1, 0]],
  );
});
