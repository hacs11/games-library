import { replaceAll } from "./db.js";
import { historyWriter } from "./history.js";
import { normaliseTitle } from "./match.js";

// Where each priced Store's title→id table lives. Epic is absent on purpose
// (docs/adr/0005), and so is gg.deals, whose Market Low is not a Store price
// (docs/adr/0006).
export const CATALOGUES = {
  steam: { table: "steam_app", id: "appid" },
  gog: { table: "gog_app", id: "product_id" },
  xbox: { table: "xbox_app", id: "product_id" },
};

// An edition is the Game plus its DLC. GeForce NOW lists the base game, and
// streams it from any edition that contains it (docs/adr/0003), so when a Store
// sells no product under the base title itself its edition is what you buy.
// "Anniversary" needs "edition": Tomb Raider: Anniversary is a different game.
const EDITION = / (?:(?:game of the year|goty|ultimate|complete|definitive|digital deluxe|deluxe|gold|enhanced|special|premium|standard)(?: edition)?|anniversary edition)$/;

// Lends each base title its edition's value when no product claims the base
// title itself. Two editions and no Standard one is a guess, so it is dropped
// like any other ambiguous title; an ambiguous edition lends nothing.
function addEditions(byName, ambiguous) {
  const editions = new Map();
  for (const key of byName.keys()) {
    const base = key.replace(EDITION, "");
    if (base === key || !base || ambiguous.has(key) || byName.has(base)) continue;
    editions.set(base, [...(editions.get(base) ?? []), key]);
  }
  for (const [base, keys] of editions) {
    const pick = keys.length === 1 ? keys[0] : keys.find((k) => / standard(?: edition)?$/.test(k));
    if (pick) byName.set(base, byName.get(pick));
  }
}

// One Store product per normalised title. A title claimed by more than one
// product is dropped, not guessed: demos, editions and soundtracks share names,
// and the wrong price is worse than no price.
function resolveTitles(products) {
  const byName = new Map();
  const ambiguous = new Set();
  for (const p of products) {
    const key = normaliseTitle(p.title ?? "");
    if (!key) continue;
    if (byName.has(key) && byName.get(key).id !== p.id) ambiguous.add(key);
    else byName.set(key, p);
  }
  addEditions(byName, ambiguous);
  for (const key of ambiguous) byName.delete(key);
  return { byName, ambiguous };
}

// Why a refresh that stopped partway is not a finished one.
export const cutShort = (source, answered, asked) =>
  `${source} answered for ${answered} of ${asked} titles; the rest keep their older prices`;

// A price is { currency, final_cents, initial_cents, discount_percent,
// formatted }. A missing one is recorded as nulls: asked, and it has none.
export function priceWriter(db, store) {
  const save = db.prepare(
    `INSERT OR REPLACE INTO catalogue_price
       (store, store_id, currency, final_cents, initial_cents, discount_percent, formatted, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  const remember = historyWriter(db, store, now);
  return (id, p) => {
    save.run(
      store, id, p?.currency ?? null, p?.final_cents ?? null, p?.initial_cents ?? null,
      p?.discount_percent ?? null, p?.formatted ?? null, now,
    );
    remember(id, p);
  };
}

// Replaces what is known of a Store's catalogue with `products`, each
// { id, title, price }. Fetch every page first: a partial sweep must not erase
// anything, and nor may an empty answer. Steam prices its titles in a second
// pass, so its products carry no `price` and its old prices are left alone.
export function replaceCatalogue(db, store, products) {
  const { byName, ambiguous } = resolveTitles(products);
  if (byName.size === 0) throw new Error(`${store} catalogue came back empty; keeping the previous one.`);

  const { table, id: column } = CATALOGUES[store];
  const priced = products.some((p) => "price" in p);
  const app = db.prepare(`INSERT INTO ${table} (norm_title, ${column}) VALUES (?, ?)`);
  const save = priceWriter(db, store);
  const remember = historyWriter(db, store, new Date().toISOString());

  replaceAll(db, () => {
    // A product the Store no longer lists stops having a price today, rather
    // than appearing to hold its last one for ever.
    if (priced) {
      const kept = new Set([...byName.values()].map((p) => p.id));
      for (const { store_id } of db.prepare("SELECT store_id FROM catalogue_price WHERE store = ?").all(store)) {
        if (!kept.has(store_id)) remember(store_id, null);
      }
    }
    db.exec(`DELETE FROM ${table}`);
    if (priced) db.prepare("DELETE FROM catalogue_price WHERE store = ?").run(store);
    for (const [key, { id, price }] of byName) {
      app.run(key, id);
      if (priced) save(id, price);
    }
  });
  return { stored: byName.size, ambiguous: ambiguous.size };
}
