# Lead sourcer

Finds businesses by place and trade, cleans them, and writes files Apex can import. It costs nothing to run: no API key, no credits, no AI calls. It contacts no one.

Code: [`tools/lead-sourcer`](../tools/lead-sourcer). Figures below were measured on December 27, 2026, with Overture release `2026-12-16.0`.

- [Quick start](#quick-start)
- [What it produced](#what-it-produced)
- [How it works](#how-it-works)
- [Add a region or an industry](#add-a-region-or-an-industry)
- [Hand the leads to Apex](#hand-the-leads-to-apex)
- [How accurate it is](#how-accurate-it-is)
- [Cost against paid sources](#cost-against-paid-sources)
- [Limits](#limits)
- [Before anyone is contacted](#before-anyone-is-contacted)
- [Data licence](#data-licence)
- [What was tested](#what-was-tested)

## Quick start

Needs Python 3.13 and about 2 GB of disk for the whole country, far less for one state.

```bash
cd tools/lead-sourcer
python -m venv .venv
. .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r requirements.txt

python -m lead_sourcer pull --region metro:Memphis --industry hvac,plumbing,roofing
```

Each region gets its own folder in `leads/`, holding:

| File | What it is |
| --- | --- |
| `apex-import-001.csv`, `-002`, ... | Up to 5,000 leads each, the most Apex takes in one import. Opens in Excel. |
| `leads.jsonl` | The same leads with coordinates and every field. |
| `summary.json` | Counts, what was left out and why, time taken, data release. |

This repository is public. **Never commit lead files.** `leads/` is git-ignored.

### Regions

| Type this | To get |
| --- | --- |
| `state:TN` | A state |
| `metro:Memphis` | A metro area, every county in it |
| `"county:Shelby, TN"` | A county |
| `"city:Memphis, TN"` | Addresses in a town |
| `"near:Memphis, TN, 25mi"` | A circle around a town |
| `zip:38103,38104` | ZIP codes |
| `us` | The whole country |

Repeat `--region` for several at once. `python -m lead_sourcer regions memphis` looks up names.

### Industries

`python -m lead_sourcer industries` lists all 30: hvac, plumbing, roofing, electrical, solar, pest-control, landscaping, garage-door, locksmith, cleaning, restoration, remodeling, contractors, pool-service, moving, legal, personal-injury, criminal-defense, family-law, dental, medspa, chiropractic, veterinary, real-estate, property-management, insurance, accounting, auto-repair, towing, fitness. Use commas for several, or `all`.

### Useful options

| Option | What it does |
| --- | --- |
| `--limit 500` | The best 500 per region |
| `--need-email`, `--need-website` | Only leads that have one |
| `--grade A` | Only the strongest leads (the default keeps A and B) |
| `--exclude customers.csv` | Leaves out anyone in that file |
| `--again` | Includes leads that an earlier run already gave you |
| `--keep-chains` | Keeps franchises and national brands |

## What it produced

Seven runs, each reading its region for the first time:

| Region | Industries | Leads | Grade A | With website | With email | Seconds |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Memphis metro | HVAC, plumbing, roofing, electrical | 467 | 293 | 358 | 116 | 3.4 |
| Texas | HVAC | 4,412 | 2,993 | 3,567 | 1,146 | 19.7 |
| Phoenix metro | Dental, med spa | 2,649 | 2,092 | 2,274 | 1,380 | 4.2 |
| Ohio | Legal | 3,345 | 2,374 | 2,817 | 918 | 8.1 |
| King County, WA | Real estate, property management | 2,436 | 1,464 | 1,797 | 522 | 4.2 |
| Tampa metro | Roofing, pest control, landscaping | 1,293 | 883 | 1,011 | 344 | 3.9 |
| Boise, ID, 40 miles | Auto repair | 413 | 247 | 297 | 180 | 4.4 |
| **Total** | | **15,015** | **10,346** | **12,121** | **4,606** | **47.9** |

Every one has a phone number. Cost: $0.

There is much more behind it. The same filters over the whole country gave about 42,000 HVAC leads, and about 572,000 leads across eight industries (HVAC, roofing, plumbing, solar, legal, med spa, dental, real estate). That took about two minutes of processing after a one-time download of just under three minutes. It needs about 4.4 GB of memory, so on a small machine run one state at a time.

## How it works

1. **Read.** [Overture Maps](https://docs.overturemaps.org/guides/places/) publishes a free directory of businesses, merged from Meta, Microsoft, Foursquare and others, with a new release about once a month. The files are split into sections, and each section says which part of the map it covers. Only the sections that touch your region are downloaded, and only the parts of them that matter. They are kept on disk, so a second industry in the same region downloads nothing.
2. **Place.** Each listing is checked against the real county outlines, not just a box on the map. Metro areas are the federal list of counties per metro.
3. **Drop.** Closed businesses, public bodies and schools, wrong kinds of business (a plumbing supply house is not a plumber), and listings with no usable phone or email.
4. **Drop chains.** A website that 20 or more phone numbers across the country call their own belongs to a franchise, a national brand or a call center posing as a local shop. The list holds 19,479 such sites. Site builders and makers' dealer pages, where many separate firms share one address, are treated as separate businesses.
5. **Clean.** Phones become `+1XXXXXXXXXX` and are checked against the numbering plan. Emails are dropped when they are placeholders, belong to a directory, or are at a different company than the website.
6. **Merge.** Listings that share a phone, website, email, or name and ZIP become one lead, and gaps in the best one are filled from the others.
7. **Grade.**
   - **A:** seen open, confidence 0.85 or more, with a phone and its own website.
   - **B:** has a phone, but one of the others is missing or weaker.
   - **C:** thin evidence. Left out unless you ask with `--grade ABC`.
8. **Remember.** Every lead handed over goes into a small file on your machine (`~/.lead-sourcer/ledger.sqlite`), so the next run gives you only new ones.

**Stopped halfway?** Run the same command again. Finished downloads are kept, and leads only count as handed over once their files are complete.

Every lead carries its source, the data release, the date the listing was last updated, and a confidence score.

### Do not contact

```bash
python -m lead_sourcer block "(901) 555-0142" owner@example.com example.com
python -m lead_sourcer block opt-outs.csv --reason "asked us to stop"
```

Blocked businesses never appear in a run, even when a different listing of the same business comes up. Blocking a website also blocks email addresses there. The list is checked again when leads are sent to Apex.

### Other commands

`runs` lists past runs. `forget <run>` lets a run's leads come up again. `download --region state:TX` fetches a region ahead of time. `clean-cache` deletes older releases. `--home <folder>`, before the command, keeps the cache and the record somewhere else.

## Add a region or an industry

**Regions** need no setup. Any US state, metro, county, town or ZIP works.

**Industries** are entries in [`industries.json`](../tools/lead-sourcer/lead_sourcer/data/industries.json). Find the category names first:

```bash
python -m lead_sourcer categories tint --region metro:Dallas
```

Then add an entry:

```json
"window-tinting": {"apex": "Auto Repair", "categories": ["car_window_tinting"], "not_name": ["supply"]}
```

`apex` is the industry name Apex will show. Use one from `CANONICAL_INDUSTRIES` in `packages/core/src/industry-taxonomy.ts` where it fits. `not_name` drops listings whose name has one of those words. Run one metro and read 20 of the results before you run a state.

## Hand the leads to Apex

**First, merge and deploy the change that came with this tool.** Before it, Apex's import matched leads only by id, email or website. Importing a list with phone-only leads twice created every one of them twice, and a row with no email erased the email already on file. Both are fixed in `packages/core/src/lead-import.ts`.

Then either upload the `apex-import` files on the dashboard's lead import screen, or use the command line:

```bash
export APEX_URL=https://your-apex-address
export APEX_ADMIN_TOKEN=...        # from your password manager, never in a file here

python -m lead_sourcer apex-sync                      # 1. learn what Apex already has, and its opt-outs
python -m lead_sourcer pull --region state:TX --industry hvac
python -m lead_sourcer apex-import leads/<folder>            # 2. preview, writes nothing
python -m lead_sourcer apex-import leads/<folder> --commit   # 3. import
```

On Windows PowerShell, use `$env:APEX_URL = "..."` in place of `export`.

What to expect:

- **Do the sync first.** Apex already holds a large lead list, and without the sync you will import businesses it has.
- **Imported leads arrive as ready for a campaign.** Apex still checks each website itself before a campaign uses the lead. Import only what you plan to use.
- **Apex reads its whole lead list on every import.** With a large list, one file can take a while. If it is cut off, run the same command again: files already imported are skipped.
- **Opt-outs:** Apex shares only its newest 500 with the sync. It checks its full list itself before it sends.

## How accurate it is

I compared 42 random leads from the seven runs with the businesses' own websites. Nine sites would not open. Of the 33 that did:

| Check | Result |
| --- | --- |
| The website belongs to the right business | 30 of 33 (91%) |
| The listed phone number is on the site | 23 of 33 (70%) |
| Right business, different phone number on the site | 5 of 33 |
| Right business, no phone number found on the page | 2 of 33 |
| Website of some other business | 3 of 33 |

About 3 of the 42 were not quite the trade asked for, such as a company that buys dental scrap metal listed as a dentist. This is a small sample, so read it as "roughly", not as a promise.

**Coverage:** of the 20 plumbers Google Maps shows first for Memphis, 19 were in this directory, 15 of them with the same phone number.

**Emails are the weak spot.** About 3 in 10 leads have one, and none has been checked for delivery. Verify them before any mailing.

## Cost against paid sources

| Source | Cost of 1,000 businesses | Notes |
| --- | --- | --- |
| **This tool** | **$0** | Whole states in seconds |
| Overture through Firecrawl | About 20 credits | The same data. One lookup gave 243 for 5 credits |
| Google Maps search through Firecrawl | About 500 credits | 10 credits for each 20 businesses. Fresher, with ratings and reviews |

Use Maps search only for a short list where reviews or a recent check matter. Building and testing this tool used 12 Firecrawl credits, all for these comparisons.

## Limits

- **The 50 states and Washington, DC.** Puerto Rico's listings mostly lack a town or state, so they drop out.
- **Listings lag real life.** Some businesses will have moved, closed or changed numbers.
- **No owner names.** These are business listings, not people.
- **It cannot tell a mobile from a landline.** Solo lawyers, agents and contractors often list their own cell phone. This matters for the next section.
- **The chain filter is a cut-off, not a judgment.** A large independent with 20 phone numbers is dropped. A small franchise can slip through.
- **Overture keeps only its two newest releases online.** A saved region keeps working offline.

## Before anyone is contacted

This is a plain summary of the main US rules, checked on December 27, 2026. It is not legal advice, and state law varies. Have a lawyer look at the calling plan before the first automated call.

**Being on this list is not consent.** A public business number does not mean its owner agreed to automated calls or texts.

### AI and recorded calls

- The FCC ruled in 2024 that AI-generated voices count as "artificial" voices, so those calls need the called party's **prior express consent** ([FCC 24-17](https://docs.fcc.gov/public/attachments/FCC-24-17A1.pdf)).
- That applies to **any mobile number**, whether it is used for business or not ([47 U.S.C. § 227(b)(1)(A)](https://www.law.cornell.edu/uscode/text/47/227)). Nothing in these files says which numbers are mobile.
- For sales calls, the FCC's rule asks for **written** consent ([47 CFR § 64.1200(a)(2)](https://www.law.cornell.edu/cfr/text/47/64.1200)). In February 2026 the Fifth Circuit (Louisiana, Mississippi, Texas) held that spoken consent is enough there ([summary of *Bradford v. Sovereign Pest*](https://www.hklaw.com/en/insights/publications/2026/03/tcpa-reset-fifth-circuit-rejects-prior-express-written-consent-rule)). Consent is still required, other courts may differ, and you have to be able to prove it.
- Artificial-voice and autodialed calls to emergency lines are barred too, and that includes the emergency lines of doctors' offices and health care facilities. Take care with medical and dental lists.
- Every such call must say who is calling at the start, and a sales call must offer an automatic way to opt out.
- The federal artificial-voice ban does not name ordinary business landlines, but you would first have to confirm a number is one, and state law may still apply.
- Penalty: **$500 per call, up to $1,500 if willful**, and the person called can sue ([§ 227(b)(3)](https://www.law.cornell.edu/uscode/text/47/227)).

### Texts

Autodialed texts to mobiles need the same consent as calls ([FCC DA 16-1299](https://docs.fcc.gov/public/attachments/DA-16-1299A1_Rcd.pdf)). Do not text these leads without it.

### A person dialing by hand

- The national Do Not Call list covers residential lines, not business lines ([FCC 05-28](https://docs.fcc.gov/public/attachments/FCC-05-28A1.pdf)). But the FCC presumes that a mobile on the list is residential ([FCC 03-153](https://docs.fcc.gov/public/attachments/FCC-03-153A1.pdf)), so check mobiles and home-based businesses against it.
- Most calls to businesses are exempt from the FTC's telemarketing rule, except sales of office or cleaning supplies ([FTC guide](https://www.ftc.gov/business-guidance/resources/complying-telemarketing-sales-rule)). Since 2024, misleading claims to businesses are covered ([FTC](https://www.ftc.gov/news-events/news/press-releases/2024/03/ftc-implements-new-protections-businesses-against-telemarketing-fraud-affirms-protections-against-ai)).
- When someone asks you to stop, stop, and add them with `block`.

### State rules

Many states have their own. Two that matter for these lists:

- **Texas** makes sellers who phone or text to or from Texas register first, with a $200 fee and $10,000 security. The exemption for sales to businesses is narrow, and penalties run up to $5,000 per violation ([Bus. & Com. Code ch. 302](https://tcss.legis.texas.gov/resources/BC/htm/BC.302.htm)).
- **Florida** requires prior written consent for unsolicited sales calls made with automated dialing or a recorded message. It is written around consumer goods and services, so ask a lawyer how it applies to yours ([§ 501.059](https://www.flsenate.gov/Laws/Statutes/2026/501.059)).

### Email

Cold email to businesses is legal, but CAN-SPAM applies in full: "The law makes no exception for business-to-business email." Use a true sender and subject, say it is an ad, give a postal address and a working opt-out, and honor opt-outs within 10 business days. Penalties run up to $53,088 **per email** ([FTC guide](https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business)).

### What Apex does about it

Apex's shared outbound check (`packages/core/src/outbound-compliance-guard.ts`) refuses a call, text or email to a contact with no consent on record, and anyone on its opt-out list. Imported leads have no consent record, so **expect Apex to refuse them until consent is recorded.** That is the right behavior. Do not record consent that nobody gave. I read that check but did not test every path that sends.

What these leads are good for right away: a person calling by hand, postal mail, careful one-to-one email outside Apex, and working out where the market is.

## Data licence

The data is free for commercial use. Overture's places come under CDLA Permissive 2.0 (Meta, Microsoft and others), Apache 2.0 (Foursquare) and CC0 (AllThePlaces). See [Overture's attribution page](https://docs.overturemaps.org/attribution/). If you publish or resell the lists, include the notices in [`NOTICE`](../tools/lead-sourcer/NOTICE). Every `summary.json` carries the credit line.

## What was tested

- 54 automated tests, run on every pull request: phone, email and website cleaning, chains, merging, regions, stopping partway, do-not-contact, and the Apex hand-off.
- The seven runs above, from an empty cache.
- 4,405 Texas leads through Apex's real import code on a throwaway database: the preview wrote nothing, the import created 4,404 and refused the one on the opt-out list, and importing again created none.
- Tested on Linux. CI also runs the tests on Windows.

**Not tested:** your live Apex server, email delivery, and whether any number is a mobile.
