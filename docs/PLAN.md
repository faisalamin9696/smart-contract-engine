# Network plan — top-level security, automated checks, node validation, network expansion

The living plan for hardening the live network and growing it past the single
production node (`https://sce-api.steempro.com`). Markers: ✅ shipped · 🔨 next /
open item · 📋 planned · ℹ️ information only (no implementation until requested).

## Where we are

* One production mainnet node; testnet runs separately (`docs/TESTNET.md`).
* State is a deterministic function of the signed chain — anyone can recompute it,
  and `GET /api/v1/state-checksum` makes two nodes' results byte-comparable at
  equal heights.
* **Gaps this plan closes:** a single node has nothing independent to compare
  against; backups are manual; joining the network is a manual, trust-heavy
  procedure.

---

## 1. Top-level security posture

| Layer | Shipped ✅ | Next |
| --- | --- | --- |
| Chain input trust | linkage + re-org, 50-block quorum across endpoints, RPC rotate/sticky + schedule pinning, endpoint cooldown/backoff | witness-signature verification of block headers ℹ️ (SECURITY.md known limitation #1) |
| State correctness | VM guard + ledger-conservation invariant, memory↔Postgres parity suite, cross-backend checksum equality | — |
| State integrity anchor | `state-checksum` (equal-height comparison) | **snapshot manifests** ✅ (P1 scripts, 9-case E2E verified) → **on-chain checkpoint anchor** 📋 (P3) → optional periodic re-apply self-verification 📋 |
| Keys & governance | watcher WIFs isolated from engine; param changes via signed on-chain `engine.setParam` | rotate `DATABASE_URL` password 🔨 (open ops item); account_auths multisig ℹ️ (earlier analysis, backlog) |
| Perimeter | read-only API, per-IP rate limits, spoof-proof `TRUST_PROXY_HOPS`, payload/query caps, WS caps | Postgres least-privilege app role 📋 (cheap containment) |
| Supply chain | OSV-Scanner CI gate (both lockfiles, baselined), `npm audit` critical gate, Dependabot alerts + weekly PRs, pinned `overrides` | — |

## 2. Automated checks

### Already automated (every push, CI)

typecheck → full jest suite → Docker build → compose YAML ×4 → OSV scan of
`package-lock.json` + `watcher/package-lock.json` → isolated-vm load assertions
in both image stages.

### To automate on the server (target state)

| Check | Frequency | On failure |
| --- | --- | --- |
| cursor lag / engine health (`/health`: `headHeight - cursorHeight > 100`, 503, `sandbox ≠ isolated-vm`) | 60 s | alert |
| `QUUM_DISAGREE` / all-endpoints-in-cooldown log scan | 15 min | alert |
| snapshot + manifest creation (`P1` script) | daily | alert; keep last 7 dumps off-box |
| local `state-checksum` vs latest published anchor (`P3`) | daily | **alert on divergence — tamper/divergence signal** |
| restore drill: restore yesterday's dump in staging, verify vs manifest, boot | monthly | log result; failure = broken DR |
| disk / restart-loop / rate-limit saturation | existing host monitoring | alert |

The divergence check is the important new one: with a single node, the published
anchor is the only independent reference — this is what turns "nobody noticed a
manual DB edit" into an alert within a day.

## 3. Validating any node — three levels

| Level | Proves | How |
| --- | --- | --- |
| **L1 — file integrity** | the snapshot file wasn't corrupted/tampered in transit | `sha256(file)` == `manifest.fileSha256` |
| **L2 — authenticity** | the manifest came from the official publisher | manifest signature verified against the on-chain `steempro.com` announcement (P3; docs-published digest until then) |
| **L3 — state equality** | the restored/live ledger *is* the official ledger | recompute local `state-checksum` at the manifest height and byte-compare — **before the engine's first boot** the cursor still sits at the dump height, so this needs no live reference node |

Any client can then verify a *running* third party by the same rule as always:
compare its `state-checksum` against the anchor at equal heights. Honest nodes
agree byte-for-byte by construction; disagreement localizes to the `entities`
digest of the diverged table.

Explicit non-goal (SECURITY.md): a hostile operator can lie to *their own*
clients about everything they serve — including their own verification output.
No protocol removes that; independent anchors (on-chain) minimize it.

## 4. Network expansion — phases

**P1 — Snapshot pipeline** ✅ (foundation for everything else — shipped and
verified: 26 unit tests + a 9-case local E2E covering tampered dump, forged
manifest, cursor-advanced guard, restore→frozen-verify acceptance, and manual
DB-tamper detection at equal height)
`scripts/snapshot-create.cjs` (pg_dump → status + `state-checksum` → manifest:
`{height, blockId, checksum, fileSha256, engineVersion, createdAt}`) and
`scripts/snapshot-verify.cjs` (verify file + manifest, post-restore verify local
checksum vs manifest). Docs: Step 3 (snapshot path) of the node guide points at
both scripts.
*Acceptance:* create → verify → restore on a clean machine → local checksum
equals `manifest.stateChecksum` with **no live reference node** — ✅ met.

**P2 — Scheduled backups**
Daily cron on the production host runs P1 and ships the dump + manifest off-box;
monthly restore drill (table in §2). Pure ops, no engine changes.
*Acceptance:* 7+ consecutive daily artifacts off-box; first drill logged green.

**P3 — On-chain anchor**
Cron posts the manifest digest as a `custom_json` from `steempro.com`
(`{height, blockId, checksum, ts}`) — unforgeable, downloadable from the chain
alone, no server in the trust path. Docs gain a one-liner to verify *any* node
against the anchor.
*Acceptance:* a third party verifies `sce-api.steempro.com` using only chain data
+ the node's public API.

**P4 — Network growth**
Join runbook in the node guide (already: 5-step quickstart) + known-nodes list;
promote the second API host to a full engine node (**engine only, never the
watcher**), restored from a P1 snapshot, verified via L1–L3.
*Acceptance:* second mainnet node serving from snapshot in under an hour by the
checklist alone; cross-check both nodes' `state-checksum` at equal heights.

**P5 — Backlog ℹ️ (information only, awaiting request)**
witness-signature verification · account_auths multisig cosigning ·
least-privilege Postgres role · periodic re-apply self-verification job.

## 5. Documentation map (post-consolidation)

| Doc | Role |
| --- | --- |
| `docs/NODE-OPERATOR.md` | **the** ops guide — 5-step quickstart, config, monitoring, day-2, troubleshooting (`DEPLOYMENT.md` merged in and removed) |
| `docs/SECURITY.md` | threat model, verified layers, limitations, advisories |
| `docs/TESTNET.md` | testnet isolation, genesis, resets |
| `docs/PLAN.md` | this plan |
| design docs (`TOKENS-DESIGN`, `MARKET-DESIGN`, `MARKET-API`, `BRIDGE`) | unchanged design records |
