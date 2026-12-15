// 2.0 data feeds — official public filings only, fully automatic.
//
// Owner decision (12 Dec 2026): nothing is typed by hand. Whatever can be
// fetched automatically from a permitted source is published; whatever can't
// is left out of 2.0. Rules (DEV-NOTES §1, Figma "Data sources plan"):
//   - Never fetch NSE / BSE pages, never copy other apps' websites.
//   - SEBI: facts + links only. Linking needs no permission (SEBI website
//     policy); its pages open in the user's own browser.
//   - No prices of any kind. Facts only, each with its source.
//
// Writes docs/data/v2/:
//   calendar.json  mainboard IPOs whose RHP is filed with SEBI. Dates, the
//                  registrar and other cover-page facts come from the
//                  offer's abridged prospectus (pages 1–2, same facts as the
//                  RHP cover). Allotment / refund / listing follow SEBI's
//                  T+1 / T+2 / T+3 timetable ("on or about", as in the RHP).
//   pipeline.json  companies with a draft offer document at SEBI ("review")
//                  or an RHP filed (SEBI observations received → "approved").
//   updates.json   SEBI press releases (public RSS: title + link) and new
//                  filings, written in our own words.
//   rhp.json       per IPO: official document links + cover-page facts.
//   _cache.json    parsed abridged prospectuses (SEBI is slow; parse once).
//
// Runs after the main scrape (see scrape.yml) with a time budget, so it can
// never delay or break the current app's feeds.

import { load } from 'cheerio';
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { getDocument, PDFDataRangeTransport } from 'pdfjs-dist/legacy/build/pdf.mjs';

const OUT = new URL('./docs/data/v2/', import.meta.url);
const SEBI = 'https://www.sebi.gov.in';
const UA = 'Mozilla/5.0 (compatible; ipo-calendar-data/2.0)';
const LIST = (smid) => `${SEBI}/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=${smid}`;
const RSS = `${SEBI}/sebirss.xml`;

const BUDGET_MS = Number(process.env.V2_BUDGET_MS || 12 * 60 * 1000);
const MAX_PDFS = Number(process.env.V2_MAX_PDFS || 8);
const MAX_TRIES = 3; // per document, across runs
const COVER_V = 2; // bump when parseCover reads something new → documents are read again
const t0 = Date.now();
const timeLeft = () => BUDGET_MS - (Date.now() - t0);

const norm = (s) => (s || '').toString().replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('  [v2]', ...a);

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function fetchRetry(url, { headers = {}, timeout = 90000, tries = 3 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeout) });
      if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status}`);
      return r;
    } catch (e) {
      last = e;
      await sleep(1500 * (i + 1));
    }
  }
  throw last;
}

const getText = async (url) => (await fetchRetry(url)).text();

/// Reads selected pages of a PDF with HTTP range requests, so a large file
/// costs only the bytes those pages need.
async function pdfPages(url, pages) {
  const head = await fetchRetry(url, { headers: { Range: 'bytes=0-0' } });
  const total = Number((head.headers.get('content-range') || '').split('/')[1] || head.headers.get('content-length'));
  await head.arrayBuffer().catch(() => {});
  if (!total) throw new Error('no length');
  const range = async (a, b) =>
    new Uint8Array(await (await fetchRetry(url, { headers: { Range: `bytes=${a}-${b - 1}` } })).arrayBuffer());
  const first = await range(0, Math.min(total, 262144));
  class T extends PDFDataRangeTransport {
    requestDataRange(begin, end) {
      range(begin, end).then((d) => this.onDataRange(begin, d), () => this.onDataRange(begin, new Uint8Array(end - begin)));
    }
  }
  const doc = await getDocument({
    range: new T(total, first),
    length: total,
    rangeChunkSize: 131072,
    disableAutoFetch: true,
    disableStream: true,
    verbosity: 0,
  }).promise;
  const out = [];
  for (const p of pages) {
    if (p > doc.numPages) break;
    const tc = await (await doc.getPage(p)).getTextContent();
    let line = '';
    const lines = [];
    let y0 = null;
    for (const it of tc.items) {
      const y = Math.round(it.transform[5]);
      if (y0 !== null && Math.abs(y - y0) > 2) {
        lines.push(line);
        line = '';
      }
      line += it.str;
      y0 = y;
    }
    lines.push(line);
    out.push(lines.map(norm).filter(Boolean).join('\n'));
  }
  await doc.destroy();
  return { pages: out, numPages: doc.numPages };
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const todayIso = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // IST

/// "Dec 11, 2026" (SEBI lists) → ISO.
function listDate(s) {
  const m = norm(s).match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})/);
  return m && MON[m[1].toLowerCase()] ? iso(+m[3], MON[m[1].toLowerCase()], +m[2]) : '';
}

/// Every "December 16, 2026" / "16 December 2026" in a text, in order.
function allDates(text) {
  const out = [];
  const t = norm(text).replace(/(\d)(st|nd|rd|th)\b/g, '$1');
  const re = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})|(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/g;
  for (const m of t.matchAll(re)) {
    const mon = MON[(m[1] || m[5] || '').slice(0, 3).toLowerCase()];
    const day = Number(m[2] || m[4]);
    const year = Number(m[3] || m[6]);
    if (mon && day >= 1 && day <= 31 && year > 2000) out.push(iso(year, mon, day));
  }
  return out;
}

// Exchange holidays that fall on the same date every year. Festival holidays
// move each year and aren't published in a source we may fetch, so dates are
// shown as "on or about" — exactly how the RHP timetable words them.
const FIXED_HOLIDAYS = ['01-26', '05-01', '08-15', '10-02', '12-25'];

function addWorkingDays(isoDate, n) {
  if (!isoDate) return '';
  const d = new Date(`${isoDate}T12:00:00Z`);
  let added = 0;
  while (added < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6 || FIXED_HOLIDAYS.includes(d.toISOString().slice(5, 10))) continue;
    added++;
  }
  return d.toISOString().slice(0, 10);
}

const daysBetween = (a, b) => (new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400e3;

// ---------------------------------------------------------------------------
// SEBI filing lists
// ---------------------------------------------------------------------------

const KIND_RE = /\b(addendum(?:\s+cum\s+corrigendum)?|corrigendum|notice\s+to\s+investors|u?drhp|red\s+herring\s+prospectus|rhp|prospectus)\b/i;

/// "TMC TRANSFORMERS (INDIA) LIMITED" → "TMC Transformers (India) Limited".
function tidyName(n) {
  const s = norm(n).replace(/[\s\-–—_:,]+$/, '');
  if (s !== s.toUpperCase()) return s;
  return s
    .toLowerCase()
    .replace(/\b([a-z])([a-z]*)/g, (w, a, b) => (/^(and|of|the|for|in)$/.test(w) ? w : a.toUpperCase() + b))
    .replace(/\b(Tmc|Bls|Sfc|Hgs|Nlc|Gamp|Appl|Liqvd|Srit|Llp)\b/g, (w) => w.toUpperCase());
}

/// Display name without the legal suffix ("Sillverton Industries"). The full
/// legal name is the first line of the Facts tab.
const shortName = (n) => norm(n).replace(/[\s,]+(limited|ltd)\.?$/i, '') || n;

/// Same company across lists: "Monomark Engineering (India) Limited" ≈
/// "Monomark Engineering (India) Ltd.".
const keyOf = (n) =>
  norm(n)
    .toLowerCase()
    .replace(/\b(limited|ltd|private|pvt|the)\b\.?/g, ' ')
    .replace(/[^a-z0-9]/g, '');

function splitTitle(title) {
  const m = title.match(KIND_RE);
  const company = tidyName(m ? title.slice(0, m.index) : title);
  const w = (m?.[1] || '').toLowerCase();
  const rest = m ? title.slice(m.index).toLowerCase() : '';
  let kind = 'other';
  if (w.startsWith('addendum')) kind = 'addendum';
  else if (w === 'corrigendum') kind = 'corrigendum';
  else if (w.startsWith('notice')) kind = 'notice';
  else if (w.includes('drhp')) kind = 'drhp';
  else if (w === 'prospectus') kind = 'prospectus';
  else if (w) kind = 'rhp';
  // What an addendum / corrigendum is attached to.
  const to = /\bu?drhp\b/.test(rest) ? 'drhp' : /\brhp\b|red herring/.test(rest) ? 'rhp' : '';
  return { company, kind, to };
}

async function sebiList(smid) {
  const $ = load(await getText(LIST(smid)));
  const rows = [];
  $('table tr').each((_, tr) => {
    const td = $(tr).find('td');
    if (td.length < 2) return;
    const date = listDate($(td[0]).text());
    const a = $(td[1]).find('a').first();
    const href = a.attr('href') || '';
    const url = href.startsWith('http') ? href : href ? SEBI + href : '';
    const title = norm(a.text()) || norm((a.attr('title') || '').split('<')[0]);
    if (!date || !url || !title) return;
    // The abridged prospectus link sits inside the cell's markup.
    const cell = $.html(td[1]);
    const pdfs = [...cell.matchAll(/https:\/\/www\.sebi\.gov\.in\/sebi_data\/[^'"\s<>]+?\.pdf/g)].map((m) => m[0]);
    const abridged = pdfs.find((p) => /-p_p\.pdf$/i.test(p)) || '';
    rows.push({ date, title, url, abridged, ...splitTitle(title) });
  });
  if (!rows.length) throw new Error(`SEBI list ${smid}: no rows`);
  return rows;
}

/// The RHP's own PDF, from its SEBI page (iframe "file=" parameter).
async function rhpPdfOf(pageUrl) {
  if (/\.pdf($|\?)/i.test(pageUrl)) return pageUrl;
  const html = await getText(pageUrl);
  const m = html.match(/file=(https:\/\/www\.sebi\.gov\.in\/sebi_data\/[^'"&\s]+?\.pdf)/i);
  return m ? m[1] : '';
}

// ---------------------------------------------------------------------------
// Cover-page facts (abridged prospectus pages 1–2 = the RHP cover)
// ---------------------------------------------------------------------------

function after(text, header, stopRe) {
  const i = text.search(header);
  if (i < 0) return '';
  const rest = text.slice(i);
  const j = rest.slice(20).search(stopRe);
  return j < 0 ? rest.slice(0, 1500) : rest.slice(0, j + 20);
}

/// A company name without the column headings some covers print on its line
/// ("Contact Person Email and Telephone Bigshare Services Private Limited").
export function entityName(raw) {
  return norm(String(raw || '').replace(/\s*\((formerly|earlier)[^)]*\)?\s*$/i, '')
    .replace(/^registrar(\s+to\s+the\s+(offer|issue))?\s+/i, '')
    .replace(/^.*\b(?:telephone|e-?mail|website|logo)\s+/i, ''));
}

/// The first company name under a cover-page header. Names often wrap over
/// two lines ("Bigshare Services Private" / "Limited"), so lines are joined
/// until the legal suffix; the contact column is ignored.
function firstEntity(block) {
  const lines = block.split('\n').slice(1).filter((l) => !/^(name|contact|logo)\b/i.test(l));
  let acc = '';
  for (const line of lines) {
    if (/^(e-?mail|tel|telephone|website|investor grievance)/i.test(line) || /@/.test(line)) {
      if (acc) break;
      continue;
    }
    acc = norm(`${acc} ${line}`);
    const m = acc.match(/^(.{3,90}?\b(?:Limited|Ltd\.?|LLP))(?=\W|$)/i);
    if (m) {
      return tidyName(entityName(m[1]));
    }
    if (acc.length > 120) acc = '';
  }
  return '';
}

function entities(block) {
  const out = [];
  for (const line of block.split('\n').slice(1)) {
    if (/^(name|contact|e-?mail|tel|telephone|website)/i.test(line)) continue;
    const m = line.match(/^([A-Z][A-Za-z0-9&.,() '-]{3,80}?(?:Limited|Ltd\.?|LLP|Private Limited))\b/);
    if (m && !out.includes(norm(m[1]))) out.push(norm(m[1]));
  }
  return out.slice(0, 6);
}

export function parseCover(raw) {
  const text = raw.replace(/\r/g, '');
  const flat = norm(text);

  // Bid/offer period: the anchor date (when there is one), opening and
  // closing dates, in calendar order.
  const pIdx = flat.search(/BID\s*\/\s*(OFFER|ISSUE)\s+PERIOD|BID\s*\/\s*(OFFER|ISSUE)\s+OPENS/i);
  let open = '', close = '', anchor = '';
  if (pIdx >= 0) {
    const block = flat.slice(Math.max(0, pIdx - 40), pIdx + 700).split(/UPI mandate end time/i)[0];
    const ds = [...new Set(allDates(block))].sort();
    if (ds.length >= 3) [anchor, open, close] = ds.slice(-3);
    else if (ds.length === 2) [open, close] = ds;
  }

  const registrar = firstEntity(after(text, /REGISTRAR TO THE (OFFER|ISSUE)/i, /BID\s*\/\s*(OFFER|ISSUE)|STATUTORY|^\s*$/im));
  const brlm = entities(after(text, /BOOK RUNNING LEAD MANAGER/i, /REGISTRAR TO THE (OFFER|ISSUE)/i));

  // "Details of the offer to the public" table. The type cell says it in
  // words; anything we can't read for certain is left out, never guessed.
  const offer = (flat.match(/DETAILS OF THE (?:OFFER|ISSUE) TO (?:THE )?PUBLIC([\s\S]{0,1600})/i)?.[1] || '')
    .split(/The (?:Offer|Issue) is being made/i)[0];
  const none = '(?:not applicable|n\\.?\\s?a\\.?|nil)(?=\\W|$)';
  let offerType = '';
  let cells = '';
  const both = offer.match(/Fresh\s+Issue\s+and\s+(?:an?\s+)?Offer\s+for\s+Sale/i);
  if (both) {
    offerType = 'Fresh issue + offer for sale';
    cells = offer.slice(both.index + both[0].length);
  } else {
    const ofs = offer.match(new RegExp(`Offer\\s+for\\s+Sale\\s+${none}`, 'i'));
    const only = offer.match(/Fresh\s+Issue\s+(?:(?:Fresh\s+)?Issue\s+of\s+)?up\s*to\b/i);
    if (ofs) offerType = 'Offer for sale';
    else if (only && new RegExp(none, 'i').test(offer.slice(only.index))) {
      offerType = 'Fresh issue';
      cells = offer.slice(only.index);
    }
  }
  // The first amount after the type cell is the fresh issue's column. Words
  // can be split by the narrow column ("aggregatin g up to").
  const amt = cells.match(/aggregat\s*i\s*n\s*g\s+up\s*to\s+₹\s*(\[[^\]]*\]|[\d,]+(?:\.\d+)?)\s*(million|crore|lakh)/i);
  let freshIssue = '';
  if (amt && /\d/.test(amt[1])) {
    const v = Number(amt[1].replace(/,/g, ''));
    const unit = amt[2].toLowerCase();
    const cr = unit === 'million' ? v / 10 : unit === 'lakh' ? v / 100 : v;
    if (cr > 0) freshIssue = `₹${cr.toLocaleString('en-IN', { maximumFractionDigits: 2 })} crore`;
  }
  const fv = flat.match(/face value of ₹\s*(\d+(?:\.\d+)?)/i);
  const exchanges = /National Stock Exchange/i.test(flat) && /BSE Limited/i.test(flat)
    ? 'NSE, BSE'
    : /National Stock Exchange/i.test(flat) ? 'NSE' : /BSE Limited/i.test(flat) ? 'BSE' : '';

  // "Risk Factors" beginning on page 26 → section page refs in the RHP.
  const sections = {};
  for (const m of flat.matchAll(/[“"]([A-Z][^”"]{3,70})[”"]\s+(?:beginning\s+)?on\s+page\s+(\d{1,4})/g)) {
    const name = m[1].replace(/\s*[–-]\s*Eligibility.*$/, '').trim();
    if (/risk factors|basis for (offer|issue) price|objects of the|offer procedure|issue procedure|financial information|our business|offer structure/i.test(name) && !sections[name]) {
      sections[name] = Number(m[2]);
    }
  }

  // The company's own website, printed above the promoters' line. It carries
  // the brand people know ("fibe.in" for Social Worth Technologies).
  const top = text.split(/DETAILS OF THE (?:OFFER|ISSUE)/i)[0];
  const siteRe = /www\s*\.\s*((?:[a-z0-9-]+\.)+[a-z]{2,})/i;
  const tl = top.split('\n');
  const wi = tl.findIndex((l) => /www\s*\./i.test(l));
  // A long address can wrap onto the next line.
  const sm = wi < 0 ? null : tl[wi].match(siteRe) || `${tl[wi]}${tl[wi + 1] || ''}`.match(siteRe);
  const site = sm ? sm[1].toLowerCase() : '';

  return {
    site,
    anchor, open, close, registrar, leadManagers: brlm, freshIssue, offerType,
    faceValue: fv ? `₹${fv[1]}` : '', exchanges, sections,
  };
}

const coverOk = (c, filed) =>
  c.open && c.close && c.open <= c.close && daysBetween(c.open, c.close) <= 10 &&
  daysBetween(filed, c.open) >= -3 && daysBetween(filed, c.open) <= 60;

// ---------------------------------------------------------------------------
// SEBI RSS (press releases only — never enforcement items)
// ---------------------------------------------------------------------------

async function pressReleases() {
  const $ = load(await getText(RSS), { xmlMode: true });
  const out = [];
  $('item').each((_, it) => {
    const link = norm($(it).find('link').text());
    if (!link.includes('/media-and-notifications/press-releases/')) return;
    const title = norm($(it).find('title').text());
    const d = allDates($(it).find('pubDate').text().replace(',', ''))[0] || listDate($(it).find('pubDate').text());
    if (title && link.startsWith('https://')) out.push({ title, link, date: d || todayIso() });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

async function readJson(name, fallback) {
  try {
    return JSON.parse(await readFile(new URL(name, OUT), 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeFeed(name, items, source) {
  const now = new Date().toISOString();
  await writeFile(new URL(`${name}.json`, OUT), JSON.stringify({ updatedAt: now, source, count: items.length, items }, null, 2));
  log(`✅ v2/${name}: ${items.length}`);
}

export async function runV2() {
  await mkdir(OUT, { recursive: true });
  const cache = await readJson('_cache.json', {});
  const today = todayIso();

  let rhpRows, drhpRows, prosRows;
  try {
    [rhpRows, drhpRows, prosRows] = [await sebiList(11), await sebiList(10), await sebiList(12)];
    log(`SEBI lists read in ${Math.round((Date.now() - t0) / 1000)}s`);
  } catch (e) {
    console.log(`::warning title=v2 feeds not updated::SEBI lists unavailable (${e.message}); keeping previous files.`);
    return;
  }

  // ---- Calendar: one entry per company with an RHP in the last ~10 weeks.
  const byCo = new Map();
  for (const r of [...rhpRows].sort((a, b) => a.date.localeCompare(b.date))) {
    if (daysBetween(r.date, today) > 70) continue;
    const k = keyOf(r.company);
    const cur = byCo.get(k) || { company: r.company, key: k, rhp: null, extra: [] };
    if (r.kind === 'rhp') cur.rhp = r;
    else cur.extra.push(r); // addenda / corrigenda to the RHP
    byCo.set(k, cur);
  }

  let parsed = 0;
  // Newest first; an RHP filed over 4 weeks ago belongs to an IPO that has
  // listed already, so it isn't worth SEBI's slow downloads.
  const todo = [...byCo.values()]
    .filter((co) => co.rhp && daysBetween(co.rhp.date, today) <= 28)
    .sort((a, b) => b.rhp.date.localeCompare(a.rhp.date));
  for (const co of todo) {
    const src = co.rhp.abridged || co.rhp.url;
    const c = cache[src];
    if (c?.v === COVER_V && (c.ok || c.tries >= MAX_TRIES)) continue;
    if (parsed >= MAX_PDFS || timeLeft() < 90e3) break;
    parsed++;
    const t1 = Date.now();
    try {
      const pdf = co.rhp.abridged || (await rhpPdfOf(co.rhp.url));
      const { pages } = await pdfPages(pdf, co.rhp.abridged ? [1, 2, 3] : [1, 2]);
      const cover = parseCover(pages.join('\n'));
      const ok = coverOk(cover, co.rhp.date);
      const tries = c?.v === COVER_V ? c.tries + 1 : 1;
      // Never replace a good older reading with an unclear new one.
      cache[src] = ok || !c?.ok ? { ok, v: COVER_V, at: new Date().toISOString(), tries, cover } : { ...c, v: COVER_V, tries };
      const secs = Math.round((Date.now() - t1) / 1000);
      log(`${ok ? 'parsed' : 'unclear'} in ${secs}s${co.rhp.abridged ? '' : ' (full RHP)'}: ${co.company} → ${cover.open || '?'}…${cover.close || '?'} · ${cover.registrar || 'no registrar'}`);
    } catch (e) {
      if (!c?.ok) cache[src] = { ok: false, v: COVER_V, at: new Date().toISOString(), tries: c?.v === COVER_V ? c.tries + 1 : 1, error: e.message };
      log(`failed: ${co.company}: ${e.message}`);
    }
  }

  // Corrigenda / addenda can move the dates: re-read their first pages
  // (short documents) and take new dates when both are stated.
  for (const co of byCo.values()) {
    const base = co.rhp && cache[co.rhp.abridged || co.rhp.url];
    if (!base?.ok) continue;
    for (const x of co.extra) {
      if (x.date < co.rhp.date || cache[x.url]) continue;
      if (timeLeft() < 60e3) break;
      try {
        const pdf = await rhpPdfOf(x.url);
        const { pages } = await pdfPages(pdf, [1, 2]);
        const cov = parseCover(pages.join('\n'));
        cache[x.url] = { ok: coverOk(cov, co.rhp.date), at: new Date().toISOString(), cover: { open: cov.open, close: cov.close, anchor: cov.anchor } };
      } catch (e) {
        cache[x.url] = { ok: false, error: e.message };
      }
    }
  }

  const calendar = [];
  const rhpFeed = [];
  for (const co of byCo.values()) {
    if (!co.rhp) continue;
    const base = cache[co.rhp.abridged || co.rhp.url];
    if (!base?.ok) continue;
    let { open, close, anchor } = base.cover;
    for (const x of co.extra.sort((a, b) => a.date.localeCompare(b.date))) {
      const v = cache[x.url];
      if (v?.ok) ({ open, close } = v.cover), (anchor = v.cover.anchor || anchor);
    }
    const allotment = addWorkingDays(close, 1);
    const refund = addWorkingDays(close, 2);
    const listing = addWorkingDays(close, 3);
    let status = 'upcoming';
    if (listing < today) status = 'listed';
    else if (listing === today) status = 'listing';
    else if (allotment <= today) status = 'allotment';
    else if (close < today) status = 'closed';
    else if (open <= today) status = 'open';
    if (status === 'listed' && daysBetween(listing, today) > 10) continue;

    const cv = base.cover;
    calendar.push({
      name: shortName(co.company),
      site: cv.site || '',
      type: 'Mainboard',
      anchor, open, close, allotment, refund, listing,
      registrar: entityName(cv.registrar), // covers cached before a parser fix too
      status,
      filed: co.rhp.date,
      source: 'RHP filed with SEBI',
      url: co.rhp.url,
    });

    const docs = [
      { title: 'Red Herring Prospectus (RHP)', kind: 'rhp', source: 'SEBI', url: co.rhp.url, date: co.rhp.date },
      ...(co.rhp.abridged ? [{ title: 'Abridged prospectus', kind: 'abridged', source: 'SEBI', url: co.rhp.abridged, date: co.rhp.date }] : []),
      ...co.extra.map((x) => ({ title: x.kind === 'corrigendum' ? 'Corrigendum to the RHP' : 'Addendum to the RHP', kind: x.kind, source: 'SEBI', url: x.url, date: x.date })),
      ...prosRows.filter((p) => keyOf(p.company) === co.key && p.kind === 'prospectus').map((p) => ({ title: 'Prospectus', kind: 'prospectus', source: 'SEBI', url: p.url, date: p.date })),
      ...drhpRows.filter((d) => keyOf(d.company) === co.key && d.kind === 'drhp').map((d) => ({ title: 'Draft offer document (DRHP)', kind: 'drhp', source: 'SEBI', url: d.url, date: d.date })),
    ];
    const facts = [
      ['Company', co.company], ['Website', cv.site ? `www.${cv.site}` : ''],
      ['Bid / offer opens', open], ['Bid / offer closes', close], ['Anchor investor bidding', anchor],
      ['Offer type', cv.offerType], ['Fresh issue', cv.freshIssue ? `Up to ${cv.freshIssue}` : ''],
      ['Face value', cv.faceValue ? `${cv.faceValue} per share` : ''], ['Proposed listing', cv.exchanges],
      // Lead-manager names wrap unpredictably on the cover table, so they
      // aren't read reliably: left out (owner rule: automatic or removed).
      ['Registrar to the offer', entityName(cv.registrar)],
    ].filter(([, v]) => v).map(([label, value]) => ({ label, value, ref: 'RHP cover page' }));
    rhpFeed.push({ ipo: shortName(co.company), docs, facts, sections: cv.sections });
  }
  const rank = { open: 0, allotment: 1, listing: 2, upcoming: 3, closed: 4, listed: 5 };
  calendar.sort((a, b) => (rank[a.status] - rank[b.status]) || a.open.localeCompare(b.open));

  // ---- Pipeline: drafts under SEBI review + RHP filed but not open yet.
  const inCal = new Map(calendar.map((c) => [keyOf(c.name), c]));
  const pipe = new Map();
  for (const d of [...drhpRows].sort((a, b) => a.date.localeCompare(b.date))) {
    if (d.kind === 'notice' || d.kind === 'other') continue;
    const k = keyOf(d.company);
    pipe.set(k, { name: shortName(d.company), filed: d.date, board: 'Mainboard', status: 'review', url: d.url });
  }
  for (const co of byCo.values()) {
    if (!co.rhp) continue;
    const cal = inCal.get(co.key);
    // Already open or past (it's in the calendar), or an RHP so old that the
    // IPO has listed: not "coming later" any more.
    if ((cal && cal.status !== 'upcoming') || daysBetween(co.rhp.date, today) > 28) {
      pipe.delete(co.key);
      continue;
    }
    pipe.set(co.key, { name: shortName(co.company), filed: co.rhp.date, board: 'Mainboard', status: 'approved', url: co.rhp.url, open: cal?.open || '' });
  }
  const pipeline = [...pipe.values()].sort((a, b) => b.filed.localeCompare(a.filed));

  // ---- Updates: SEBI press releases + filings, newest first (30 days).
  const updates = [];
  // SEBI's RSS only carries its newest 25 items (mostly orders), so a press
  // release can drop out within hours: the ones we have seen stay for 30 days.
  const press = new Map();
  for (const u of (await readJson('updates.json', { items: [] })).items || []) {
    if (u.kind === 'press' && daysBetween(u.at, today) <= 30) press.set(u.url, u);
  }
  try {
    for (const p of await pressReleases()) {
      press.set(p.link, { title: p.title, kind: 'press', source: 'SEBI press release', at: p.date, url: p.link, ipo: '' });
    }
  } catch (e) {
    log(`press releases: ${e.message}`);
  }
  updates.push(...press.values());
  const say = {
    rhp: (n) => `${n} filed its Red Herring Prospectus`,
    drhp: (n) => `${n} filed a draft offer document with SEBI`,
    prospectus: (n) => `${n} filed its final prospectus`,
    addendum: (n) => `${n}: addendum to its offer document`,
    corrigendum: (n) => `${n}: corrigendum to its offer document`,
  };
  for (const r of [...rhpRows, ...drhpRows, ...prosRows]) {
    if (!say[r.kind] || daysBetween(r.date, today) > 30) continue;
    updates.push({ title: say[r.kind](shortName(r.company)), kind: r.kind, source: 'SEBI filings', at: r.date, url: r.url, ipo: shortName(r.company) });
  }
  updates.sort((a, b) => b.at.localeCompare(a.at));

  // Forget cache entries for documents no longer listed.
  const live = new Set([...rhpRows, ...drhpRows, ...prosRows].flatMap((r) => [r.url, r.abridged]));
  for (const k of Object.keys(cache)) if (!live.has(k)) delete cache[k];

  await writeFile(new URL('_cache.json', OUT), JSON.stringify(cache, null, 1));
  const src = 'SEBI public filings';
  if (calendar.length) await writeFeed('calendar', calendar, src);
  else log('calendar: nothing parsed yet — keeping the previous file');
  await writeFeed('rhp', rhpFeed, src);
  await writeFeed('pipeline', pipeline, src);
  await writeFeed('updates', updates.slice(0, 60), 'SEBI press releases and public filings');
  log(`done in ${Math.round((Date.now() - t0) / 1000)}s, ${parsed} new PDFs read`);
}

// `node v2.js` runs it on its own (the workflow calls it after the main scrape).
if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('v2.js')) {
  runV2().catch((e) => {
    console.log(`::warning title=v2 feeds failed::${e.message}`);
  });
}
