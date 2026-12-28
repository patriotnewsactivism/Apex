# Lead sourcer

Free, bulk US business leads for Apex, by region and industry. Contacts no one.

```bash
pip install -r requirements.txt
python -m lead_sourcer pull --region metro:Memphis --industry hvac,plumbing
```

The full guide, with costs, accuracy, limits and the rules on calling and mailing, is in [docs/LEAD_SOURCER.md](../../docs/LEAD_SOURCER.md).

## Browser app

Install `requirements.txt`, then run `python -m flask --app app run` from this directory and open `http://127.0.0.1:5000`.

The Vercel project uses `tools/lead-sourcer` as its Root Directory and Flask as its framework. Keep Vercel Deployment Protection enabled on previews and production. The site exports up to 500 leads per search, with at most six industries. If a state or ZIP search spans too much of the map, use a smaller area or the CLI. Set `LEAD_SOURCER_RELEASE` to pin an Overture release. The app uses the most recent release by default.

The browser app uses a temporary workspace per search. It does not keep a history or share the CLI's local ledger. Upload a business or opt-out CSV to exclude matches from that search. The app does not use Apex credentials, import records, or contact businesses.

Run the tests with `python -m unittest discover -s tests`.
