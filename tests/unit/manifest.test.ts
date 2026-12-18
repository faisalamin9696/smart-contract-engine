/**
 * Unit tests for the P1 snapshot-manifest pipeline (scripts/lib/manifest.cjs).
 * Pure functions + temp files only — no database, no network, no engine.
 * The end-to-end path (dump → restore → frozen-node verify) is exercised
 * manually against a throwaway cluster; these tests pin the failure modes that
 * must never silently pass: tampered file, wrong size, forged checksum,
 * height mismatch, malformed manifest.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  KIND,
  VERSION,
  sha256File,
  buildManifest,
  validateManifest,
  verifyDump,
  compareApiChecksum,
} = require('../../scripts/lib/manifest.cjs');

const GOOD_CHECKSUM = createHash('sha256').update('state-at-height').digest('hex');

function tmpFile(content: string | Buffer): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sce-manifest-')), 'dump.bin');
  fs.writeFileSync(p, content);
  return p;
}

function goodManifest(dumpPath: string, content: string | Buffer) {
  const stat = fs.statSync(dumpPath);
  return buildManifest({
    height: 110_284_000,
    blockId: '00abc',
    checksum: GOOD_CHECKSUM,
    fileSha256: createHash('sha256').update(content).digest('hex'),
    dumpFile: path.basename(dumpPath),
    dumpBytes: stat.size,
    engineVersion: '1.0.0',
    buildSha: 'deadbeef',
    opId: 'sce-mainnet1',
    createdAt: '2026-12-18T00:00:00.000Z',
  });
}

describe('manifest lib', () => {
  describe('sha256File', () => {
    it('matches the crypto hash of the same bytes (streamed)', async () => {
      const content = Buffer.from('hello sce');
      const file = tmpFile(content);
      const expected = createHash('sha256').update(content).digest('hex');
      await expect(sha256File(file)).resolves.toBe(expected);
    });

    it('rejects on a missing file', async () => {
      await expect(sha256File('/nonexistent/nope.dump')).rejects.toThrow();
    });
  });

  describe('buildManifest', () => {
    it('produces a fixed key order and lowercases hex digests', () => {
      const m = buildManifest({
        height: 1,
        checksum: 'ABCDEF'.padEnd(64, '0'),
        fileSha256: 'AABB'.padEnd(64, '0'),
        dumpFile: 'd.dump',
        dumpBytes: 10,
      });
      expect(Object.keys(m)).toEqual([
        'kind', 'version', 'height', 'blockId', 'checksum', 'fileSha256',
        'dumpFile', 'dumpBytes', 'engineVersion', 'buildSha', 'opId', 'createdAt',
      ]);
      expect(m.kind).toBe(KIND);
      expect(m.version).toBe(VERSION);
      expect(m.checksum).toBe(m.checksum.toLowerCase());
      expect(m.fileSha256).toBe(m.fileSha256.toLowerCase());
      expect(m.blockId).toBeNull();
    });
  });

  describe('validateManifest', () => {
    const valid = () => ({
      kind: KIND,
      version: VERSION,
      height: 42,
      blockId: null,
      checksum: GOOD_CHECKSUM,
      fileSha256: GOOD_CHECKSUM,
      dumpFile: 'd.dump',
      dumpBytes: 100,
      createdAt: 'x',
    });

    it('accepts a well-formed manifest', () => {
      expect(validateManifest(valid())).toEqual([]);
    });

    it('rejects non-objects', () => {
      expect(validateManifest(null).length).toBe(1);
      expect(validateManifest([]).length).toBe(1);
      expect(validateManifest('x').length).toBe(1);
    });

    it('flags a wrong kind (forged file type)', () => {
      const errors = validateManifest({ ...valid(), kind: 'bitcoin' });
      expect(errors.join()).toContain('kind');
    });

    it('flags a wrong version', () => {
      const errors = validateManifest({ ...valid(), version: 99 });
      expect(errors.join()).toContain('version');
    });

    it.each([
      ['negative height', { height: -1 }],
      ['float height', { height: 1.5 }],
      ['string height', { height: '42' }],
    ])('flags %s', (_label, patch) => {
      const errors = validateManifest({ ...valid(), ...patch });
      expect(errors.join()).toContain('height');
    });

    it.each([
      ['checksum', { checksum: 'not-hex' }],
      ['checksum upper-case/short', { checksum: 'ABCD' }],
      ['fileSha256', { fileSha256: 'zz'.padEnd(64, '0') }],
      ['dumpBytes', { dumpBytes: -5 }],
      ['dumpFile', { dumpFile: '' }],
    ])('flags bad %s', (_label, patch) => {
      const errors = validateManifest({ ...valid(), ...patch });
      expect(errors.length).toBeGreaterThan(0);
    });

    it('collects every problem at once', () => {
      const errors = validateManifest({ ...valid(), kind: 'x', version: 0, height: 'no' });
      expect(errors.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('verifyDump', () => {
    const content = Buffer.from('pretend pg_dump bytes');

    it('passes for an untouched dump', async () => {
      const file = tmpFile(content);
      expect(await verifyDump(goodManifest(file, content), file)).toEqual([]);
    });

    it('FAILS when the dump was tampered with (same size)', async () => {
      const file = tmpFile(content);
      const manifest = goodManifest(file, content);
      const tampered = Buffer.from(content);
      tampered[0] ^= 0xff; // flip a byte, size unchanged — only the hash can catch this
      fs.writeFileSync(file, tampered);
      const errors = await verifyDump(manifest, file);
      expect(errors.join()).toContain('sha256 mismatch');
    });

    it('FAILS when bytes were appended', async () => {
      const file = tmpFile(content);
      const manifest = goodManifest(file, content);
      fs.appendFileSync(file, 'extra');
      const errors = await verifyDump(manifest, file);
      expect(errors.join()).toContain('size mismatch');
    });

    it('FAILS when the dump is missing', async () => {
      const file = tmpFile(content);
      const manifest = goodManifest(file, content);
      const errors = await verifyDump(manifest, `${file}.deleted`);
      expect(errors.join()).toContain('not found');
    });

    it('does not hash the file when the manifest shape is invalid', async () => {
      const file = tmpFile(content);
      const errors = await verifyDump({ kind: 'x' }, file);
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  describe('compareApiChecksum', () => {
    const manifest = { height: 100, checksum: GOOD_CHECKSUM };

    it('passes at equal height with equal checksum', () => {
      expect(compareApiChecksum(manifest, { height: 100, checksum: GOOD_CHECKSUM })).toEqual([]);
    });

    it('is case-insensitive on hex', () => {
      expect(compareApiChecksum(manifest, { height: 100, checksum: GOOD_CHECKSUM.toUpperCase() })).toEqual([]);
    });

    it('FAILS on height mismatch (digests are only comparable at equal heights)', () => {
      const errors = compareApiChecksum(manifest, { height: 101, checksum: GOOD_CHECKSUM });
      expect(errors.join()).toContain('height mismatch');
    });

    it('FAILS on checksum mismatch (tampered state)', () => {
      const forged = createHash('sha256').update('tampered').digest('hex');
      const errors = compareApiChecksum(manifest, { height: 100, checksum: forged });
      expect(errors.join()).toContain('checksum mismatch');
    });

    it('FAILS on a malformed payload', () => {
      expect(compareApiChecksum(manifest, null).length).toBe(1);
    });
  });
});
