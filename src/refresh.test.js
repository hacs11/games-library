import { test } from "node:test";
import assert from "node:assert/strict";
import { open } from "./db.js";
import { saveCredential } from "./connection.js";
import { dueSources, failures, priceRefreshes, queue, refreshPrices, refreshScores, running, start } from "./refresh.js";
import { fetchPrices } from "./steam.js";
import { connectPage } from "./views.js";

const withFetch = async (handler, fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
};
const owning = (...appids) => {
  const db = open(":memory:");
  for (const id of appids) {
    db.prepare("INSERT INTO entitlement (store, store_game_id, store_title, first_seen, last_seen) VALUES ('steam', ?, ?, '', '')").run(id, id);
  }
  return db;
};

test("a failed price step says so on the Connect page, and the other Stores still run", async () => {
  const db = open(":memory:");
  const asked = [];
  await withFetch(async (url) => (asked.push(String(url)), new Response("", { status: 503 })), () => refreshPrices(db));

  assert.equal(asked.length, 2, "GOG failing does not cost you Xbox");
  assert.deepEqual(running(), {});
  assert.match(failures("prices")[0], /GOG catalogue returned 503/);
  assert.match(connectPage([], 0, {}, { failures: { prices: failures("prices") } }), /GOG catalogue returned 503/);
});

test("the next run of a refresh clears the last one's failure", async () => {
  await start("again", [["Step", () => { throw new Error("no"); }]]);
  assert.deepEqual(failures("again"), ["Step: no"]);
  await start("again", [["Step", () => {}]]);
  assert.deepEqual(failures("again"), []);
});

test("Steam's rate limit is waited out, and the scores after it are still fetched", async () => {
  const db = owning("1", "2");
  let calls = 0;
  await withFetch(async () => {
    if (++calls === 2 || calls === 3) return new Response("", { status: 429 });
    return Response.json({ 1: { data: { metacritic: { score: 90 } } }, 2: { data: { metacritic: { score: 80 } } } });
  }, () => refreshScores(db, { delay: 0, wait: 0 }));
  assert.equal(db.prepare("SELECT count(*) c FROM steam_rating").get().c, 2);
  assert.deepEqual(failures("ratings"), []);
});

test("a Steam that never answers ends the score refresh with a reason, not a loop", async () => {
  const db = owning("1");
  await withFetch(async () => new Response("", { status: 429 }), () => refreshScores(db, { delay: 0, wait: 0 }));
  assert.match(failures("ratings")[0], /stopped answering with 1 still to fetch/);
});

test("a step queued while its job is running is run, not dropped", async () => {
  const ran = [];
  let release;
  const done = start("paste", [["First", () => new Promise((r) => (release = r))]]);
  queue("paste", ["Second", () => ran.push("second")]);
  release();
  await done;
  assert.deepEqual(ran, ["second"]);
});

test("prices are fetched from every Store at once, but gg.deals waits for Steam's app list", async () => {
  const db = open(":memory:");
  saveCredential(db, "steam", { api_key: "k" });
  saveCredential(db, "ggdeals", { key: "k" });
  db.exec("INSERT INTO gfn_entry (title, norm_title, store) VALUES ('Hades', 'hades', 'STEAM')");

  const asked = [];
  let sendAppList;
  await withFetch(async (url) => {
    const host = new URL(url).host;
    asked.push(host);
    if (host === "api.steampowered.com") {
      await new Promise((r) => (sendAppList = r));
      return Response.json({ response: { apps: [{ appid: 1145360, name: "Hades" }] } });
    }
    return new Response("", { status: 503 });
  }, async () => {
    const done = refreshPrices(db);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(asked, ["api.steampowered.com", "catalog.gog.com", "emerald.xboxservices.com"]);
    assert.deepEqual(running().prices, { label: "Fetching Steam, gg.deals", value: 2, max: 4 }, "GOG and Xbox are done");
    sendAppList();
    await done;
  });
  assert.deepEqual(asked.slice(3).sort(), ["api.gg.deals", "store.steampowered.com"]);
});

test("a Steam app list that fails still prices by the appids already known", async () => {
  const db = open(":memory:");
  saveCredential(db, "steam", { api_key: "k" });
  db.exec("INSERT INTO gfn_entry (title, norm_title, store) VALUES ('Hades', 'hades', 'STEAM')");
  db.exec("INSERT INTO steam_app (norm_title, appid) VALUES ('hades', '1')");
  await withFetch(async (url) =>
    String(url).includes("appdetails")
      ? Response.json({ 1: { data: { price_overview: { currency: "AUD", final: 100, initial: 100, discount_percent: 0, final_formatted: "A$ 1.00" } } } })
      : new Response("", { status: 503 }),
  () => refreshPrices(db));
  assert.equal(db.prepare("SELECT final_cents c FROM catalogue_price WHERE store = 'steam'").get().c, 100);
  assert.ok(failures("prices").some((f) => /^Steam: Steam app list returned 503/.test(f)));
});

test("prices refresh once a day, and one that failed is retried alone after an hour", () => {
  const db = open(":memory:");
  const now = Date.parse("2026-12-22T12:00:00Z");
  const ago = (h) => new Date(now - h * 3_600_000).toISOString();
  assert.deepEqual(dueSources(db, now), ["GOG", "Xbox"], "never asked is due; Steam has no Connection to ask with");

  const set = (source, attempted, completed, error = null) =>
    db.prepare("INSERT OR REPLACE INTO price_refresh VALUES (?, ?, ?, ?)").run(source, ago(attempted), completed && ago(completed), error);
  set("GOG", 23, 22);
  set("Xbox", 2, 26, "Xbox browse returned 503");
  assert.deepEqual(dueSources(db, now), ["Xbox"]);
  set("Xbox", 2, 26);
  assert.deepEqual(dueSources(db, now), ["Xbox"], "interrupted by a restart: no error, but not finished either");
  set("Xbox", 0.5, null, "no");
  assert.deepEqual(dueSources(db, now), []);
  set("GOG", 24, 23.9);
  assert.deepEqual(dueSources(db, now), ["GOG"]);
});

test("a price refresh cut short by a rate limit says how far it got, and keeps saying it", async () => {
  const db = open(":memory:");
  saveCredential(db, "steam", { api_key: "k" });
  db.exec("INSERT INTO gfn_entry (title, norm_title, store) VALUES ('Hades', 'hades', 'STEAM')");
  db.exec("INSERT INTO steam_app (norm_title, appid) VALUES ('hades', '1')");
  db.exec("INSERT INTO catalogue_price (store, store_id, final_cents, fetched_at) VALUES ('steam', '1', 500, '2026-12-01')");
  await withFetch(async (url) =>
    String(url).includes("GetAppList")
      ? Response.json({ response: { apps: [{ appid: 1, name: "Hades" }] } })
      : new Response("", { status: 429 }),
  () => refreshPrices(db, ["Steam"]));

  const [steam] = priceRefreshes(db);
  assert.match(steam.error, /Steam answered for 0 of 1 titles/);
  assert.equal(steam.completed_at, null);
  assert.equal(db.prepare("SELECT final_cents c FROM catalogue_price").get().c, 500, "the older price is kept");
  const html = connectPage([], 0, {}, { refreshes: priceRefreshes(db), prices: { fetched: new Date().toISOString(), steam: { priced: 1 }, gog: {}, xbox: {} } });
  assert.match(html, /Steam answered for 0 of 1 titles/);
  assert.doesNotMatch(html, /synced today/);
});

test("a bare null from Steam is no answer, not a catalogue that lost its prices", async () => {
  const db = owning("1");
  db.exec("INSERT INTO catalogue_price (store, store_id, final_cents, fetched_at) VALUES ('steam', '1', 500, 'then')");
  await withFetch(async () => Response.json(null), () => assert.rejects(fetchPrices(db, { delay: 0 }), /0 of 1/));
  assert.equal(db.prepare("SELECT final_cents c FROM catalogue_price").get().c, 500);
});
