import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverFilters, libraryFilters, qs } from "./page.js";
import { listPage } from "./views.js";

test("a page's filters survive the round trip through its URL", () => {
  const library = "/?q=half+life&store=steam&os=mac&genre=Action&studio=Valve&sort=year&minScore=80&gfn=1&all=1&limit=all";
  const discover = "/discover?q=x&store=GOG&os=unknown&sale=1&low=1&watch=1&elsewhere=1&sort=price&genre=RPG&studio=CDPR&minScore=75&minDiscount=50&maxPrice=10&limit=all";
  assert.equal(`/${qs(libraryFilters(library))}`, library);
  assert.equal(`/discover${qs(discoverFilters(discover))}`, discover);
});

test("unset or nonsense filters leave the bare path", () => {
  assert.equal(qs(libraryFilters("/?os=linux&minScore=abc&limit=7&gfn=no&unknown=1")), "");
});

test("opening a Game from a fully shown Library keeps it fully shown", () => {
  const html = listPage([{ id: 1, title: "Hades", stores: [] }], libraryFilters("/?limit=all"), { matching: 1, total: 1 });
  assert.match(html, /class="tile"[^>]*href="\/\?limit=all&view=grid&game=1"/);
});

test("pressing Apply keeps the GeForce NOW filter on", () => {
  const form = (url) => listPage([], libraryFilters(url)).match(/<form class="filters"[\s\S]*?<\/form>/)[0];
  assert.match(form("/?gfn=1"), /<input type="hidden" name="gfn" value="1">/);
  assert.doesNotMatch(form("/"), /name="gfn"/);
});
