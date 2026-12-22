# Prices refresh daily, and every change is kept

A refresh used to run only when its button was pressed, and each one overwrote the last. A deal was as fresh as the last press, and nothing could say whether a price was good for that Store.

## Decision

**Prices refresh once a day while the app is running.** Steam, GOG, Xbox and gg.deals are each due 24 hours after they were last asked. One that failed, was rate limited or was interrupted is due again after an hour, alone. `price_refresh` holds this in the database, so a restart does not start the day over. The timer lives in the web process and looks every ten minutes, because the Mac sleeps and a single 24-hour timer would drift with it. A Sync stays a button: what you own changes when you buy something.

**`price_history` holds one row per change**, keyed by `(store, store_id)`. Unchanged prices write nothing, so ten thousand products a day cost only what moved. It is keyed by product id because the title→id tables are rebuilt on every sweep.

**The panels show every priced Store, streaming or not.** docs/adr/0003 hides a price from Discover when GeForce NOW does not list the title under that Store, because there a price is a suggestion to buy. A history is a record of what the game has cost, so all of them are shown and the ones that do not stream are labelled. No history figure may feed `best_price`, `best_discount` or a badge.

## Considered Options

A cron container would keep the schedule outside the app, but would write to the SQLite file from a second process, which docs/adr/0004 and the write guard exist to avoid. Storing a full snapshot daily is simpler to query and grows by about thirteen thousand rows a day to say, mostly, that nothing happened.

## Consequences

This is the first price data that cannot be fetched again, which puts `data/library.db` in the same position as the hand-typed Xbox Entitlements (docs/adr/0002).

An answer that is not an answer must never be recorded as a missing price: Steam sometimes returns a bare `null` for a whole batch, and saving that would write a hundred false endings into the history.

Epic has no history, because it has no price (docs/adr/0005). gg.deals' Market Low has none either: it names no Store (docs/adr/0006), and already carries its own all-time low.

Steam is now asked about every catalogue title and every Game you own, not only the ones GeForce NOW lists under Steam: about thirty requests rather than twenty.
