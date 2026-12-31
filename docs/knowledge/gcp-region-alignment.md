# Cloud Run Region ↔ Database Region Alignment

## Why this matters

`scripts/gcp-env.sh` sets `REGION` (Cloud Run service region, Artifact
Registry location) independently of wherever the database `DATABASE_URL`/
`DIRECT_URL` actually points at. If the two are in different geographic
regions, every query pays a cross-region network round trip — the same
mechanism `docs/knowledge/vercel-region-alignment.md` documents for the
Vercel deploy path, just on the GCP side.

The GCP deploy runs against Neon or Prisma Postgres (`DATABASE_PROVIDER`, see
[prisma-postgres.md](prisma-postgres.md)); the retired direct Cloud SQL socket
path no longer applies. The region that matters to align against is **that
database's region**, not a GCP-side database resource.

The default `REGION`, `asia-northeast1` (Tokyo), matches Prisma Postgres in
`ap-northeast-1`. **Neon has no Tokyo region** (checked 2026-12-21): with Neon in
Singapore, set `REGION=asia-southeast1`.

## What to check before deploying

1. `REGION` in `.env.production.local` (read by `scripts/gcp-env.sh`,
   defaults to `asia-northeast1` if unset) — this is where the Cloud Run
   service and its Artifact Registry repository are created.
2. `code_generator/json_schema.yaml`'s `x-cloud.region` — feeds the same
   value into `generate.py`'s GCP artifact generation (see
   `docs/knowledge/gcp-automation-design.md` Step A). Keep this in sync with
   (1); nothing currently cross-checks the two against each other.
3. The database's region. Neon: visible in the console, or in the host segment
   of `DATABASE_URL`, e.g. `...-ap-southeast-1.aws.neon.tech`. Prisma Postgres:
   visible in the Prisma Console only; the host name does not show it.

**(1) and (2) should match (3).** No automated check enforces this today —
this is a manual pre-deploy check, unlike the Vercel path, where
`code_generator/generate.py`'s `_VERCEL_JSON_DEFAULTS` self-heals a missing
`vercel.json` `regions` key. Extending that kind of self-heal/verification
to the GCP path is a natural follow-up, not yet implemented.

## What this does not cover

Memorystore is created in `REGION`. For Upstash, `UPSTASH_PRIMARY_REGION` is a separate setting with its own default
(`ap-northeast-1`) in `scripts/gcp-env.sh` — align it the same way against
wherever the Upstash instance actually lives, independently of the
Cloud Run/database pair above.
