# Prismatic Arena

A Teamfight Tactics stats site: it crawls the ranked ladder through the Riot
Games API, persists match boards to Postgres, and derives a comp tier list,
player profiles, leaderboards and a team planner from that data.

Built as a personal project to work through the whole shape of a data platform —
rate-limited ingest, a background job pipeline, derived aggregates, and a
server-rendered read plane — rather than just the UI on top of someone else's API.

> **Note on data:** this repo is the application, not the dataset. It ships no
> match data. A fresh install starts with an empty database and fills as the
> crawler runs against your own Riot API key.

---

## What it does

| Area | Detail |
|---|---|
| **Comp tier list** (`/comps`) | Boards are clustered into archetypes, rolled up into placement stats, then merged across near-identical variants. Filterable by patch, region and rank bucket. |
| **Comp detail** (`/comps/[key]`) | Per-archetype breakdown: example team, unit frequency, item builds, trend over time. |
| **Player profiles** (`/[region]/[gameName]/[tagLine]`) | Live Riot lookup with Redis caching, recent matches, per-match boards. |
| **Leaderboards** (`/leaderboard/[region]`) | Apex tiers per platform. |
| **Match detail** (`/match/[region]/[matchId]`) | Full eight-player board view. |
| **Library** (`/library`) | Browsable catalog of units, traits and items for the live set. |
| **Planner** (`/planner`) | Build a board, see trait breakpoints resolve live. |
| **Admin panel** (`/admin`) | Password-gated **control** as well as health: the overview lists what is wrong first, with the place to fix it. From there an admin can change crawl scope and limits, retry or discard failed jobs, move patch boundaries, pause, resume or restart the worker, and start a pass on demand. Also Riot API usage, job history and the archetype merge inspector. |

## Architecture

Two planes, two processes.

```
Read plane (Next.js)
  page (server component)
    → server/* service → Riot client (Riot API + Redis) + Postgres + static catalog
    → view model → server HTML + props to client components

Ingest plane (separate worker process — npm run worker)
  BullMQ: ladder-crawl → match-fetch, with rank-resolve on its own schedule;
  the derived chain cluster → rollup → merge → trend-tier → elect
    → shared rate-limited Riot client, idempotent persistMatch
    → every stage wrapped in an ingestion_jobs lifecycle row
```

Points worth calling out:

- **The Riot client is the only egress.** Every call goes through
  `src/lib/riot/client.ts`, which enforces the app rate limit, tags calls
  `USER` or `BATCH` priority, and logs usage to `api_usage` — which is what the
  admin panel reads.
- **The worker is a separate process.** BullMQ gets its own connection options;
  it never shares the app's `ioredis` instance.
- **The derived stages are a chain, not a schedule.** Only the head is
  scheduled; each stage advances the next on success.
- **Static game data** for `SET_NUMBER=19` comes from Riot Data Dragon with
  structured data from Tencent. TFT Academy supplies English abilities and missing fields.
  LUM.GG fills unresolved numeric references. Check the
  feeds with `npx tsx scripts/_set-readiness.ts 19` before loading. Earlier sets
  use CommunityDragon. Both paths validate the roster before writing.

Full architecture notes, every exported function, and the invariants live in
[`SYSTEM_MANUAL.md`](SYSTEM_MANUAL.md).

## Stack

Next.js 15 (App Router) · React 19 · TypeScript 5.7 · PostgreSQL (`pg`) ·
Redis (`ioredis`) · BullMQ · plain global CSS, no framework

## Getting started

**Requires** Node 24+, PostgreSQL 16+, Redis 7+, and a
[Riot API key](https://developer.riotgames.com) (development keys expire every
24 hours).

```bash
npm install
cp .env.example .env      # then fill in RIOT_API_KEY, DATABASE_URL, REDIS_URL
npm run db:migrate        # apply pending migrations before starting the app and worker
npm run data:load         # load the configured set's game catalog
npm run dev               # http://localhost:3000
```

To collect match data, run the worker alongside the app in a second terminal:

```bash
npm run worker
```

The crawl starts narrow on purpose (apex tiers only, small per-pass caps) so a
development key survives it. Widen it via the `CRAWL_*` variables in
`.env` — they're all config, no code changes, or from the admin panel below.

**Upgrading an existing install:** run `npm run db:migrate` **before** restarting
the worker. The worker reads migrations 0027–0029; without them every crawl job
fails at its settings read.

### Admin panel

Sign in at `/admin` with `ADMIN_PASSWORD`. The overview lists what is wrong first,
each problem with a link or command to fix it.

| Page | What can be changed |
|---|---|
| `/admin/settings` | Crawl regions and ranks, per-pass limits, the re-crawl window, the waiting-queue cap, and the three schedule cadences. Each field shows whether it comes from `admin` or `.env`; **Reset** returns it to `.env`. |
| `/admin/jobs` | Retry or discard failed jobs per queue. Clear pending match-fetch jobs (the players are released for a re-crawl). |
| `/admin/patches` | Declare or move a patch boundary. Preview first; applying re-resolves the stored matches. |
| `/admin` | Pause or resume the ingest and compute groups, restart the worker, run a crawl of one region, resolve ranks, or run the pipeline from a stage. |

- **Admin settings beat `.env`.** A saved value overrides the env variable of the
  same name, and jobs read it when they start, so a save takes effect without a
  restart. Nothing in `.env` needs to be deleted.
- **The panel cannot start a stopped worker.** It can only ask a running one to
  restart. If none is online it says so; start one with `npm run worker` on its host.
- **Dev API keys must still be replaced in `.env`.** The panel does not hold or
  rotate `RIOT_API_KEY`. When a development key expires, put the new one in `.env`,
  restart the worker from the panel (or on its host), and restart the production
  web process (`next start`), which also calls Riot.

### Scripts

| Command | Purpose |
|---|---|
| `npm run dev` / `build` / `start` | Next.js |
| `npm run worker` | Supervised ingest process. Keep the supervisor running. Ctrl+C stops it. |
| `npm run worker:now` | Same supervision with a single immediate pipeline pass at startup |
| `npm run db:migrate` | Apply `db/migrations/*.sql` (forward-only) |
| `npm run data:load` | Load the configured set's static game catalog |
| `npm test` | `node:test` suite via tsx |
| `npm run typecheck` / `lint` | `tsc --noEmit` / ESLint 9 |
| `npm run merge:eval` | Score the archetype merger against labelled pairs |

## Testing

`npm test` runs the pure unit suite — no database or network required. CI
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs typecheck, lint
and tests on every push, plus a second job that stands up real Postgres and
Redis, applies the migrations to an **empty** database, and runs a behavioural
persistence check. That second job is what proves the forward-only migrations
still apply from scratch.

## Project status

Active personal project, not a product. The read plane and the ingest pipeline
both work end to end; the comp scoring and archetype merge logic are the parts
still being iterated on. `SYSTEM_MANUAL.md` documents the architecture in full:
every module, its exports, and the invariants they rely on.

## Disclaimer

Prismatic Arena isn’t endorsed by Riot Games. Riot Games and all associated properties are
trademarks or registered trademarks of Riot Games, Inc. Game assets are served
from Riot Data Dragon and CommunityDragon. Additional game data comes from
[Tencent](https://game.gtimg.cn/images/lol/act/img/tft/js/chess.js),
[TFT Academy](https://tftacademy.com/learn/new-set/traits) and [LUM.GG](https://lum.gg/tft).
For unresolved Unreal curve values the loader checks the matching [LUM.GG](https://lum.gg/tft/traits/set19/hyperpop) trait or item page.
