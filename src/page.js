import { SYSTEMS } from "./systems.js";

// What a page is showing lives in its URL. This is both halves of that — read
// from a request, written back into a link — so a filter is declared once and
// nothing on the page can forget to carry it.
const text = (v) => v ?? "";
const flag = (v) => v === "1";
const number = (v) => Number(v) || 0;
// How much of a long list is shown. Not a filter, but carried with them: a link
// that dropped it would snap the list back to its first page.
const limit = (v) => (v === "all" ? "all" : "");

// An operating system, or "unknown" for the Games no Store has said it of.
const system = (v) => (v === "unknown" || Object.hasOwn(SYSTEMS, v ?? "") ? v : "");

const LIBRARY = { q: text, store: text, os: system, genre: text, studio: text, sort: text, minScore: number, gfn: flag, all: flag, limit };
const DISCOVER = { q: text, store: text, os: system, sale: flag, low: flag, watch: flag, elsewhere: flag, sort: text, genre: text, studio: text, minScore: number, minDiscount: number, maxPrice: number, limit };

const read = (shape) => (url) => {
  const p = new URL(url, "http://x").searchParams;
  return Object.fromEntries(Object.entries(shape).map(([key, as]) => [key, as(p.get(key))]));
};

export const libraryFilters = read(LIBRARY);
export const discoverFilters = read(DISCOVER);

// Anything unset is left out, so clearing every filter is just the bare path.
export const qs = (filters, extra = {}) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...filters, ...extra })) {
    if (v !== "" && v !== false && v !== 0 && v != null) p.set(k, v === true ? "1" : v);
  }
  const s = p.toString();
  return s ? `?${s}` : "";
};
