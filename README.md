# Pulse

An ad-performance dashboard for real-estate marketing teams. One HTML file, no build step, no backend.

**This is a demo.** Every listing, price, impression, click, lead, marketer name and area in it is generated sample data held inside the page. Nothing is fetched, nothing is uploaded, and no real company, person or property appears anywhere.

## What it does

It answers the questions a listing team asks every week: who is posting enough, which listings are actually getting leads, which segments are underperforming their peers, and what to change first.

- **Team** — weekly activity per marketer (new listings, renewals, leads), an alerts panel, per-marketer score cards, area × status breakdown.
- **Home** (marketer role) — your listings, weekly posting target, your best ad, and the three things to fix today.
- **Decisions** — ranked suggestions generated from each listing's performance against its own segment peers, plus a per-marketer task list.
- **Keywords** — what buyers search for in each area, and the words worth putting in a title.
- **Assistant** — a rule-based Q&A panel over the same numbers: "what should I do now", "which area brings the most leads", "how do we compare to the market". No API, no model call; it computes from the dataset.
- **Details** — filterable listing table (area, type, status, id search, sort), a diagnosis per listing, Excel export, a summary view and a week-over-week trend chart per marketer.
- **Settings** — account, weekly target (saved in the browser), and a short note about the demo.

The header has a role switch so you can see the app as the manager or as any one of the eight marketers.

## Stack

- Vanilla JavaScript, CSS and inline SVG charts in a single `index.html` (~340 listings × 10 weekly snapshots, generated once and embedded).
- Tajawal from Google Fonts; SheetJS from a CDN for the `.xlsx` export.
- Arabic RTL interface, mobile-first layout.
- Installable as a PWA via `manifest.json` and the two icons.

## Run it

Open `index.html` directly, or serve the folder:

```bash
python3 -m http.server 8000
```

It also runs as-is on GitHub Pages: no build, no configuration, no keys.

## Sample data

340 listings, 8 marketers, 12 areas, 7 property types, 10 weekly pulls from 22 Oct to 24 Dec 2026. Impressions, clicks and leads are modelled per listing as a rolling 30-day window, so week-over-week numbers move up and down the way real ones do.
