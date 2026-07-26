# Google Places enrichment worker

This Worker enriches UCC leads with business phone numbers. It queries Google Places API (New) first, then falls back to public business directories when Google does not return a phone.

## Google Cloud setup

1. Use a dedicated Google Cloud project with billing enabled.
2. Enable **Places API (New)**.
3. Create a dedicated API key and restrict its API access to **Places API (New)** only.
4. Set a quota and billing alert appropriate for the number of leads you plan to enrich.

The API key is server-side and must only be stored as a Cloudflare Worker secret. Never put it in Pages code, a browser bundle, `wrangler.toml`, `.env`, or `.dev.vars` committed to Git.

## Configure and deploy

From the repository root:

```bash
npx wrangler secret put WORKER_SECRET --config workers/wrangler.toml
npx wrangler secret put GOOGLE_PLACES_API_KEY --config workers/wrangler.toml
npx wrangler deploy --config workers/wrangler.toml
```

`WORKER_SECRET` should be a long random value shared only with the server that runs `scripts/enrich-cf-worker.sh`.

For local development, copy `workers/.dev.vars.example` to `workers/.dev.vars` and fill in local values. The real file is ignored by Git.

## Call the Worker

```bash
export WORKER_SECRET='replace-with-the-configured-secret'
./scripts/enrich-cf-worker.sh 50
```

The script exits before sending data if `WORKER_SECRET` is missing. The Worker also returns `503` if its secret is not configured and `401` when a request supplies the wrong secret.

## Scheduling

The Worker has no internal cron. The previous scheduled handler only wrote a log message and did not fetch or enrich leads. Schedule `scripts/enrich-cf-worker.sh` from the VPS after the database has been populated.
