// The price history in both detail panels: one small chart per Store, on shared
// scales, so two Stores at the same price are two lines and not one on top of
// the other. `history` is what history.js's priceHistory returns.
const NAMES = { steam: "Steam", gog: "GOG", xbox: "Xbox" };
const ZONE = "Australia/Sydney"; // the prices are Australian, and the container's clock is UTC
const DAY = 86_400_000;
const W = 340;
const H = 44;

const day = (iso) => new Date(iso).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: ZONE });
const money = (c) => (c === 0 ? "Free" : `A$${(c / 100).toFixed(2)}`);
const off = (c) => (c.discount_percent > 0 ? ` (−${c.discount_percent}%)` : "");

// Each price held from the day it was seen until the next change; the last one
// until the Store was last asked, not until now.
const spans = ({ changes, checked }) =>
  changes.map((c, i) => ({ ...c, from: Date.parse(c.seen_at), to: Date.parse(changes[i + 1]?.seen_at ?? checked) }));

function chart(store, x, y) {
  const held = spans(store);
  let pen = false;
  const path = held
    .map((s) => {
      if (s.final_cents === null) return (pen = false), "";
      const start = `${pen ? "L" : "M"}${x(s.from)} ${y(s.final_cents)}`;
      pen = true;
      return `${start}L${x(s.to)} ${y(s.final_cents)}`;
    })
    .join("");
  // The hover target is the whole stretch a price held for, not its thin line.
  const targets = held
    .map((s, i) => {
      const width = Math.max(x(s.to) - x(s.from), 4);
      const until = i === held.length - 1 ? "" : ` to ${day(s.to)}`;
      return `<rect x="${Math.min(x(s.from), W - width).toFixed(1)}" y="0" width="${width.toFixed(1)}" height="${H}"><title>${
        s.final_cents === null ? "No price" : `${money(s.final_cents)}${off(s)}`
      }, from ${day(s.from)}${until}</title></rect>`;
    })
    .join("");
  return `<svg class="history-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${NAMES[store.store]} price from ${day(held[0].from)}, lowest ${money(store.low)}">
    <line x1="0" x2="${W}" y1="${H}" y2="${H}"/><path d="${path}" stroke-linecap="round"/>${targets}
  </svg>`;
}

export function historySection(history = [], { epic = false } = {}) {
  const note = epic ? `<p class="muted" style="font-size:11px;margin:8px 0 0">Epic publishes no price this app can read, so it has no history here.</p>` : "";
  if (history.length === 0) {
    return `<h6 style="margin-top:20px">Price history</h6>
  <p class="muted" style="font-size:13px;margin:0">No Steam, GOG or Xbox price seen yet.</p>${note}`;
  }

  const end = Math.max(...history.map((h) => Date.parse(h.checked)));
  // Under a week of history is drawn on a week's axis: stretched to the full
  // width, one day would look like a long steady price.
  const begin = Math.min(end - 7 * DAY, ...history.map((h) => Date.parse(h.changes[0].seen_at)));
  const top = Math.max(1, ...history.flatMap((h) => h.changes.map((c) => c.final_cents ?? 0)));
  const x = (t) => Number((((t - begin) / (end - begin)) * W).toFixed(1));
  const y = (c) => Number((H - 2 - (c / top) * (H - 4)).toFixed(1));

  const rows = history.map((h) => {
    const now = h.changes.at(-1);
    return `<div class="history-row">
    <div class="history-head"><span>${NAMES[h.store]}</span>${h.streams ? "" : `<span class="muted" style="font-size:11px">doesn't stream</span>`}
      <span class="history-figures">${now.final_cents === null ? "No price now" : `${money(now.final_cents)}${off(now)}`} <span class="muted">· low ${money(h.low)}</span></span></div>
    ${chart(h, x, y)}
  </div>`;
  });

  const log = history
    .flatMap((h) => h.changes.map((c) => ({ ...c, store: h.store })))
    .sort((a, b) => b.seen_at.localeCompare(a.seen_at));

  return `<h6 style="margin-top:20px">Price history</h6>
  ${rows.join("")}
  <div class="history-span muted"><span>${day(begin)}</span><span>${day(end)}</span></div>
  <p class="muted" style="font-size:11px;margin:8px 0 0">Seen by this app since ${day(Math.min(...history.map((h) => Date.parse(h.changes[0].seen_at))))}. Charts share one scale, from A$0 to ${money(top)}.</p>${note}
  <details class="history-log"><summary>Every change (${log.length})</summary>
    <table><thead><tr><th>Date</th><th>Store</th><th>Price</th></tr></thead><tbody>
    ${log.map((c) => `<tr><td>${day(c.seen_at)}</td><td>${NAMES[c.store]}</td><td>${c.final_cents === null ? "No price" : `${money(c.final_cents)}${off(c)}`}</td></tr>`).join("")}
    </tbody></table></details>`;
}
