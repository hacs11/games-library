import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { open } from "./db.js";
import { priceHistory } from "./history.js";
import { historySection } from "./history-view.js";
import { priceWriter, replaceCatalogue } from "./sweep.js";
import { fetchPrices } from "./steam.js";

const price = (final_cents, discount_percent = null) => ({ currency: "AUD", final_cents, initial_cents: 2000, discount_percent, formatted: "x" });
const rows = (db) => db.prepare("SELECT store_id, final_cents FROM price_history ORDER BY rowid").all().map((r) => [r.store_id, r.final_cents]);
const tick = () => new Promise((r) => setTimeout(r, 2)); // seen_at is in milliseconds

test("a price is remembered when it changes, not every time it is read", async () => {
  const db = open(":memory:");
  for (const cents of [2000, 2000, 1000, 1000, 2000]) {
    priceWriter(db, "steam")("1", price(cents));
    await tick();
  }
  assert.deepEqual(rows(db), [["1", 2000], ["1", 1000], ["1", 2000]]);
});

test("a product that never had a price has no history, and one that lost its price ends", async () => {
  const db = open(":memory:");
  priceWriter(db, "steam")("free", undefined);
  replaceCatalogue(db, "gog", [{ id: "1", title: "Hades", price: price(500) }, { id: "2", title: "Bastion", price: price(700) }]);
  await tick();
  replaceCatalogue(db, "gog", [{ id: "2", title: "Bastion", price: price(700) }]);
  assert.deepEqual(rows(db), [["1", 500], ["2", 700], ["1", null]]);
});

test("history starts from the prices an existing database already has", () => {
  // Opening is what runs migrations, and :memory: cannot be opened twice.
  const path = `${process.env.TMPDIR ?? "/tmp"}/history-${process.pid}.db`;
  const old = open(path);
  try {
    old.exec(`DROP TABLE price_history; DROP TABLE price_refresh;
      INSERT INTO catalogue_price (store, store_id, currency, final_cents, fetched_at) VALUES ('steam', '1', 'AUD', 500, '2026-12-01'), ('steam', '2', NULL, NULL, '2026-12-01')`);
    const { user_version } = old.prepare("PRAGMA user_version").get();
    old.exec(`PRAGMA user_version = ${user_version - 2}`);
    old.close();
    const now = open(path);
    assert.deepEqual(rows(now), [["1", 500]]);
    now.close();
  } finally {
    for (const end of ["", "-wal", "-shm"]) rmSync(path + end, { force: true });
  }
});

// docs/adr/0007: history covers every priced Store, streaming or not.
test("a Game's history covers every Store that prices it and says which ones stream", () => {
  const db = open(":memory:");
  db.exec(`INSERT INTO gfn_entry (title, norm_title, store, status) VALUES ('Hades', 'hades', 'STEAM', 'AVAILABLE')`);
  for (const [store, id] of [["steam", "s"], ["gog", "g"], ["xbox", "x"]]) {
    replaceCatalogue(db, store, [{ id, title: "Hades", price: price(1000) }]);
  }
  assert.deepEqual(priceHistory(db, "hades").map((h) => [h.store, h.streams]), [["steam", true], ["gog", false], ["xbox", false]]);
  const html = historySection(priceHistory(db, "hades"));
  assert.equal(html.match(/class="history-chart"/g).length, 3);
  assert.equal(html.match(/doesn't stream/g).length, 2);
});

test("your own copy's product id is used where two products claim the title", async () => {
  const db = open(":memory:");
  db.exec("INSERT INTO entitlement (store, store_game_id, store_title, first_seen, last_seen) VALUES ('steam', '42', 'Prey', '', '')");
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ 42: { data: { price_overview: { currency: "AUD", final: 999, initial: 999, discount_percent: 0, final_formatted: "A$ 9.99" } } } });
  try {
    await fetchPrices(db, { delay: 0 });
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(priceHistory(db, "prey", [{ store: "steam", store_game_id: "42" }])[0].low, 999, "an owned Steam game is priced though no title resolves to it");
  assert.deepEqual(priceHistory(db, "prey"), []);
});
