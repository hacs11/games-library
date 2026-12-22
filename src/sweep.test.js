import { test } from "node:test";
import assert from "node:assert/strict";
import { open } from "./db.js";
import { replaceCatalogue } from "./sweep.js";
import { syncAppIds } from "./steam.js";

const product = (id, title) => ({ id, title });
const known = (db) =>
  Object.fromEntries(db.prepare("SELECT norm_title, appid FROM steam_app").all().map((r) => [r.norm_title, r.appid]));

test("a title claimed by two products is dropped, and one product listed twice is not two", () => {
  const db = open(":memory:");
  const result = replaceCatalogue(db, "steam", [
    product("1", "Hades"), product("2", "HADES"), product("3", "Bastion"), product("3", "Bastion"), product("4", null),
  ]);
  assert.deepEqual(known(db), { bastion: "3" });
  assert.deepEqual(result, { stored: 1, ambiguous: 1 });
});

// docs/adr/0003: GeForce NOW streams the base game from any edition holding it.
test("an edition prices its base title only when no product carries the base title itself", () => {
  const db = open(":memory:");
  replaceCatalogue(db, "steam", [
    product("w3", "The Witcher 3: Wild Hunt - Complete Edition"),
    product("cp", "Cyberpunk 2077"),
    product("cpu", "Cyberpunk 2077: Ultimate Edition"),
    product("r-std", "Remnant II - Standard Edition"),
    product("r-dlx", "Remnant II - Deluxe Edition"),
    product("c-ult", "Control Ultimate Edition"),
    product("c-gold", "Control Gold Edition"),
    product("tra", "Tomb Raider: Anniversary"),
  ]);
  const apps = known(db);
  assert.equal(apps["the witcher 3 wild hunt"], "w3");
  assert.equal(apps["cyberpunk 2077"], "cp", "the base product wins over its edition");
  assert.equal(apps["remnant ii"], "r-std", "of several editions, the Standard one is the base game");
  assert.equal("control" in apps, false, "two editions and no Standard one is a guess");
  assert.equal("tomb raider" in apps, false, "Anniversary without Edition is its own game");
});

test("an empty Steam app list is refused rather than wiping every appid Discover prices by", async () => {
  const db = open(":memory:");
  replaceCatalogue(db, "steam", [product("620", "Portal 2")]);
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ response: {} });
  try {
    await assert.rejects(() => syncAppIds(db, { api_key: "k" }), /came back empty/);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(known(db), { "portal 2": "620" });
});
