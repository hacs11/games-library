import { test } from "node:test";
import assert from "node:assert/strict";
import { open } from "./db.js";
import { saveCredential } from "./connection.js";
import { failures, queue, refreshPrices, refreshScores, running, start } from "./refresh.js";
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
