# An operating system belongs to a Store's product, and unknown is not a no

The Library and Discover can be filtered to what installs on Windows or on Mac. The obvious place to keep that is the Game, and IGDB publishes a platform list for every Game it knows. It is the wrong place: one Store can sell a Mac build that another does not, so a Game-level answer would say a copy you own runs on the Mac when it does not. This is docs/adr/0003 again.

## Decision

**`store_system` is keyed by `(store, store_id)`**, like a price. Each Store is asked about its own product:

- **Steam** through `IStoreBrowseService/GetItems`, 100 appids at a time, when a title is new and again after 30 days.
- **GOG** in answers already being fetched: `worksOn` for what you own, `operatingSystems` in its catalogue.
- **Epic** from `releaseInfo` for what you own. It publishes nothing reachable for the rest (docs/adr/0005).
- **Xbox** is not asked. Everything here is Play Anywhere (docs/adr/0002), so it is Windows and never Mac.

**A filter with a Store filter asks about that Store.** Mac with GOG means a Mac build on GOG. On Discover an operating system also obeys `sells()`, as a price does.

**Unknown is its own answer.** A title no Store has described is left out of a Windows or Mac list, and the page says how many were and links to them.

**Streaming does not count.** GeForce NOW plays almost everything here on a Mac; if that counted, the filter would say nothing.

## Considered Options

IGDB's platforms as a fallback for the unknowns would fill gaps on Discover, at the price of an answer that names no Store sitting among answers that do.

## Consequences

On Discover, titles sold only on Epic, Ubisoft Connect, Battle.net or the EA app are unknown. A title listed on Steam and Epic is described by Steam alone, and its panel says Epic's is not known.

Epic games already in the Library are unknown until the next Epic Sync.
