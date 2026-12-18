'use strict';
/**
 * Shared snapshot-manifest logic (docs/PLAN.md → P1).
 *
 * The manifest binds a pg_dump file to the exact ledger state it represents:
 * `{ height, blockId, checksum, fileSha256, ... }` — so a receiver can prove a
 * restored dump IS the official ledger without any live reference node (the
 * cursor inside the dump sits at `height`, therefore the restored node's
 * `/api/v1/state-checksum` must byte-equal `checksum` before indexing resumes).
 *
 * Pure functions only: unit-tested from tests/unit/manifest.test.ts; the CLI
 * scripts scripts/snapshot-create.cjs / scripts/snapshot-verify.cjs are thin
 * wrappers around this module. Signature/on-chain anchoring is P3 (PLAN.md) —
 * until then authenticity rests on the publisher's published digest.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');

const KIND = 'sce-snapshot-manifest';
const VERSION = 1;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** Streaming sha256 — dumps can be far larger than the heap. */
function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Build the manifest with a fixed key order (stable file shape for review/diff). */
function buildManifest({
  height,
  blockId = null,
  checksum,
  fileSha256,
  dumpFile,
  dumpBytes,
  engineVersion = null,
  buildSha = null,
  opId = null,
  createdAt = new Date().toISOString(),
}) {
  return {
    kind: KIND,
    version: VERSION,
    height,
    blockId,
    checksum: String(checksum).toLowerCase(),
    fileSha256: String(fileSha256).toLowerCase(),
    dumpFile,
    dumpBytes,
    engineVersion,
    buildSha,
    opId,
    createdAt,
  };
}

/** Structural validation — returns every problem (empty array = valid). */
function validateManifest(m) {
  const errors = [];
  if (m === null || typeof m !== 'object' || Array.isArray(m)) {
    return ['manifest is not a JSON object'];
  }
  if (m.kind !== KIND) errors.push(`kind: expected "${KIND}", got ${JSON.stringify(m.kind)}`);
  if (m.version !== VERSION) errors.push(`version: expected ${VERSION}, got ${JSON.stringify(m.version)}`);
  if (!Number.isInteger(m.height) || m.height < 0) errors.push(`height: expected non-negative integer, got ${JSON.stringify(m.height)}`);
  if (typeof m.checksum !== 'string' || !SHA256_RE.test(m.checksum)) errors.push('checksum: expected 64-char lowercase hex (sha256)');
  if (typeof m.fileSha256 !== 'string' || !SHA256_RE.test(m.fileSha256)) errors.push('fileSha256: expected 64-char lowercase hex (sha256)');
  if (typeof m.dumpBytes !== 'number' || !Number.isInteger(m.dumpBytes) || m.dumpBytes < 0) errors.push('dumpBytes: expected non-negative integer size');
  if (typeof m.dumpFile !== 'string' || m.dumpFile.length === 0) errors.push('dumpFile: expected non-empty string');
  if (m.blockId !== null && typeof m.blockId !== 'string') errors.push('blockId: expected string or null');
  return errors;
}

/**
 * Verify a dump file against a manifest: shape, existence, byte size, sha256.
 * Returns every failure (empty = pass). Never throws on bad input paths.
 */
async function verifyDump(manifest, dumpPath) {
  const errors = validateManifest(manifest);
  if (errors.length > 0) return errors;
  let stat;
  try {
    stat = fs.statSync(dumpPath);
  } catch {
    return [`dump file not found: ${dumpPath}`];
  }
  if (!stat.isFile()) return [`dump path is not a regular file: ${dumpPath}`];
  if (stat.size !== manifest.dumpBytes) {
    errors.push(`size mismatch: manifest says ${manifest.dumpBytes} bytes, file is ${stat.size}`);
  }
  const actual = await sha256File(dumpPath);
  if (actual !== manifest.fileSha256) {
    errors.push(`sha256 mismatch: manifest ${manifest.fileSha256}, file ${actual}`);
  }
  return errors;
}

/**
 * Compare a live `/api/v1/state-checksum` payload against the manifest.
 * Equal height is a precondition (the digest is only defined at its height).
 */
function compareApiChecksum(manifest, payload) {
  const errors = [];
  if (payload === null || typeof payload !== 'object') {
    return ['API response is not an object'];
  }
  if (payload.height !== manifest.height) {
    errors.push(`height mismatch: manifest ${manifest.height}, node ${payload.height} — compare only at equal heights (node must be frozen at the dump height)`);
  }
  if (typeof payload.checksum !== 'string' || payload.checksum.toLowerCase() !== manifest.checksum) {
    errors.push(`checksum mismatch: manifest ${manifest.checksum}, node ${payload.checksum}`);
  }
  return errors;
}

module.exports = {
  KIND,
  VERSION,
  sha256File,
  buildManifest,
  validateManifest,
  verifyDump,
  compareApiChecksum,
};
