# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
docker compose up            # the only supported way to run it (ADR-0004) — http://localhost:3000
node --test "src/*.test.js"  # all tests. `node --test src/` fails with MODULE_NOT_FOUND
node --test src/price.test.js                       # one file
node --test --test-name-pattern "on-sale filter" "src/*.test.js"   # one test
```

There is no `npm test`, no build, no linter, and **no npm dependencies at all** — Node 24 standard library only (`node:sqlite`, `node:http`, `node:test`, global `fetch`, template literals for views). Keep it that way; adding a dependency is a design decision, not a convenience.

Writing to `data/library.db` from the host while the container is up corrupts the container's view of it (`database disk image is malformed`). Use the app's own buttons, or `docker restart games-library-web-1` after a host-side write. A `PreToolUse` hook (`.claude/hooks/guard-library-db.sh`) denies the write while the container is up; reads still work through `sqlite3 "file:data/library.db?mode=ro"`.

## Domain language

`CONTEXT.md` defines the vocabulary — Game, Entitlement, Store, Sync, Connection, Play Anywhere, Unmatched Entitlement, Market Low, Keyshop — with the words to avoid for each. Use these names in code, comments, commit messages and UI copy.

`docs/adr/` holds eight decisions that most changes will touch. Read the relevant one before working against it:

- **0001** Games are inferred by matching Entitlements against IGDB, never reported by a Store.
- **0002** Xbox Entitlements are typed by hand, Play Anywhere only.
- **0003** GeForce NOW support belongs to an *Entitlement*, not a Game.
- **0004** Compose-only, every credential in SQLite, entered through the Connect page.
- **0005** Epic stays unpriced: Cloudflare means a browser, and a browser is not worth 2.2% of the catalogue.
- **0006** gg.deals is a Market Low beside the per-store prices, never one of them — its free tier names no store.
- **0007** Prices refresh daily and every change is kept; the history covers every priced Store, streaming or not.
- **0008** An operating system belongs to a Store's product, and unknown is never shown as unsupported.

## Architecture

**Entitlement → Game.** `sync.js` fetches a Store's Entitlements, upserts them with `game_id` left alone, then hands over to `settle.js` — the one way in for anything that changes an Entitlement. `settleArrivals` asks IGDB about new ones (identification, artwork, genres and ratings, in that order, in `match.js`); `settle` works only from what is stored, so confirming, merging and removing stay instant. `connection.js` is the only module that touches `store_credential`. Each Store syncs alone: a failure marks that Store's credential and leaves every other Store untouched. Entitlements that stop appearing are never deleted.

**ADR-0003 governs anything per-store.** The `sells()` clause in `discover.js` exists because of it: a price is only shown for a Store that GeForce NOW actually lists that title under. Without it a GOG sale badges a Steam-only title −95% next to Steam's full price — this happened. Any new per-store attribute needs the same treatment.

The filters must agree with each other, too. `picked()` narrows `best_discount`/`best_price`/`best_saving` to the Store the Discover filter names, so "on sale" and the deal sorts mean on sale *at that Store* — an Xbox filter surfacing a Steam discount offers a sale that cannot be taken. The rating and the Market Low are deliberately **not** gated by either clause: a score and a storeless cheapest-anywhere belong to the Game.

**Catalogue prices** are keyed by `(store, store_id)` in `catalogue_price`, with a per-store title→id table (`steam_app`, `gog_app`, `xbox_app`). All three go through `replaceCatalogue` in `sweep.js`, so a Store's module only fetches and parses. The rule it holds: **a normalised title claimed by more than one product is dropped, not guessed** — editions, demos and soundtracks collide, and the wrong price is worse than no price. Each sweep collects everything in memory first and only replaces its rows once complete, so neither a partial fetch nor an empty answer can erase what is known.

**Views are template literals** in `views.js`, no framework. State lives in the query string, read and written by `page.js`, where a new filter is declared; a detail panel is its own URL (`?game=` on Library, `?title=` on Discover) so it is linkable and the back button closes it. `server.js` is a flat `"METHOD /path"` route table; POST handlers 303 back. Work that takes minutes runs through `refresh.js`, which reports progress and remembers why a step failed. It also owns the daily price refresh: `price_refresh` records when each source was asked and whether it finished, so a restart does not ask again and a failed source is retried alone.

**Price history** (`history.js`, drawn by `history-view.js`) is written by `priceWriter` in `sweep.js`, one row per change. It is the one price table that cannot be fetched again, so never rebuild it from a catalogue. An unanswered request must never reach `priceWriter`: a null there means "the Store has no price", and is recorded as one.

**Discover covers** (`covers.js`) are IGDB's portrait art, fetched in the background when the catalogue gains titles, with GeForce NOW's square art as the fallback. A match needs a Steam appid or a single exact IGDB name: another game's cover is worse than a blurred one.

**Migrations** are an array in `db.js` tracked by `PRAGMA user_version`. **Append only** — inserting in the middle means an existing database skips the new one and breaks at runtime.

## Store endpoints

Every one of these was verified against the live service before being written down; none is documented by its vendor.

| Store | What works |
|---|---|
| Steam | `IStoreService/GetAppList` for ids, `appdetails?filters=price_overview` 100 appids at a time. Metacritic is one appid per request and rate limited to ~200 per 5 min, so misses are remembered permanently. Operating systems come from `IStoreBrowseService/GetItems` with `include_platforms`: no key, 100 appids at a time, false values left out. |
| GOG | `catalog.gog.com/v1/catalog`, unauthenticated, 100/page, `operatingSystems` included (`osx` is Mac). Galaxy's own public OAuth client for owned games. |
| Xbox | `emerald.xboxservices.com/xboxcomfd/browse`, unauthenticated, 25/page. `Filters` must be **base64 of the JSON filter map** (the `PlayWith=XboxPlayAnywhere` in the page URL returns a 500), an **MS-CV header is mandatory** but never validated, and discounts arrive as `19.999998`. |
| Epic | Owned games only. Prices are unreachable: `store.epicgames.com/graphql` and the browse page are both **Cloudflare 403** to anything but a real browser, and the authenticated catalog service returns a list price with **no discount field anywhere**. ADR-0005 has the full table of what was tried. |
| GeForce NOW | Pentanet's `cloud.gg/api/games/list/{page}/{size}` — **zero-indexed**, page 1 silently drops the first 100 games. NVIDIA's static list is not a complete catalogue and is fetched only for the Steam appids it carries. |
| gg.deals | `api.gg.deals/v1/prices/by-steam-app-id/`, keyed by Steam appid, 100 ids per request. The **documented** `gg.deals/api/...` host is a Cloudflare 403 to anything but a browser; the `api.` host answers plain JSON. Prices arrive as decimal strings, not cents. |

## Testing

Tests stub global `fetch` and use `open(":memory:")`; there are no fixtures on disk and no test framework beyond `node:test`. Test names are sentences stating the rule being defended ("a price is hidden for a store GeForce NOW does not list the title under"), and the ones guarding an ADR say which.

## Design

`design_handoff_games_library/` is the Nocturne redesign reference — read it for exact spacing and colour values, but it is a prototype in a proprietary component format and must not be ported literally. `static/nocturne.css` is the design system; the two signals it insists on are store ownership on every row and GeForce NOW as the one green accent.
