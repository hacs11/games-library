import { credential } from "./connection.js";
import { fetchMetacritic, fetchPrices, pendingCount, syncAppIds } from "./steam.js";
import { fetchMarketLows } from "./ggdeals.js";
import { rateGames } from "./match.js";
import { criticScores } from "./igdb.js";
import * as gog from "./gog.js";
import * as xbox from "./xbox.js";

// Work that takes minutes should not hold the browser open for minutes. It
// runs in the background and reports which step it is on; the page polls
// /jobs. Kept in memory on purpose — a job does not outlive the process running
// it, and a restart mid-refresh loses nothing but the bar.
const jobs = new Map();

// Why the last run's steps failed, until the next run of the same job. Prices
// and scores have no Connection to record it on, and the bar used to finish
// as if nothing had gone wrong.
const failed = new Map();

export const failures = (name) => failed.get(name) ?? [];

// Runs [label, fn, measure] steps in order; one failing does not stop the next.
// Pressed twice, it runs once. Resolves when the last step is done.
export function start(name, steps) {
  if (jobs.has(name)) return jobs.get(name).done;
  const job = { steps, step: 0 };
  jobs.set(name, job);
  failed.delete(name);
  job.done = (async () => {
    for (const [label, fn] of steps) {
      try {
        await fn();
      } catch (err) {
        console.error(`${name}: ${err.message}`);
        failed.set(name, [...failures(name), `${typeof label === "function" ? label() : label}: ${err.message}`]);
      }
      job.step++;
    }
    jobs.delete(name);
  })();
  return job.done;
}

// For work that must not be skipped when it is already running: a second paste
// adds titles the first match has already gone past. The running job walks the
// same array, so a step added to it is picked up.
export const queue = (name, step) => (jobs.has(name) ? jobs.get(name).steps.push(step) : start(name, [step]));

// Step count is the fallback bar; a step with its own measure (Metacritic asks
// one appid at a time and can say how many are left) reports that instead.
function progress(job) {
  const [name, , measure] = job.steps[job.step] ?? job.steps[job.steps.length - 1];
  // A step that changes what it is doing — waiting out a rate limit, say —
  // gives its label as a function rather than a string.
  const label = typeof name === "function" ? name() : name;
  const fine = measure?.();
  return fine?.max
    ? { label, value: fine.value, max: fine.max, step: job.step + 1, steps: job.steps.length }
    : { label, value: job.step, max: job.steps.length, step: job.step + 1, steps: job.steps.length };
}

export const running = () => Object.fromEntries([...jobs].map(([name, job]) => [name, progress(job)]));

// Resolving 185k Steam apps then pricing ~1,900 of them: minutes, not seconds,
// so it is a button rather than part of any Sync.
export function refreshPrices(db) {
  const steam = credential(db, "steam")?.data;
  const gg = credential(db, "ggdeals")?.data;
  return start("prices", [
    // GOG and Xbox are unauthenticated, so they run whether or not Steam is
    // connected — one store failing must not cost you the other's prices.
    ["Resolving Steam app ids", () => steam && syncAppIds(db, steam)],
    ["Pricing the Steam catalogue", () => steam && fetchPrices(db)],
    ["Pricing the GOG catalogue", () => gog.syncCatalogue(db)],
    ["Pricing the Xbox catalogue", () => xbox.syncCatalogue(db)],
    // A Market Low is not a Store price (docs/adr/0006), but it is fetched on
    // the same press: 24 requests against an hourly-refreshed source.
    ["Fetching gg.deals market lows", () => gg?.key && fetchMarketLows(db, gg)],
  ]);
}

// One press works through everything still pending. fetchMetacritic stops when
// Steam's ~200-per-5-minutes window is spent, so the window is waited out
// rather than taken for the end — but two passes in a row that get nowhere are
// not a rate limit, and that is the end.
export function refreshScores(db, { delay, wait = 5 * 60_000 } = {}) {
  const baseline = pendingCount(db);
  const fetching = "Fetching Metacritic scores";
  let label = fetching;
  const metacritic = async () => {
    for (let left = baseline, idle = 0; left > 0; ) {
      label = fetching;
      await fetchMetacritic(db, { delay });
      const now = pendingCount(db);
      idle = now < left ? 0 : idle + 1;
      left = now;
      if (idle === 2) throw new Error(`Steam stopped answering with ${left} still to fetch`);
      if (idle === 1) {
        label = "Waiting out Steam's rate limit";
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  };
  return start("ratings", [
    // Metacritic writes each score as it lands, so how far the pending count
    // has fallen is progress in itself — no instrumenting the loop.
    [() => label, metacritic, () => ({ value: baseline - pendingCount(db), max: baseline })],
    [
      "Fetching IGDB critic aggregates",
      async () => {
        const { error } = await rateGames(db, criticScores);
        if (error) throw error;
      },
    ],
  ]);
}
