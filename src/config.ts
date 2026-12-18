import dotenv from 'dotenv';

import type { RpcScheduleWindow, RpcStrategy } from './chain/rpc';

dotenv.config();

/**
 * Central, immutable runtime configuration.
 *
 * Every value that can influence consensus-relevant behaviour is parsed here once so
 * that downstream modules never touch `process.env` directly (which keeps execution
 * deterministic and the code testable).
 */
export interface Config {
  readonly rpcEndpoints: string[];
  /**
   * Endpoint selection policy (STEEM_RPC_STRATEGY): `rotate` (default) divides
   * steady-state load round-robin across healthy endpoints; `sticky` pins to the
   * last endpoint that answered. Automatic failover (cooldown + backoff + walk the
   * remaining candidates) applies in both modes.
   */
  readonly rpcStrategy: RpcStrategy;
  /**
   * Time windows (STEEM_RPC_SCHEDULE) pinning all load to one endpoint — e.g. give
   * one node the busy hours. Empty = no pinning. A pinned endpoint that is failing
   * falls back to the regular policy until its cooldown expires.
   */
  readonly rpcSchedule: readonly RpcScheduleWindow[];
  readonly blockPollIntervalMs: number;
  readonly undoBufferDepth: number;
  readonly opId: string;
  readonly startBlockHeight: number | null;
  readonly databaseUrl: string | null;
  /**
   * Which state store to use.
   *  - `auto`     → postgres when DATABASE_URL is set, otherwise memory (dev/demo only)
   *  - `postgres` → require DATABASE_URL and a reachable server; refuse to start otherwise
   *  - `memory`   → explicit in-process store (tests/demo; state is lost on restart)
   */
  readonly storage: StorageMode;
  readonly port: number;
  readonly wsPort: number;
  readonly graphqlPath: string;
  readonly restEnabled: boolean;
  readonly graphqlEnabled: boolean;
  readonly sandboxProvider: 'auto' | 'isolated-vm' | 'node-vm';
  readonly sandboxTimeoutMs: number;
  readonly sandboxMemoryLimitMb: number;
  readonly failOnDeepFork: boolean;
  readonly logLevel: LogLevel;
  /**
   * Cross-endpoint block verification window: blocks within this many heights of the
   * known head are fetched from a second RPC endpoint and compared byte-for-byte
   * (fingerprint) before being applied. 0 disables quorum verification; when only one
   * endpoint is configured it is skipped (nothing to compare against).
   */
  readonly quorumVerifyDepth: number;
  /** Per-IP HTTP request budget (requests/minute, token bucket). 0 disables the limiter. */
  readonly rateLimitRpm: number;
  /**
   * How many reverse-proxy hops sit in front of the HTTP server. Express uses this to
   * recover the real client IP from X-Forwarded-For; `1` (default) is correct behind a
   * single proxy (Traefik/Dokploy) and irrelevant when the engine is directly exposed
   * (no header → socket address). Unlike `trust proxy: true` this cannot be spoofed by
   * a client prepending its own X-Forwarded-For values.
   */
  readonly trustProxyHops: number;
  /** Hard cap on simultaneous WebSocket connections. */
  readonly wsMaxClients: number;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type StorageMode = 'auto' | 'postgres' | 'memory';

const STORAGE_MODES: StorageMode[] = ['auto', 'postgres', 'memory'];

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  // Whole-value parse only: `Number('12abc')` is NaN, while the old
  // `parseInt('12abc')` silently accepted 12 (and `parseInt('12.5')` chopped
  // the fraction) — a typo must fail loudly, not half-apply (SEC-N08).
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`Invalid integer for ${name}: ${raw.slice(0, 64)}`);
  }
  return value;
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  // Unknown spellings used to fall through to `false` — a typo in
  // FAIL_ON_DEEP_FORK=flase silently disabled the guard (SEC-N08).
  const value = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(
    `Invalid boolean for ${name}: ${raw.slice(0, 64)} (expected true|false, 1|0, yes|no, on|off)`,
  );
}

function list(env: NodeJS.ProcessEnv, name: string, fallback: string[]): string[] {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) throw new Error(`${name} must contain at least one endpoint`);
  // Validate every entry and drop duplicates: a list like `a,a,a` used to pass
  // the `endpoints.length >= 2` quorum gate while being a SINGLE node — fake
  // quorum where one peer corroborates itself (SEC-N05).
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new Error(`${name} contains an invalid URL: ${item.slice(0, 120)}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`${name} entry must be http(s): ${item.slice(0, 120)}`);
    }
    if (url.username !== '' || url.password !== '') {
      // Never echo credentials back — show only where the entry pointed.
      throw new Error(`${name} entry must not embed credentials: ${url.origin}`);
    }
    // Canonical key so `https://a` and `https://a/` cannot pose as two endpoints.
    const key = url.toString().replace(/\/+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

// Verified reachable 2026-11-28 (appbase JSON-RPC `call`, heads within one block of
// each other). Load is divided round-robin across this list (STEEM_RPC_STRATEGY),
// failing endpoints drop out with cooldown/backoff automatically, and
// STEEM_RPC_SCHEDULE can pin a UTC time window to one of them.
const DEFAULT_ENDPOINTS = [
  'https://api.steemit.com',
  'https://api.justyy.com',
  'https://api.moecki.online',
  'https://steemd.steemworld.org',
];

const LOG_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];

/** `STEEM_RPC_STRATEGY` — endpoint selection policy (default: rotate). */
function rpcStrategy(raw: string | undefined): RpcStrategy {
  if (raw === undefined || raw.trim() === '') return 'rotate';
  const value = raw.trim();
  if (value === 'rotate' || value === 'sticky') return value;
  throw new Error(`Invalid STEEM_RPC_STRATEGY: ${raw} (expected rotate | sticky)`);
}

/**
 * `STEEM_RPC_SCHEDULE` → time windows pinning all load to one endpoint.
 *
 * Format: `HH:MM-HH:MM=<url>[,HH:MM-HH:MM=<url>…]`, minutes are UTC, the end is
 * exclusive, and `00:00` AS THE END means midnight (so `22:00-00:00` runs to
 * midnight and `00:00-00:00` covers the whole day); an end earlier than the start
 * wraps past midnight (`23:00-01:00`). With overlapping windows the FIRST match
 * wins. Every URL must appear in the endpoint list — a pin to an endpoint that is
 * not configured can never be honoured, so that is a startup error rather than a
 * silently ignored window.
 */
function rpcSchedule(endpoints: string[], raw: string | undefined): RpcScheduleWindow[] {
  if (raw === undefined || raw.trim() === '') return [];
  const windows: RpcScheduleWindow[] = [];
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})=(\S+)$/.exec(entry);
    if (!m) {
      throw new Error(
        `Invalid STEEM_RPC_SCHEDULE entry: ${entry} (expected HH:MM-HH:MM=<url>, e.g. 00:00-06:00=https://api.steemit.com)`,
      );
    }
    const [startH, startM, endH, endM] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    const url = m[5];
    if (startM > 59 || endM > 59 || startH > 23 || endH > 24 || (endH === 24 && endM > 0)) {
      throw new Error(`Invalid STEEM_RPC_SCHEDULE time in: ${entry} (hours 00-23, minutes 00-59; 24:00 only as end)`);
    }
    const startMin = startH * 60 + startM;
    // `-00:00` means "until midnight" (a 1440-minute end), not an empty window at 0.
    const endRaw = endH * 60 + endM;
    const endMin = endRaw === 0 ? 1440 : endRaw;
    if (startMin === endMin) {
      throw new Error(`Invalid STEEM_RPC_SCHEDULE window: ${entry} (start equals end — empty window)`);
    }
    if (!endpoints.includes(url)) {
      throw new Error(
        `STEEM_RPC_SCHEDULE pins ${url} which is not in STEEM_RPC_ENDPOINTS (configured: ${endpoints.join(', ')})`,
      );
    }
    windows.push({ startMin, endMin, url });
  }
  return windows;
}

/**
 * Strips one matching pair of surrounding quotes and surrounding whitespace.
 * `DATABASE_URL='postgresql://…'` is a very common Environment-tab paste; the quotes
 * must never become part of the value. Returns null when nothing of value remains.
 */
function unquote(raw: string): string | null {
  let value = raw.trim();
  if (
    value.length >= 2 &&
    ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value === '' ? null : value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const provider = (env.SANDBOX_PROVIDER ?? 'auto') as Config['sandboxProvider'];
  if (!['auto', 'isolated-vm', 'node-vm'].includes(provider)) {
    throw new Error(`Invalid SANDBOX_PROVIDER: ${provider}`);
  }
  const level = (env.LOG_LEVEL ?? 'info') as LogLevel;
  if (!LOG_LEVELS.includes(level)) throw new Error(`Invalid LOG_LEVEL: ${level}`);

  const storage = (env.STORAGE ?? 'auto') as StorageMode;
  if (!STORAGE_MODES.includes(storage)) {
    throw new Error(`Invalid STORAGE: ${storage} (expected ${STORAGE_MODES.join(' | ')})`);
  }

  // Present-but-empty values are Environment-tab mistakes: a blank or whitespace-only
  // value slips past Compose's `${VAR:?}` check (which only rejects unset/empty strings
  // in some positions) and would otherwise silently fall back to in-memory state.
  const databaseUrl = env.DATABASE_URL === undefined ? null : unquote(env.DATABASE_URL);
  if (env.DATABASE_URL !== undefined && databaseUrl === null) {
    throw new Error(
      env.DATABASE_URL.trim() === ''
        ? 'DATABASE_URL is set but contains only whitespace — fix the value (it must be the full postgresql://… URL)'
        : 'DATABASE_URL contains no value once quotes are removed — paste the full postgresql://… URL',
    );
  }

  const pollMs = int(env, 'BLOCK_POLL_INTERVAL_MS', 3000, 1);
  if (pollMs < 1000) {
    // Steem produces one block every 3s; hammering public RPC endpoints is abusive.
    throw new Error('BLOCK_POLL_INTERVAL_MS must be >= 1000');
  }

  const rpcEndpoints = list(env, 'STEEM_RPC_ENDPOINTS', DEFAULT_ENDPOINTS);

  return Object.freeze({
    rpcEndpoints,
    rpcStrategy: rpcStrategy(env.STEEM_RPC_STRATEGY),
    rpcSchedule: Object.freeze(rpcSchedule(rpcEndpoints, env.STEEM_RPC_SCHEDULE)),
    blockPollIntervalMs: pollMs,
    undoBufferDepth: int(env, 'UNDO_BUFFER_DEPTH', 30, 1),
    opId: env.SCE_OP_ID ?? 'sce-mainnet1',
    startBlockHeight: env.START_BLOCK_HEIGHT ? int(env, 'START_BLOCK_HEIGHT', 0, 1) : null,
    databaseUrl,
    storage,
    port: int(env, 'PORT', 4000, 1),
    wsPort: int(env, 'WS_PORT', 4001, 1),
    graphqlPath: env.GRAPHQL_PATH ?? '/graphql',
    restEnabled: bool(env, 'REST_ENABLED', true),
    graphqlEnabled: bool(env, 'GRAPHQL_ENABLED', true),
    sandboxProvider: provider,
    sandboxTimeoutMs: int(env, 'SANDBOX_TIMEOUT_MS', 1000, 1),
    sandboxMemoryLimitMb: int(env, 'SANDBOX_MEMORY_LIMIT_MB', 128, 16),
    failOnDeepFork: bool(env, 'FAIL_ON_DEEP_FORK', true),
    logLevel: level,
    quorumVerifyDepth: int(env, 'QUORUM_VERIFY_DEPTH', 50, 0),
    rateLimitRpm: int(env, 'RATE_LIMIT_RPM', 600, 0),
    trustProxyHops: int(env, 'TRUST_PROXY_HOPS', 1, 0),
    wsMaxClients: int(env, 'WS_MAX_CLIENTS', 500, 1),
  });
}
