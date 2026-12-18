# Run a node in 5 steps

Anyone can run an SCE engine against Steem and independently arrive at the **same
state** — the engine is a deterministic function of the chain, and the API lets you
prove your result matches everyone else's. No permission, no API key: the inputs are
public RPC endpoints and a database.

Related: [SECURITY.md](SECURITY.md) (threat model) · [TESTNET.md](TESTNET.md) ·
[PLAN.md](PLAN.md) (security & network plan) · [README](../README.md) (architecture).

## Prerequisites

* Node.js ≥ 24 + npm — **or** Docker Engine + Compose v2
* PostgreSQL 16 — **or** use `docker-compose.local-db.yml` (bundles one, loopback only)
* Outbound HTTPS to Steem RPC endpoints; inbound only if you serve the API

## Step 1 — Get the code

```bash
git clone https://github.com/faisalamin9696/smart-contract-engine.git
cd smart-contract-engine
npm ci                # Docker users: skip — the image builds its own deps (never copy node_modules)
```

## Step 2 — Configure

```bash
cp .env.example .env
```

At minimum set `DATABASE_URL`; everything else has a safe default (`.env` is
git-ignored and excluded from the image — only `DATABASE_URL` is injected into
containers via Compose interpolation). The knobs that matter most:

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | — | your PostgreSQL; `STORAGE=postgres` refuses to start without it. Append `?connection_limit=N` to size the pool (≈ CPU cores×2+1). |
| `STEEM_RPC_ENDPOINTS` | 4 public endpoints | comma-separated; **≥ 2 (ideally 3+) independent** powers quorum + failover. Best: your own Steem node + public fallbacks. |
| `STEEM_RPC_STRATEGY` | `rotate` | `rotate` = round-robin load division; `sticky` = pin to last healthy endpoint. |
| `STEEM_RPC_SCHEDULE` | *(unset)* | pin load to one endpoint in a UTC window: `00:00-06:00=<url>` (failover still applies inside it). |
| `START_BLOCK_HEIGHT` | *(unset ⇒ current head)* | where a **fresh** DB starts indexing — see Step 3. |
| `SCE_OP_ID` | `sce-mainnet1` | mainnet namespace; `sce-testnet1` = isolated testnet. |
| `QUORUM_VERIFY_DEPTH` | `50` | head-window cross-checked against a second endpoint (0 = off). |
| `TRUST_PROXY_HOPS` | `1` | proxy hops in front of the API — match yours **exactly**, or `0` if directly exposed (never “trust all”). |
| `SANDBOX_PROVIDER` | `auto` | pin `isolated-vm` in production (production refuses to boot on anything else). |

Full list: README → Configuration.

## Step 3 — Get state (pick one)

| | Path | When |
| --- | --- | --- |
| **A. Snapshot** (recommended) | restore a published `pg_dump`, engine resumes at its cursor | second node, DR restore, anything past early history |
| **B. Replay** | `START_BLOCK_HEIGHT=110282600` (genesis ops live at …608/611/614; earlier heights are empty for `sce-mainnet1`) | zero-trust start — recompute everything yourself |
| **C. Head start** | leave `START_BLOCK_HEIGHT` unset | empty state from now; history before your start is not retroactively visible |

**A — restore a snapshot** (verify before you trust it — a dump is a *trust
transfer* until checked):

```bash
sha256sum sce-snapshot.dump           # must equal the published digest
pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" sce-snapshot.dump

# Prove the restored state before trusting it: freeze the cursor at the dump
# height by booting with an unreachable endpoint, compare, then go live.
STEEM_RPC_ENDPOINTS=http://127.0.0.1:1 npm start &   # API up, cursor can't advance
curl localhost:4000/api/v1/state-checksum             # must equal the manifest's
                                                      # checksum at the dump height
kill %1
# restore the real STEEM_RPC_ENDPOINTS and start normally — the engine resumes
# at the dump's cursor and catches up
```

The P1 pipeline scripts wrap this flow end-to-end (see their headers for flags):
`scripts/snapshot-create.cjs` (state-bound dump + manifest in one step — it
refuses to produce a snapshot if the cursor moves during the dump, never
overwrites an existing manifest without `--force`, and `--dump-file` mode
requires `--dump-height <n>` so a stale dump can never be re-manifested at the
live height) and `scripts/snapshot-verify.cjs` (`--api` performs the equal-height
state check above; exit code 0 only when every check passes).

The dump is one MVCC snapshot (state and cursor mutually consistent), carries
`_prisma_migrations` (so `migrate deploy` is a no-op), and contains only public
chain-derived data — no roles/passwords, safe to share. Publishing one
(`docker exec <pg> pg_dump -U <user> -d <db> -Fc > sce-snapshot.dump` +
`GET /api/v1/status` for the height) doubles as your backup — keep a copy
**off-box**. *Not recommended:* live logical replication (needs the DB exposed,
and the engine writes the same rows).

> **Never broadcast genesis/fee ops “because your node is new”** — state comes
> from the chain; re-issuing known ops only creates failed transactions.

## Step 4 — Start

```bash
# bare metal
npx prisma generate && npx prisma migrate deploy && npm run build && npm start

# Docker — database already reachable (default bridge / host DNS)
docker compose up -d --build

# database lives on another Docker network (find it: docker inspect <db-container>
# --format '{{json .NetworkSettings.Networks}}')
DB_NETWORK=<network> docker compose -f docker-compose.yml -f docker-compose.dbnet.yml up -d --build

# no database yet — bundled PostgreSQL (published on loopback only)
docker compose -f docker-compose.yml -f docker-compose.local-db.yml up -d --build
```

The image entrypoint runs `prisma migrate deploy` before the engine starts
(retrying ~2.5 min while the DB boots), so no deploy tool can skip migrations
(`RUN_MIGRATIONS=false` to manage them out-of-band). The entrypoint and CLI
expect `DATABASE_URL` to be present — set it in `.env` or the compose file.

**Verification-node profile** (no keys, lean): skip `docker-compose.watcher.yml`
entirely — the watcher holds bridge WIFs and a verifier never needs them — keep
`REST_ENABLED=true` (health/status depend on it), set `GRAPHQL_ENABLED=false` if
unused, `TRUST_PROXY_HOPS=0` without a proxy, firewall `WS_PORT` if you serve no
subscribers.

**Never run two engines against one database** (single-writer by design —
`pg_advisory_xact_lock` serialises them, but it is still one writer).

## Step 5 — Verify

```bash
curl localhost:4000/health                 # status=ok, indexer.running=true,
                                           # cursorHeight catching up to headHeight,
                                           # sandbox=isolated-vm, opId=sce-mainnet1
curl localhost:4000/api/v1/status           # namespace + ingest stats
curl localhost:4000/api/v1/state-checksum   # compare at EQUAL heights against a
                                           # reference node (canonical: https://sce-api.steempro.com)
```

On mismatch, compare the per-entity `entities` digests to see which table
diverged. `state-checksum` is budgeted at 12 req/min/IP (repeat polls at the same
height are cached) — `429` means budget, not failure. Digests come from one
consistent snapshot (rows + cursor bound together), so they stay meaningful while
the reference node is indexing; equal heights remain the only comparability rule.

WebSocket smoke test: connect to `ws://host:4001`, send
`{"type":"subscribe","channels":["account:alice","market"]}`, expect
`{"type":"subscribed",...}` back.

---

## Monitor (60-second cron is enough)

| Signal | Where | Alert when |
| --- | --- | --- |
| cursor lag | `GET /health` | `headHeight - cursorHeight > 100` for minutes |
| engine health | `GET /health` | 503 / `degraded` (`indexer.running=false` or `storeError`) |
| ingest progress | `GET /api/v1/status` | `blocksApplied` flat while cursor lags |
| quorum / RPC | logs | `QUUM_DISAGREE`, or every endpoint in cooldown |
| sandbox | `GET /health` | anything but `isolated-vm` in production |
| disk / process | host | > 80 % used · RSS growth · restart loops |

```bash
h=$(curl -sf localhost:4000/health) || exit 1
node -e 'const i=JSON.parse(process.argv[1]).indexer;process.exit(i.headHeight-i.cursorHeight>100?1:0)' "$h"
```

**Capacity baseline:** 1–2 vCPU, 1–2 GB RAM, ~1–2 GB disk/year, ~1 RPC request/3 s
at head. Reads scale horizontally behind a replicated DB; ingestion does not.

## Day-2 operations

| Task | Command |
| --- | --- |
| Upgrade | `git pull && docker compose up -d --build` → check `/health` (`.version` bumped; `SCE_BUILD_SHA` stamps the commit) |
| Migrations only | `docker compose exec engine npx prisma migrate deploy` (additive, auto-run at boot; reset-style migrations are announced in release notes) |
| Logs / restart / stop | `docker compose logs -f engine` · `restart engine` · `down` |
| Backup | `docker exec <pg> pg_dump -U <user> <db> -Fc > sce-snapshot.dump` + publish `GET /api/v1/status` height alongside — keep one copy off-box |
| Serve publicly | reverse proxy with TLS + edge rate limits; WS needs `flush_interval -1` (Caddy: `reverse_proxy 127.0.0.1:4001 { flush_interval -1 }`). Match `TRUST_PROXY_HOPS` exactly. |
| Run without Docker | `npm ci && npx prisma generate && npm run build && npx prisma migrate deploy && node dist/src/index.js` (pm2/systemd; same `.env`) |

Security checklist rationale: [SECURITY.md](SECURITY.md) — key points:
`SANDBOX_PROVIDER=isolated-vm` pinned · ≥ 2 independent RPC endpoints · Postgres
internal-only, strong password rotated if it ever touched git history · TLS
everywhere · `npm audit --omit=dev` reviewed before releases.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `cursorHeight` stuck | `/health` — endpoint cooldowns, RPC timeouts; `LOG_LEVEL=debug` |
| `getaddrinfo ENOTFOUND <db-host>` | engine not on the DB's network → `docker-compose.dbnet.yml` + `DB_NETWORK`, or fix `DATABASE_URL` |
| `password authentication failed` | credentials in `.env` (`psql "$DATABASE_URL" -c 'select 1'`) |
| `/health` 503 / `degraded` | `indexer.running=false` (halted, e.g. deep fork) or `storeError` (DB down) — check logs |
| `re-org deeper than the undo buffer` | raise `UNDO_BUFFER_DEPTH` (default 30) and restart — state stops, never corrupts |
| `QUUM_DISAGREE` in logs | two endpoints report different blocks — the safety working; fix/remove the outlier |
| checksum mismatch | equal heights first, then compare `entities` digests per table |
| `sandbox: node-vm` in `/health` | isolated-vm failed to load — install build deps or pin providers |
| 429 responses | you/clients exceeded `RATE_LIMIT_RPM` — raise it or budget at the proxy |
| upstream 429 from RPC | public endpoints throttling — rotation/cooldown is automatic; add your own node |
| `too many clients already` | Postgres slots exhausted — lower `connection_limit` or raise `max_connections` |
| `Unique constraint failed on (height, seq)` | two engines writing one DB — stop the extra one (single occurrence after a rolling deploy is the known race; loser backs off) |
| `port is already allocated` | another service owns 4000/4001 → set `PORT`/`WS_PORT` |
| disk filling up | block/op history grows monotonically — trend-watch; snapshots compress well |

Contributing: [CONTRIBUTING.md](../CONTRIBUTING.md) · License: MIT.
