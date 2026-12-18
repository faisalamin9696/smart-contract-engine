import { FailoverRpc } from '../../src/chain/rpc';

/**
 * Head admission control (SEC-N02/N03): the claimed head anchors the quorum
 * window, so a peer that inflates it pushes every real height into the
 * deep-history exemption and silently disables cross-checking. These tests pin
 * the three defences:
 *
 *   1. shape   — a well-formed claim only (integer, sane bounds), and a bad one
 *                penalises the serving endpoint and fails over (not: thrown
 *                after markSuccess with no penalty);
 *   2. growth  — a claim may not jump faster than the chain can produce blocks
 *                since the last accepted head;
 *   3. corroboration — a first observation or an implausible jump needs a second
 *                endpoint's opinion; the conservative value wins, agreement of
 *                two endpoints rescues a clock-step, and nobody corroborating
 *                means the claim is refused (fail closed).
 *
 * Quorum depth is on (50) so admission control engages; selection is sticky so
 * the primary endpoint is deterministic (first key), matching rpcQuorum.test.ts.
 * An injected clock keeps the growth bound exact.
 */

/** A number becomes a well-formed head payload; an object is returned raw; an Error is thrown. */
type HeadAnswer = number | object | Error | null;

function rpcFor(
  heads: Record<string, HeadAnswer>,
  opts: { now?: () => number; quorumDepth?: number } = {},
): { rpc: FailoverRpc; calls: Record<string, number>; set: (url: string, answer: HeadAnswer) => void } {
  const calls: Record<string, number> = {};
  const answers: Record<string, HeadAnswer> = { ...heads };
  const rpc = new FailoverRpc(Object.keys(heads), {
    quorumDepth: opts.quorumDepth ?? 50,
    timeoutMs: 1_000,
    cooldownMs: 30_000,
    strategy: 'sticky',
    now: opts.now,
    clientFactory: (url) => ({
      call: async (_api: string, method: string): Promise<unknown> => {
        if (method !== 'get_dynamic_global_properties') throw new Error(`unexpected method ${method}`);
        calls[url] = (calls[url] ?? 0) + 1;
        const answer = answers[url];
        if (answer instanceof Error) throw answer;
        return typeof answer === 'number' ? { head_block_number: answer, time: '2026-12-01T00:00:00' } : answer;
      },
    }),
  });
  return { rpc, calls, set: (url, answer) => (answers[url] = answer) };
}

describe('head shape validation (SEC-N02)', () => {
  it.each([
    ['non-numeric', { head_block_number: '1000' }],
    ['fractional', { head_block_number: 1000.5 }],
    ['zero', { head_block_number: 0 }],
    ['negative', { head_block_number: -5 }],
    ['beyond the sanity bound', { head_block_number: 3_000_000_000 }],
    ['non-object payload', null],
    ['missing field', { time: '2026-12-01T00:00:00' }],
  ])('rejects a %s claim and fails over instead of adopting it', async (_label, payload) => {
    const { rpc, calls } = rpcFor({ a: payload as HeadAnswer, b: 1000 });

    const head = await rpc.getHead();

    // The malformed primary was penalised; the next candidate answered.
    expect(head.height).toBe(1000);
    expect(calls.a).toBeGreaterThanOrEqual(1);
    const primary = rpc.endpointsSnapshot.find((e) => e.url === 'a');
    expect(primary?.failures).toBeGreaterThanOrEqual(1);
    expect(primary?.coolingDown).toBe(true);
  });

  it('wraps total malformed failure as RPC_UNAVAILABLE (nothing adoptable)', async () => {
    const { rpc } = rpcFor({ a: { head_block_number: 'x' }, b: null });

    await expect(rpc.getHead()).rejects.toMatchObject({ code: 'RPC_UNAVAILABLE' });
  });
});

describe('head admission: first observation (SEC-N02 startup window)', () => {
  it('takes the lower claim when the primary inflates its first answer', async () => {
    const { rpc } = rpcFor({ a: 5_000_000, b: 1000 });

    const head = await rpc.getHead();

    expect(head.height).toBe(1000); // conservative value anchors the quorum window
    expect(rpc.endpointsSnapshot.find((e) => e.url === 'a')).toMatchObject({ failures: 0 }); // no penalty yet
  });

  it('takes the lower claim when the witness inflates instead', async () => {
    const { rpc } = rpcFor({ a: 1000, b: 5_000_000 });

    const head = await rpc.getHead();

    expect(head.height).toBe(1000);
  });

  it('accepts the primary alone when the only witness is unreachable', async () => {
    // Transport failure is silence, not testimony: no penalty for the primary,
    // and the next honest poll re-baselines anyway (quorum needs 2 live endpoints).
    const { rpc } = rpcFor({ a: 1000, b: new Error('ECONNREFUSED') });

    const head = await rpc.getHead();

    expect(head.height).toBe(1000);
    expect(rpc.endpointsSnapshot.find((e) => e.url === 'a')).toMatchObject({ failures: 0 });
  });
});

describe('head admission: growth bound (SEC-N02 sustained inflation)', () => {
  it('accepts ordinary growth within elapsed/3s + slack', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const { rpc, set } = rpcFor({ a: 1000, b: 1000 }, { now: () => t });

    expect((await rpc.getHead()).height).toBe(1000);
    t += 30_000; // 10 blocks of elapsed chain (well inside 10 + 120 slack)
    set('a', 1010);
    expect((await rpc.getHead()).height).toBe(1010);
    expect(rpc.endpointsSnapshot.every((e) => e.failures === 0)).toBe(true);
  });

  it('accepts a decreasing claim (a lagging endpoint only widens the window)', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const { rpc, set } = rpcFor({ a: 1000, b: 1000 }, { now: () => t });

    expect((await rpc.getHead()).height).toBe(1000);
    t += 3_000;
    set('a', 980); // a node that is behind — safe direction, no corroboration needed
    expect((await rpc.getHead()).height).toBe(980);
  });

  it('refuses a jump no endpoint can justify (fail closed, both rotated out)', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const { rpc, set } = rpcFor({ a: 1000, b: 1000 }, { now: () => t });
    await rpc.getHead(); // baseline 1000
    t += 3_000;

    // Both endpoints jump far beyond plausible growth AND disagree with each
    // other — no corroboration, no agreement: neither claim may be adopted.
    set('a', 1_000_000);
    set('b', 2_000_000);

    await expect(rpc.getHead()).rejects.toMatchObject({ code: 'RPC_UNAVAILABLE' });
    expect(rpc.endpointsSnapshot.every((e) => e.failures >= 1)).toBe(true);
  });

  it('recovers on the next honest poll after refusing a lying claim', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const { rpc, set } = rpcFor({ a: 1000, b: 1000 }, { now: () => t });
    await rpc.getHead(); // baseline 1000
    t += 3_000;
    set('a', 1_000_000);
    set('b', 2_000_000);
    await expect(rpc.getHead()).rejects.toMatchObject({ code: 'RPC_UNAVAILABLE' });

    // Both coolings expire with the clock (orderFrom also falls back to the
    // full list when everything is cooling), the endpoints answer honestly and
    // the baseline is intact: the refusal is not a permanent wedge.
    t += 120_000;
    set('a', 1001);
    set('b', 1001);
    expect((await rpc.getHead()).height).toBe(1001);
  });

  it('rescues a jump both endpoints independently agree on (clock-step recovery)', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const { rpc, set } = rpcFor({ a: 1000, b: 1000 }, { now: () => t });
    await rpc.getHead(); // baseline 1000
    t += 3_000; // allowed ≈ 1000 + 1 + 120 — the jump below is far beyond it

    set('a', 50_000);
    set('b', 50_003); // two independent endpoints, 3 blocks apart = agreement

    expect((await rpc.getHead()).height).toBe(50_000);
    expect(rpc.endpointsSnapshot.every((e) => e.failures === 0)).toBe(true);
  });

  it('penalises a primary whose claim was corrected by a witness inside the bound', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const { rpc, set } = rpcFor({ a: 1000, b: 1000 }, { now: () => t });
    await rpc.getHead(); // baseline 1000
    t += 3_000;

    set('a', 900_000); // implausible jump
    set('b', 1010); // witness sits inside the growth bound

    expect((await rpc.getHead()).height).toBe(1010); // conservative value wins
    expect(rpc.endpointsSnapshot.find((e) => e.url === 'a')).toMatchObject({ failures: 1, coolingDown: true });
    expect(rpc.endpointsSnapshot.find((e) => e.url === 'b')).toMatchObject({ failures: 0 });
  });

  it('penalises a witness that reaches but answers with a malformed head', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const { rpc, set } = rpcFor({ a: 1000, b: 1000 }, { now: () => t });
    await rpc.getHead(); // baseline 1000
    t += 3_000;

    set('a', 900_000); // implausible jump → seeks corroboration
    set('b', { head_block_number: 'garbage' }); // bad testimony

    await expect(rpc.getHead()).rejects.toMatchObject({ code: 'RPC_UNAVAILABLE' });
    // a: refused claim (1). b: bad testimony (1) + malformed primary answer (1).
    expect(rpc.endpointsSnapshot.find((e) => e.url === 'a')).toMatchObject({ failures: 1 });
    expect(rpc.endpointsSnapshot.find((e) => e.url === 'b')?.failures).toBeGreaterThanOrEqual(1);
  });
});

describe('head admission: quorum disengaged (SEC-N02 scope)', () => {
  it('skips admission control when quorum depth is 0 (head anchors no window)', async () => {
    const { rpc } = rpcFor({ a: 999_999_999, b: 1 }, { quorumDepth: 0 });

    expect((await rpc.getHead()).height).toBe(999_999_999);
    expect(rpc.endpointsSnapshot.every((e) => e.failures === 0)).toBe(true);
  });

  it('skips corroboration with a single endpoint (nothing to ask)', async () => {
    const { rpc } = rpcFor({ a: 1000 });

    expect((await rpc.getHead()).height).toBe(1000);
    expect(rpc.endpointsSnapshot[0]).toMatchObject({ failures: 0 });
  });
});
