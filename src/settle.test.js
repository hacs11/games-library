import { test } from "node:test";
import assert from "node:assert/strict";
import { listGames, open } from "./db.js";
import { saveCredential } from "./connection.js";
import { syncGfn } from "./gfn.js";
import { syncStore } from "./sync.js";
import { confirmMatch, settleArrivals } from "./settle.js";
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
