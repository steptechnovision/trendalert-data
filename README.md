# IPO Allotment & Alerts: data backend (free, GitHub Actions)

Builds the app's IPO data from **SEBI's public filings** and publishes it as
JSON on GitHub Pages. The app only reads these files; phones never read SEBI's
site for this data. Nothing is typed by hand.

**Cost: $0.** GitHub Actions and Pages are free for public repos. Keep NO
secrets here.

## Feeds (app 2.0 and later)

`docs/data/v2/*.json`, each shaped like:

```json
{ "updatedAt": "2026-12-17T17:01:34Z", "source": "SEBI public filings", "count": 20, "items": [] }
```

| Feed | What it holds |
|------|---------------|
| `calendar` | Mainboard IPOs with an RHP filed at SEBI: dates, registrar, status |
| `pipeline` | Companies with a draft offer document, or an RHP not open yet |
| `rhp` | Per IPO: official document links + facts from the cover page |
| `updates` | SEBI press releases (title + link) and new filings |
| `_cache` | Documents already read (SEBI is slow, so each is read once) |

Rules (top of `v2.js`): never fetch NSE / BSE pages, never copy other apps'
websites, facts and links only, no prices of any kind, no GMP.

## Retired feeds: keep the empty files

The feeds of app 1.x were removed on 18 Dec 2026, after 2.0 went live: `gmp`,
`calendar`, `subscription`, `indices`, `listing`, `stocks_today`, `penny`,
`intraday`, `gainers`, `losers`, `week52_high`, `week52_low`, `bulk_deals`,
`news`, `ipo_reviews`, `upcoming_mainboard`, `upcoming_sme`. Their scraper
(`scrape.js`) is deleted; it is still in the git history.

Their files in `docs/data/` are now empty lists, and **must not be deleted**.
App 1.x scrapes websites on the user's own phone when a feed is missing (404),
and that would show grey market premium in our app again. With an empty list it
shows an empty screen and scrapes nothing. `check-health.js` fails the run if
one of these files is missing or has data in it.

## Knowing when a feed breaks

`check-health.js` runs last, after the data is live. The run turns red, and
GitHub emails the repo owner, when the 2.0 feeds were not refreshed for 48
hours. One slow run is normal and stays quiet.

## Schedule

`.github/workflows/scrape.yml`: every 20 minutes from about 7:30 AM to 12 AM
IST. GitHub often delays or skips scheduled runs, so cron-job.org also starts
the job. It calls the workflow by file name: **don't rename `scrape.yml`**.

## Run locally

```bash
npm install
npm test              # cover-page parser on real layouts
npm run v2            # writes docs/data/v2/*.json
npm run check-health
```

The app's base URL is `https://steptechnovision.github.io/trendalert-data/data`
(default in the app's `lib/network/data_feed.dart`; Firebase Remote Config key
`stock_data_base_url` can override it).
