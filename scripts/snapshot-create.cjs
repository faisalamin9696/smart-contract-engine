'use strict';
/**
 * snapshot-create — publisher side of the snapshot pipeline (docs/PLAN.md P1).
 *
 * Captures a consistent (dump + state-checksum) pair and writes the manifest
 * next to the dump. The engine's cursor must be FROZEN while this runs (boot
 * with an unreachable STEEM_RPC_ENDPOINTS, or a stopped indexer with the API
 * still up) — the script re-checks the cursor after the dump and fails loudly
 * if it moved, because a dump whose cursor advanced past its checksum is
 * useless for verification.
 *
 * Usage:
 *   node scripts/snapshot-create.cjs --api http://127.0.0.1:4000 \
 *     --database-url postgresql://user:pass@host:5432/db \
 *     [--pg-dump-bin "C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe"] \
 *     [--out ./snapshots]
 *
 *   node scripts/snapshot-create.cjs --api ... --docker <pg-container> \
 *     --pg-user <user> --pg-db <db> [--out ./snapshots]
 *
 *   node scripts/snapshot-create.cjs --api ... --dump-file existing.dump \
 *     --dump-height <n>
 *     (manifest an already-produced dump; --dump-height asserts the height the
 *     dump was taken at and must equal the live cursor — the manifest never
 *     claims a state binding that was not observed; cursor checks are skipped)
 *
 *   Pass --force to overwrite an existing manifest for the same dump.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { sha256File, buildManifest } = require('./lib/manifest.cjs');

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1] !== undefined) return process.argv[i + 1];
  return fallback;
}

/** Terminal-safe rendering: API-supplied values can carry ANSI escapes or line breaks (SEC-N11). */
function san(value) {
  return String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .slice(0, 200);
}

function fail(msg) {
  console.error(`snapshot-create: FAIL — ${msg}`);
  process.exit(1);
}

async function getJson(url) {
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    fail(`cannot reach API at ${url} (${err.message})`);
  }
  if (!res.ok) fail(`API ${url} returned HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    fail(`API ${url} returned non-JSON body`);
  }
  return null;
}

/** Pipe child stdout straight to the file — dumps can exceed any buffer. */
function dumpToFile(bin, args, env, outFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: { ...process.env, ...env } });
    const out = fs.createWriteStream(outFile);
    let stderr = '';
    child.stdout.pipe(out);
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      out.destroy();
      reject(new Error(`cannot start "${bin}": ${err.message}`));
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else {
        out.destroy();
        reject(new Error(`"${bin}" exited ${code}: ${stderr.trim().slice(-500)}`));
      }
    });
    out.on('error', (err) => {
      child.kill();
      reject(err);
    });
  });
}

function pgDumpArgs(databaseUrl) {
  let u;
  try {
    u = new URL(databaseUrl);
  } catch {
    // Never echo the value back — it carries the password (SEC-N06).
    fail('--database-url is not a valid URL (value not shown: it may contain a password)');
  }
  if (!u.protocol.startsWith('postgres')) fail(`--database-url must be postgresql://, got ${u.protocol}`);
  const db = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!u.hostname || !u.username || !db) fail('--database-url must include host, user and database');
  const args = ['-Fc', '-h', u.hostname, '-p', u.port || '5432', '-U', u.username, '-d', db];
  return { args, password: u.password ? decodeURIComponent(u.password) : undefined };
}

async function main() {
  const api = (arg('api') ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
  const outDir = path.resolve(arg('out', './snapshots'));
  const dumpFileArg = arg('dump-file');
  const databaseUrl = arg('database-url', process.env.DATABASE_URL);
  const dockerContainer = arg('docker');
  const pgDumpBin = arg('pg-dump-bin', 'pg_dump');

  if (!dumpFileArg && !databaseUrl && !dockerContainer) {
    fail('pick a dump mode: --database-url <url> | --docker <container> --pg-user <u> --pg-db <db> | --dump-file <path>');
  }
  // Argument-shape checks first: a typo must fail before any network or dump work.
  const dumpHeightArg = dumpFileArg ? arg('dump-height') : undefined;
  if (dumpFileArg && (dumpHeightArg === undefined || !/^\d+$/.test(dumpHeightArg))) {
    fail('--dump-file requires --dump-height <positive integer> (the height this dump was taken at)');
  }
  if (dockerContainer) {
    const user = arg('pg-user');
    const db = arg('pg-db');
    if (!user || !db) fail('--docker requires --pg-user and --pg-db');
    // A value starting with "-" would be parsed as a docker/pg_dump flag by the
    // child (SEC-N09) — reject it instead of relying on argument order.
    for (const [flag, value] of [
      ['--docker', dockerContainer],
      ['--pg-user', user],
      ['--pg-db', db],
    ]) {
      if (value.startsWith('-')) fail(`${flag} value must not start with "-": ${san(value)}`);
    }
  }

  // 1) Bind state: digest + cursor from one consistent API read.
  const sum = (await getJson(`${api}/api/v1/state-checksum`)).data;
  const before = (await getJson(`${api}/api/v1/status`)).data;
  if (before.cursorHeight !== sum.height) {
    fail(`API inconsistent: /status cursor ${before.cursorHeight} != /state-checksum height ${sum.height} — retry once; if it persists the digest transaction is not honouring isolation`);
  }
  console.log(
    `snapshot-create: state bound at height ${san(sum.height)} (block ${san(before.cursorBlockId ?? 'n/a')}, opId ${san(before.opId)})`,
  );

  // --dump-file adopts a dump produced elsewhere: the operator must assert the
  // height it was taken at, and that assertion must equal the live cursor —
  // otherwise the manifest would mint a (height, checksum) binding that was
  // never observed for this dump's contents (SEC-N07).
  if (dumpFileArg && Number(dumpHeightArg) !== sum.height) {
    fail(
      `--dump-height ${san(dumpHeightArg)} != live cursor ${san(sum.height)} — the dump is stale or the engine advanced; re-take the snapshot with the engine frozen`,
    );
  }

  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dumpPath = dumpFileArg
    ? path.resolve(dumpFileArg)
    : path.join(outDir, `sce-snapshot-${sum.height}-${stamp}.dump`);
  const manifestPath = `${dumpPath}.manifest.json`;
  const force = process.argv.includes('--force');
  // Never silently replace an existing manifest (SEC-N10) — check before any
  // dumping work so a refusal costs nothing.
  if (fs.existsSync(manifestPath) && !force) {
    fail(`manifest already exists: ${manifestPath} — pass --force to replace it`);
  }

  // 2) Produce (or adopt) the dump.
  if (dumpFileArg) {
    if (!fs.existsSync(dumpPath)) fail(`--dump-file not found: ${dumpPath}`);
    console.log(`snapshot-create: using existing dump ${dumpPath}`);
  } else {
    const tmp = `${dumpPath}.part`;
    try {
      if (dockerContainer) {
        const user = arg('pg-user');
        const db = arg('pg-db');
        console.log(`snapshot-create: dumping via docker exec ${san(dockerContainer)} ...`);
        await dumpToFile('docker', ['exec', dockerContainer, 'pg_dump', '-U', user, '-d', db, '-Fc'], {}, tmp);
      } else {
        const { args, password } = pgDumpArgs(databaseUrl);
        console.log(`snapshot-create: dumping via ${pgDumpBin} ...`);
        await dumpToFile(pgDumpBin, args, password ? { PGPASSWORD: password } : {}, tmp);
      }
      fs.renameSync(tmp, dumpPath);
    } catch (err) {
      if (fs.existsSync(`${dumpPath}.part`)) fs.unlinkSync(`${dumpPath}.part`);
      fail(err.message);
    }
    // 3) Cursor must not have moved during the dump — a frozen indexer passes
    //    this trivially; a live one fails on purpose. Height AND block id: a
    //    same-height fork switch changes the id without changing the height.
    const after = (await getJson(`${api}/api/v1/status`)).data;
    if (after.cursorHeight !== sum.height || after.cursorBlockId !== before.cursorBlockId) {
      fs.unlinkSync(dumpPath);
      fail(
        `cursor moved during dump (height ${san(sum.height)} → ${san(after.cursorHeight)}, block ${san(before.cursorBlockId)} → ${san(after.cursorBlockId)}) — dump deleted; freeze ingestion (unreachable STEEM_RPC_ENDPOINTS or stopped indexer) and rerun`,
      );
    }
  }

  // 4) Manifest.
  const stat = fs.statSync(dumpPath);
  const fileSha256 = await sha256File(dumpPath);
  const manifest = buildManifest({
    height: sum.height,
    blockId: before.cursorBlockId,
    checksum: sum.checksum,
    fileSha256,
    dumpFile: path.basename(dumpPath),
    dumpBytes: stat.size,
    engineVersion: before.version ?? null,
    buildSha: before.buildSha ?? null,
    opId: before.opId ?? null,
  });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(`snapshot-create: OK
  dump      ${dumpPath}  (${stat.size} bytes)
  sha256    ${fileSha256}
  manifest  ${manifestPath}
  height    ${san(manifest.height)}
  checksum  ${san(manifest.checksum)}
next: node scripts/snapshot-verify.cjs --manifest "${manifestPath}" --dump "${dumpPath}"`);
}

main().catch((err) => fail(err.message));
