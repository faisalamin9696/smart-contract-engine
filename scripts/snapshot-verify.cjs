'use strict';
/**
 * snapshot-verify — receiver side of the snapshot pipeline (docs/PLAN.md P1).
 *
 *   1) manifest shape + dump file (size + sha256)          — always
 *   2) live node state vs manifest (equal-height checksum)  — with --api
 *
 * Level 2 is the zero-trust step: restore the dump, boot the engine with an
 * unreachable STEEM_RPC_ENDPOINTS so the cursor stays at the dump height, then
 * run with --api — the node's recomputed state must byte-equal the manifest.
 * No live reference node required.
 *
 * Usage:
 *   node scripts/snapshot-verify.cjs --manifest sce-snapshot.dump.manifest.json \
 *     --dump sce-snapshot.dump [--api http://127.0.0.1:4000]
 *
 * Exit codes: 0 = every check passed, 1 = any check failed.
 */
const fs = require('node:fs');

const { verifyDump, compareApiChecksum } = require('./lib/manifest.cjs');

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1] !== undefined) return process.argv[i + 1];
  return fallback;
}

function fail(msg) {
  console.error(`snapshot-verify: FAIL — ${msg}`);
  process.exit(1);
}

/**
 * Terminal-safe rendering of untrusted strings: a forged manifest or a hostile
 * API body can carry ANSI escapes and line breaks that would rewrite the
 * operator's terminal (log/terminal injection, SEC-N11).
 */
function san(value) {
  return String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .slice(0, 200);
}

async function main() {
  const manifestPath = arg('manifest');
  const dumpPath = arg('dump');
  const api = arg('api');
  if (!manifestPath || !dumpPath) fail('--manifest <path> and --dump <path> are both required');

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    fail(`cannot read manifest ${san(manifestPath)}: ${san(err.message)}`);
  }

  const errors = [];

  // Level 1 — file integrity + manifest shape.
  const fileErrors = await verifyDump(manifest, dumpPath);
  if (fileErrors.length === 0) {
    console.log(`snapshot-verify: PASS file — sha256 + size match manifest (${san(manifest.dumpBytes)} bytes)`);
  } else {
    for (const e of fileErrors) console.error(`snapshot-verify: FAIL file — ${san(e)}`);
    errors.push(...fileErrors);
  }

  // Level 2 — live recomputation vs manifest (equal heights only).
  if (api) {
    const base = api.replace(/\/$/, '');
    let payload;
    try {
      const res = await fetch(`${base}/api/v1/state-checksum`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      payload = (await res.json()).data;
    } catch (err) {
      console.error(
        `snapshot-verify: FAIL state — cannot read ${san(base)}/api/v1/state-checksum (${san(err.message)})`,
      );
      process.exit(1);
    }
    const stateErrors = compareApiChecksum(manifest, payload);
    if (stateErrors.length === 0) {
      console.log(
        `snapshot-verify: PASS state — node checksum byte-equals manifest at height ${san(manifest.height)}`,
      );
    } else {
      for (const e of stateErrors) console.error(`snapshot-verify: FAIL state — ${san(e)}`);
      errors.push(...stateErrors);
    }
  }

  if (errors.length > 0) {
    console.error(`snapshot-verify: ${errors.length} check(s) failed`);
    process.exit(1);
  }
  console.log('snapshot-verify: ALL CHECKS PASSED');
}

main().catch((err) => fail(err.message));
