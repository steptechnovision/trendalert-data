// Fails the workflow when the 2.0 feeds stop refreshing, but only AFTER the
// data has been committed and published. GitHub then emails the repo owner.
//
// v2.js rewrites pipeline / rhp / updates on every run in which SEBI answered,
// so their age is the real health signal. One slow or failed run is normal and
// stays quiet; two days without SEBI data is a real problem.
//
// Also fails when a retired feed is missing or holds data again (see README,
// "Retired feeds": old app versions scrape websites themselves if it's gone).

import { readFile } from 'node:fs/promises';

const STALE_FAIL_HOURS = 48;
const V2 = ['pipeline', 'rhp', 'updates', 'calendar'];
const RETIRED = [
  'gmp', 'calendar', 'subscription', 'indices', 'listing', 'stocks_today',
  'penny', 'intraday', 'gainers', 'losers', 'week52_high', 'week52_low',
  'bulk_deals', 'news', 'ipo_reviews', 'upcoming_mainboard', 'upcoming_sme',
];

const read = async (path) =>
  JSON.parse(await readFile(new URL(`./docs/data/${path}.json`, import.meta.url), 'utf8'));

const problems = [];

for (const feed of V2) {
  try {
    const j = await read(`v2/${feed}`);
    const age = (Date.now() - Date.parse(j.updatedAt)) / 3600e3;
    if (!Array.isArray(j.items)) problems.push(`v2/${feed}: no items list`);
    else if (!(age < STALE_FAIL_HOURS)) {
      const msg = `v2/${feed}: not refreshed for ${Math.round(age)}h`;
      // The calendar keeps its last file when there is no IPO at all to show,
      // so an old one alone can be a quiet market, not a fault.
      if (feed === 'calendar') console.log(`::warning title=Calendar not refreshed::${msg}`);
      else problems.push(msg);
    } else console.log(`v2/${feed}: ${j.items.length} items, ${age.toFixed(1)}h old`);
  } catch (e) {
    problems.push(`v2/${feed}: unreadable (${e.message})`);
  }
}

for (const feed of RETIRED) {
  try {
    const j = await read(feed);
    if (!Array.isArray(j.items) || j.items.length) problems.push(`${feed}: retired feed must stay an empty list`);
  } catch (e) {
    problems.push(`${feed}: retired feed must exist as an empty list (${e.message})`);
  }
}

if (!problems.length) {
  console.log('Feed health OK.');
  process.exit(0);
}
for (const p of problems) console.log(`::error title=Feed problem::${p}`);
console.log(`\n${problems.length} problem(s):\n - ${problems.join('\n - ')}`);
process.exit(1);
