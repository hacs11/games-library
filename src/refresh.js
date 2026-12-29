import { credential } from "./connection.js";
import { fetchMetacritic, fetchPrices, pendingCount, syncAppIds } from "./steam.js";
import { fetchMarketLows } from "./ggdeals.js";
import { rateGames } from "./match.js";
import { fetchCovers, pendingCovers } from "./covers.js";
import { fetchSteamSystems, pendingSystems } from "./systems.js";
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

// Runs [label, fn, measure] steps in order, or all at once with `together`; one
// failing does not stop the others. Pressed twice, it runs once. Resolves when
// the last step is done.
export function start(name, steps, { together = false } = {}) {
  if (jobs.has(name)) return jobs.get(name).done;
  const job = { steps, together, finished: new Set() };
  jobs.set(name, job);
  failed.delete(name);
  const run = async (step) => {
    const [label, fn] = step;
    try {
      await fn();
    } catch (err) {
      console.error(`${name}: ${err.message}`);
      failed.set(name, [...failures(name), `${typeof label === "function" ? label() : label}: ${err.message}`]);
    }
    job.finished.add(step);
  };
  job.done = (async () => {
    if (together) await Promise.all(steps.map(run));
    else for (const step of steps) await run(step);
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
// Steps run together are named together, and drop off the label as they finish.
function progress({ steps, together, finished }) {
  const left = steps.filter((step) => !finished.has(step));
  const count = { value: finished.size, max: steps.length };
  if (together) return { label: `Fetching ${left.map(([name]) => name).join(", ")}`, ...count };

  const [name, , measure] = left[0] ?? steps.at(-1);
  // A step that changes what it is doing — waiting out a rate limit, say —
  // gives its label as a function rather than a string.
  const label = typeof name === "function" ? name() : name;
  const fine = measure?.();
  return { label, ...(fine?.max ? fine : count) };
}

export const running = () => Object.fromEntries([...jobs].map(([name, job]) => [name, progress(job)]));

// Every price source, in the order the Connect page names them. GOG and Xbox
// need no login; Steam and gg.deals are asked only when there is a Connection
// to ask with.
const connectedSources = (db) =>
  ["Steam", "GOG", "Xbox", "gg.deals"].filter(
    (s) => (s !== "Steam" || credential(db, "steam")?.data) && (s !== "gg.deals" || credential(db, "ggdeals")?.data?.key),
  );

// How the last refresh of each source went, for the ones still connected.
export const priceRefreshes = (db) =>
  connectedSources(db).map((source) => ({
    source,
    ...db.prepare("SELECT attempted_at, completed_at, error FROM price_refresh WHERE source = ?").get(source),
  }));

// Notes when a source was asked and whether it finished. The error is thrown on
// so the job reports it too.
const recorded = (db, source, fn) => async () => {
  db.prepare(
    `INSERT INTO price_refresh (source, attempted_at) VALUES (?, ?)
       ON CONFLICT (source) DO UPDATE SET attempted_at = excluded.attempted_at`,
  ).run(source, new Date().toISOString());
  try {
    await fn();
    db.prepare("UPDATE price_refresh SET completed_at = ?, error = NULL WHERE source = ?").run(new Date().toISOString(), source);
  } catch (err) {
    db.prepare("UPDATE price_refresh SET error = ? WHERE source = ?").run(err.message, source);
    throw err;
  }
};

// Resolving 185k Steam apps then pricing ~3,000 of them: minutes, not seconds,
// so it runs in the background. Each source is its own host with its own
// limits, so they run together. `only` names the sources to ask.
export function refreshPrices(db, only = connectedSources(db)) {
  const steam = credential(db, "steam")?.data;
  const gg = credential(db, "ggdeals")?.data;
  // Steam's prices and gg.deals' Market Lows are both asked for by appid, so
  // both wait for the app list. If it fails, the ids from last time still do.
  let appIds;
  const steps = {
    Steam: async () => {
      appIds = syncAppIds(db, steam);
      try {
        await appIds;
      } finally {
        await fetchPrices(db);
      }
    },
    GOG: () => gog.syncCatalogue(db),
    Xbox: () => xbox.syncCatalogue(db),
    // A Market Low is not a Store price (docs/adr/0006), but it is fetched on
    // the same press: 24 requests against an hourly-refreshed source.
    "gg.deals": async () => {
      await appIds?.catch(() => {}); // Steam's step reports it
      await fetchMarketLows(db, gg);
    },
  };
  return start(
    "prices",
    connectedSources(db).filter((s) => only.includes(s)).map((s) => [s, recorded(db, s, steps[s])]),
    { together: true },
  );
}

const HOUR = 3_600_000;

// Prices refresh once a day. One that failed or was cut short is tried again
// after an hour, and only that one: GOG is a hundred requests, and need not be
// asked again because Steam was rate limited.
export const dueSources = (db, now = Date.now()) =>
  priceRefreshes(db)
    .filter((r) => {
      // Finished means finished since it was last asked: one interrupted by a
      // restart leaves no error, only an older completion.
      const finished = !r.error && r.completed_at >= r.attempted_at;
      return !r.attempted_at || now - Date.parse(r.attempted_at) >= (finished ? 24 : 1) * HOUR;
    })
    .map((r) => r.source);

// Covers for whatever the catalogue has gained since they were last fetched.
// Nothing pending is the usual answer; after a failure they wait an hour, like
// a price source, in case IGDB is down.
let coversFailedAt = -Infinity;
export function refreshCovers(db, now = Date.now()) {
  if (!credential(db, "igdb")?.data?.client_id || now - coversFailedAt < HOUR || pendingCovers(db, now).length === 0) return;
  return start("covers", [["Fetching Discover covers", async () => {
    try {
      await fetchCovers(db);
    } catch (err) {
      coversFailedAt = now;
      throw err;
    }
  }]]);
}

// The same for the operating systems of whatever Steam titles have been gained.
let systemsFailedAt = -Infinity;
export function refreshSystems(db, now = Date.now()) {
  if (now - systemsFailedAt < HOUR || pendingSystems(db, now).length === 0) return;
  return start("systems", [["Fetching Steam's operating systems", async () => {
    try {
      await fetchSteamSystems(db);
    } catch (err) {
      systemsFailedAt = now;
      throw err;
    }
  }]]);
}

// Looks often and acts rarely: a Mac that slept through the hour catches up
// soon after it wakes, which one 24-hour timer would not.
export function refreshDaily(db, every = 10 * 60_000) {
  const check = () => {
    const due = dueSources(db);
    if (due.length > 0) refreshPrices(db, due);
    refreshCovers(db);
    refreshSystems(db);
  };
  check();
  return setInterval(check, every);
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
