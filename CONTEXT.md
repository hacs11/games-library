# Games Library

A single-user local web app that gathers the games Andrew owns across several digital stores into one list, showing where each game was bought and whether it can be streamed on GeForce NOW.

## Language

**Game**:
A single work, independent of where it was bought — one row in the list. Games are inferred by matching Entitlements, never reported directly by a Store.
_Avoid_: Title, product, app

**Entitlement**:
The right to play one Game, granted by one Store, carrying that Store's own identifier and title string. A Game with three Entitlements was bought in three places.
_Avoid_: Copy, licence, purchase, ownership

**Store**:
A digital storefront that grants Entitlements: Steam, GOG, Epic, Xbox.
_Avoid_: Platform, launcher, vendor

**Play Anywhere**:
The only kind of Xbox Entitlement this library holds — a purchase carrying a PC build alongside the console one. Console-only and cloud-only Xbox titles are out of scope, because they can be neither installed on the Mac nor streamed through a PC store.
_Avoid_: Cross-buy, Xbox PC, Game Pass

**Sync**:
A user-triggered fetch of the current Entitlements from one Store, which updates the local record of what that Store says is owned.
_Avoid_: Import, refresh, scrape

**Settle**:
Bringing every Game up to date with its Entitlements after they change: which Game each belongs to, what is hidden, artwork, scores and GeForce NOW support. A Sync fetches from one Store and then settles; so does pasting Xbox titles, confirming a match or merging.
_Avoid_: Reconcile, process, refresh

**Connection**:
The stored state of one outside source — its credential, where it needs one, and whether it last worked. Stores have one, and so do IGDB, gg.deals and GeForce NOW, which are not Stores. Connections expire and are re-established by hand.
_Avoid_: Login, session, auth

**GeForce NOW**:
The cloud streaming service, reached in Australia through the alliance partner Pentanet. Support is published per Store, not per Game.
_Avoid_: GFN Alliance, Pentanet, cloud gaming

**Unmatched Entitlement**:
An Entitlement that IGDB could not identify, or that matched a Game with low confidence. It waits in a tray for Andrew to assign it, and once assigned it is locked against future matching.
_Avoid_: Orphan, unlinked game, conflict

**Market Low**:
The cheapest price gg.deals can see for a Game anywhere, together with its all-time low. It names no Store, so it sits beside the per-store prices and is never one of them (docs/adr/0006).
_Avoid_: Best price, lowest price, deal

**Price History**:
What each Store has charged for a Game since this app began watching, one entry per change. It covers every Store that can be priced, whether or not GeForce NOW streams the Game from it (docs/adr/0007).
_Avoid_: Price log, trend, chart

**Operating System**:
Windows or Mac: what a Store's own copy of a Game installs on. It belongs to the Store's product, so two Entitlements to one Game can differ, and a Store that has not said is unknown rather than a no. Streaming on a Mac through GeForce NOW does not count (docs/adr/0008).
_Avoid_: Platform, OS version

**Keyshop**:
A reseller of game keys, priced by gg.deals separately from retail. A keyshop grants no Entitlement this library can read, so its price is shown labelled and on its own.
_Avoid_: Grey market, third-party store, reseller store
