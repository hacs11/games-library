import { test } from "node:test";
import assert from "node:assert/strict";
import { listGames, open } from "./db.js";
import { saveCredential } from "./connection.js";
import { syncGfn } from "./gfn.js";
import { syncStore } from "./sync.js";
import { confirmMatch, settle, settleArrivals } from "./settle.js";
import { addTitles, XBOX } from "./xbox.js";

const GFN = [{
  title: "Hades", genres: ["ACTION"], images: { KEY_ART: "https://gfn/hades.jpg" },
  variants: [{ id: 1, appStore: "STEAM" }, { id: 2, appStore: "XBOX" }],
}];

// GeForce NOW's catalogue and an IGDB that knows Hades by name.
const world = async (url, { body = "" } = {}) => {
  const u = String(url);
  if (u.includes("cloud.gg")) return Response.json({ success: true, data: GFN });
  if (!u.endsWith("/v4/games")) return Response.json([]);
  if (body.includes("where name")) return Response.json([{ id: 7, name: "Hades" }]);
  if (body.includes("cover")) return Response.json([{ id: 7, cover: { image_id: "art" }, genres: [{ name: "Roguelike" }] }]);
  if (body.includes("aggregated")) return Response.json([{ id: 7, aggregated_rating: 93, aggregated_rating_count: 9 }]);
  return Response.json([{ id: 7, game_type: 0 }]);
};

const withWorld = async (fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = world;
  try {
    const db = open(":memory:");
    saveCredential(db, "igdb", { client_id: "c", client_secret: "s", access_token: "t", expires_at: "2999-01-01" });
    await syncGfn(db);
    return await fn(db);
  } finally {
    globalThis.fetch = real;
  }
};

test("a Store Sync gives new Entitlements their GeForce NOW support without waiting for the next GeForce NOW Sync", () =>
  withWorld(async (db) => {
    saveCredential(db, "steam", {});
    await syncStore(db, "steam", async () => [{ store_game_id: "1", store_title: "Hades" }]);
    assert.equal(listGames(db)[0].streamable, true);
  }));

test("pasted Xbox titles arrive with artwork, genres and a score, as synced ones do", () =>
  withWorld(async (db) => {
    addTitles(db, "Hades");
    await settleArrivals(db, XBOX);
    const [game] = listGames(db);
    assert.match(game.cover_url, /art\.jpg$/);
    assert.deepEqual([game.genres, game.rating, game.streamable], ["Roguelike", 93, true]);
  }));

test("confirming a match settles from what is stored, without asking IGDB", () =>
  withWorld(async (db) => {
    addTitles(db, "Haydes");
    globalThis.fetch = () => assert.fail("a tray confirmation went to the network");
    confirmMatch(db, db.prepare("SELECT id FROM entitlement").get().id, "Hades");
    assert.equal(listGames(db)[0].cover_url, "https://gfn/hades.jpg");
  }));

// docs/adr/0003. A library with one Steam Entitlement and a GeForce NOW catalogue.
const owned = (appid, title, ...listed) => {
  const db = open(":memory:");
  db.prepare("INSERT INTO entitlement (store, store_game_id, store_title, first_seen, last_seen) VALUES ('steam', ?, ?, '', '')").run(appid, title);
  for (const [store, norm] of listed) {
    db.prepare("INSERT INTO gfn_entry (title, norm_title, store, status) VALUES (?, ?, ?, 'AVAILABLE')").run(norm, norm, store);
  }
  settle(db);
  return db;
};
const support = (db) => db.prepare("SELECT gfn_title FROM entitlement").get().gfn_title;

test("a Steam Entitlement matches GeForce NOW by the name Steam's catalogue has for its appid", () => {
  const db = owned("409710", "BioShock Remastered", ["STEAM", "bioshock legacy edition"]);
  assert.equal(support(db), null, "the owned-games title alone finds nothing");
  db.exec("INSERT INTO steam_app (norm_title, appid) VALUES ('bioshock legacy edition', '409710')");
  settle(db);
  assert.equal(support(db), "bioshock legacy edition");
});

test("the name Steam's catalogue has never borrows another Store's support", () => {
  const db = owned("409710", "BioShock Remastered", ["EPIC", "bioshock legacy edition"]);
  db.exec("INSERT INTO steam_app (norm_title, appid) VALUES ('bioshock legacy edition', '409710')");
  settle(db);
  assert.equal(support(db), null);
});

test("a Store renaming a product keeps its support until GeForce NOW drops the entry", () => {
  const db = owned("7670", "BioShock", ["STEAM", "bioshock"]);
  db.exec("UPDATE entitlement SET store_title = 'BioShock (2007)'");
  settle(db);
  assert.equal(support(db), "bioshock");
  db.exec("DELETE FROM gfn_entry");
  settle(db);
  assert.equal(support(db), null);
});
