// `npm test`: the cover parser on real cover layouts (SEBI filings, Dec 2026).
// Facts shown in the app come from here, so a layout we can't read for certain
// must give an empty value, never a guess.
import assert from 'node:assert/strict';
import { entityName, parseCover } from './v2.js';

const period = `REGISTRAR TO THE OFFER
NAME OF THE REGISTRAR AND LOGO CONTACT PERSON EMAIL AND TELEPHONE
MUFG Intime India Private
Limited
E-mail: x@y.com
BID/OFFER PERIOD
ANCHOR INVESTOR BIDDING DATE Tuesday, December 15, 2026 BID/OFFER OPENS ON Wednesday,
December 16, 2026 BID/OFFER CLOSES ON Friday, December 18, 2026
UPI mandate end time and date shall be at 5:00 pm on the Bid/Offer Closing Date.`;

const cases = [
  ['narrow columns, words split (Social Worth)', `www.fibe.in
OUR COMPANY DOES NOT HAVE AN IDENTIFIABLE PROMOTER.
DETAILS OF THE OFFER TO THE PUBLIC
TYPE FRESH
ISSUE
SIZE
OFFER FOR
SALE SIZE
TOTAL
OFFER SIZE
ELIGIBILITY AND RESERVATION
Fresh
Issue and
Offer for
Sale
Up to [●]
equity
shares of
face value
of ₹5 each
(“Equity
Shares”)
aggregatin
g up to
₹7,500
million
Up to
37,340,400
Equity Shares
aggregating up
to ₹[●] million
The Offer is being made pursuant to Regulation 6(1)`,
    { site: 'fibe.in', offerType: 'Fresh issue + offer for sale', freshIssue: '₹750 crore' }],
  ['mixed order header (Atomberg)', `www.atomberg.com
DETAILS OF THE OFFER TO THE PUBLIC
TYPE FRESH ISSUE SIZE
SIZE OF THE OFFER
FOR SALE
TOTAL OFFER SIZE
Fresh Issue and Offer
for Sale
Up to [●] Equity Shares
of face value of ₹10
each aggregating up to
₹4,250.00 million.
Up to 71,225,656 Equity
Shares aggregating up to ₹[●]
million
The Offer is being made pursuant to`,
    { site: 'atomberg.com', offerType: 'Fresh issue + offer for sale', freshIssue: '₹425 crore' }],
  ['amount not announced yet (APPL)', `www.applcontainers.com
DETAILS OF THE OFFER TO THE PUBLIC
Fresh Issue
and Offer for
Sale
Fresh issue of up to
12,30,000 Equity
Shares aggregating
up to ₹ [●] lakhs.
Offer for Sale of up to
25,15,000 Equity
Shares aggregating
up to ₹ 9,999 lakhs.
The Offer is being made in accordance`,
    { site: 'applcontainers.com', offerType: 'Fresh issue + offer for sale', freshIssue: '' }],
  ['offer for sale only', `www.example.co.in
DETAILS OF THE OFFER TO THE PUBLIC
TYPE FRESH ISSUE SIZE OFFER FOR SALE SIZE
Offer for Sale Not applicable Up to 10,00,000 Equity Shares aggregating up to ₹500 million
The Offer is being made`,
    { site: 'example.co.in', offerType: 'Offer for sale', freshIssue: '' }],
  ['fresh issue only', `www.example.com
DETAILS OF THE ISSUE TO THE PUBLIC
TYPE FRESH ISSUE SIZE OFFER FOR SALE SIZE
Fresh Issue Up to 10,00,000 Equity Shares aggregating up to ₹500 crore Not applicable
The Issue is being made`,
    { offerType: 'Fresh issue', freshIssue: '₹500 crore' }],
  ['unreadable type → nothing is claimed', `DETAILS OF THE OFFER TO THE PUBLIC
Some new layout we have never seen aggregating up to ₹500 crore
The Offer is being made`,
    { site: '', offerType: '', freshIssue: '' }],
  ['address wrapped over two lines', `www.averylongcompany
name.com
PROMOTERS OF OUR COMPANY
DETAILS OF THE OFFER TO THE PUBLIC`, { site: 'averylongcompanyname.com' }],
];

for (const [name, cover, want] of cases) {
  const got = parseCover(`${cover}\n${period}`);
  for (const [k, v] of Object.entries(want)) assert.equal(got[k], v, `${name}: ${k}`);
  assert.equal(got.open, '2026-12-16', `${name}: open`);
  assert.equal(got.close, '2026-12-18', `${name}: close`);
  assert.equal(got.registrar, 'MUFG Intime India Private Limited', `${name}: registrar`);
  console.log('ok', name);
}
// Column headings printed on the registrar's own line (Matangi Rubber).
const odd = parseCover(`${cases[0][1]}\n${period.replace('MUFG Intime India Private\nLimited', 'REGISTRAR CONTACT PERSON EMAIL AND TELEPHONE\nBIGSHARE SERVICES PRIVATE LIMITED')}`);
assert.equal(odd.registrar, 'Bigshare Services Private Limited');
// The same name from a cover cached before that fix.
assert.equal(entityName('Contact Person Email and Telephone Bigshare Services Private Limited'), 'Bigshare Services Private Limited');
assert.equal(entityName('KFin Technologies Limited'), 'KFin Technologies Limited');
assert.equal(entityName(''), '');
console.log(`${cases.length + 1} cover layouts OK`);
