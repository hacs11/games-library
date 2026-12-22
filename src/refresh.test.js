import { test } from "node:test";
import assert from "node:assert/strict";
import { open } from "./db.js";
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

test("a failed price step says so on the Connect page, and the steps after it still run", async () => {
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
