import { test } from "node:test";
import assert from "node:assert/strict";
import { open } from "./db.js";
import { saveCredential } from "./connection.js";
import { coverCounts, fetchCovers, pendingCovers } from "./covers.js";
import { discover } from "./discover.js";
import { failures, refreshCovers } from "./refresh.js";

const SQUARE = "https://img.nvidiagrid.net/a.jpg";
const tall = (id) => `https://images.igdb.com/igdb/image/upload/t_cover_big/${id}.jpg`;

const catalogue = () => {
  const db = open(":memory:");
  saveCredential(db, "igdb", { client_id: "c", client_secret: "s", access_token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  const add = db.prepare("INSERT INTO gfn_entry (title, norm_title, store, status, image_url) VALUES (?, ?, ?, 'AVAILABLE', ?)");
  for (const [title, norm, store] of [
    ["Hades", "hades", "STEAM"], ["Prey", "prey", "EPIC"], ["Rayman® Legends", "rayman legends", "UPLAY"], ["Twins", "twins", "EPIC"],
  ]) add.run(title, norm, store, SQUARE);
  // Steam sells something called Prey; the GeForce NOW one is Epic's.
  db.exec("INSERT INTO steam_app (norm_title, appid) VALUES ('hades', '1'), ('prey', '2')");
  return db;
};

// Answers as IGDB does, and records the questions.
const igdb = async (db, fn, { down = null } = {}) => {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, { body } = {}) => {
    const endpoint = String(url).split("/").pop();
    asked.push([endpoint, body]);
    if (endpoint === down) return new Response("no", { status: 503 });
    if (endpoint === "external_game_sources") return Response.json([{ id: 1, name: "Steam" }]);
    if (endpoint === "external_games") return Response.json([{ uid: "1", game: { id: 10, name: "Hades" } }]);
    if (/where name/.test(body)) {
      return Response.json([{ id: 30, name: "Rayman Legends" }, { id: 40, name: "Twins" }, { id: 41, name: "Twins" }]);
    }
    return Response.json([10, 30].map((id) => ({ id, cover: { image_id: `co${id}` } })));
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return asked;
};
const covers = (db) => Object.fromEntries(discover(db).titles.map((t) => [t.title, t.cover_url]));

test("Discover shows IGDB's cover where the match is certain and GeForce NOW's art where it is not", async () => {
  const db = catalogue();
  const asked = await igdb(db, () => fetchCovers(db));
  assert.deepEqual(covers(db), {
    Hades: tall("co10"),
    Prey: SQUARE,
    "Rayman® Legends": tall("co30"),
    Twins: SQUARE,
  });
  assert.doesNotMatch(asked.find(([e]) => e === "external_games")[1], /"2"/, "an Epic title is not looked up by a Steam namesake's appid");
  assert.ok(!asked.some(([e]) => e === "alternative_names"), "an alias is not certain");
  assert.deepEqual({ ...coverCounts(db) }, { titles: 4, tall: 2 });
});

test("covers are asked for once, misses included, and again after a month", async () => {
  const db = catalogue();
  await igdb(db, () => fetchCovers(db));
  assert.equal(pendingCovers(db).length, 0);
  assert.equal(pendingCovers(db, Date.now() + 31 * 86_400_000).length, 4);
  db.exec("INSERT INTO gfn_entry (title, norm_title, store) VALUES ('New', 'new', 'STEAM')");
  assert.deepEqual(pendingCovers(db).map((t) => t.title), ["New"]);
});

test("an IGDB outage leaves titles pending, says why, and is not retried for an hour", async () => {
  const db = catalogue();
  assert.equal(refreshCovers(open(":memory:")), undefined, "nothing to ask with, nothing asked");
  await igdb(db, () => refreshCovers(db), { down: "external_games" });
  assert.equal(pendingCovers(db).length, 4);
  assert.match(failures("covers")[0], /returned 503/);
  assert.equal(refreshCovers(db), undefined);
  await igdb(db, () => refreshCovers(db, Date.now() + 3_700_000));
  assert.equal(pendingCovers(db).length, 0);
});
