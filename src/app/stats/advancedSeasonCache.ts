import { randomUUID } from 'node:crypto';
import {
  CacheRedis,
  getRedisClient,
  publishCacheEntry,
  releaseCacheLock,
} from '../../config/redis';
import { AdvancedSeasonRefreshPending } from '../../globals';
import { DivisionClassification } from '../enums';
import { isSeasonAdvanced } from '../teams/seasonOverviewPayload';
import { AdvancedSeasonStat } from './types';

const ttlMs = 60_000;
const lockMs = 90_000;
const followerWaitMs = 30_000;
const maxLocalEntries = 8;

interface Entry {
  key: string;
  expiresAt: number;
  stats: AdvancedSeasonStat[];
}

// An unavailable or reconnecting Redis must not stall the local fallback.
async function tryRedis<T>(operation: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 250);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function validRows(
  value: unknown,
  year: number,
): value is AdvancedSeasonStat[] {
  return (
    Array.isArray(value) &&
    value.every(
      (row: unknown) =>
        typeof row === 'object' &&
        row !== null &&
        'team' in row &&
        typeof row.team === 'string' &&
        isSeasonAdvanced(row, year, row.team),
    )
  );
}

function parseEntry(
  raw: string | null,
  key: string,
  year: number,
): Entry | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    const now = Date.now();
    if (
      typeof value === 'object' &&
      value !== null &&
      'key' in value &&
      value.key === key &&
      'expiresAt' in value &&
      typeof value.expiresAt === 'number' &&
      value.expiresAt > now &&
      value.expiresAt <= now + ttlMs &&
      'stats' in value &&
      validRows(value.stats, year)
    ) {
      return { key, expiresAt: value.expiresAt, stats: value.stats };
    }
  } catch {
    // Truncated or incompatible values can be replaced by the next owner.
  }
  return null;
}

async function sharedSeason(
  redis: CacheRedis | null | undefined,
  key: string,
  year: number,
  load: () => Promise<AdvancedSeasonStat[]>,
): Promise<Entry> {
  const calculate = async () => {
    const stats = await load();
    return { key, stats, expiresAt: Date.now() + ttlMs };
  };
  if (!redis) return calculate();

  const lock = key + ':lock';
  const token = randomUUID();
  const deadline = Date.now() + followerWaitMs;
  do {
    const raw = await tryRedis(redis.get(key));
    if (raw === undefined) return calculate();
    const hit = parseEntry(raw, key, year);
    if (hit) return hit;

    const acquired = await tryRedis(
      redis.set(lock, token, { NX: true, PX: lockMs }),
    );
    if (acquired === undefined) return calculate();
    if (acquired === 'OK') {
      try {
        // Another worker may have published between GET and SET NX.
        const latest = await tryRedis(redis.get(key));
        const published = parseEntry(latest ?? null, key, year);
        if (published) return published;
        const entry = await calculate();
        const written = await tryRedis(
          redis.eval(publishCacheEntry, {
            keys: [lock, key],
            arguments: [token, String(ttlMs), JSON.stringify(entry)],
          }),
        );
        if (written === 0) {
          // The lease expired during the calculation. Prefer its successor's
          // result and keep the superseded calculation out of local memory.
          const current = await tryRedis(redis.get(key));
          return (
            parseEntry(current ?? null, key, year) ?? { ...entry, expiresAt: 0 }
          );
        }
        return entry;
      } finally {
        await tryRedis(
          redis.eval(releaseCacheLock, { keys: [lock], arguments: [token] }),
        );
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new AdvancedSeasonRefreshPending();
}

export function createAdvancedSeasonCache(
  connect: () => Promise<CacheRedis | null> = getRedisClient,
) {
  const local = new Map<string, Entry>();
  const pending = new Map<string, Promise<AdvancedSeasonStat[]>>();
  return (
    year: number,
    classification: DivisionClassification,
    excludeGarbageTime: boolean,
    load: () => Promise<AdvancedSeasonStat[]>,
  ): Promise<AdvancedSeasonStat[]> => {
    const key = `cfb-api:v1:advanced-season:{${year}:${classification}:${excludeGarbageTime}}`;
    const cached = local.get(key);
    if (cached && cached.expiresAt > Date.now())
      return Promise.resolve(cached.stats);
    local.delete(key);
    const active = pending.get(key);
    if (active) return active;

    const request = tryRedis(connect())
      .then((redis) => sharedSeason(redis, key, year, load))
      .then((entry) => {
        if (entry.expiresAt <= Date.now()) return entry.stats;
        if (local.size >= maxLocalEntries) {
          const oldest = local.keys().next();
          if (!oldest.done) local.delete(oldest.value);
        }
        local.set(key, entry);
        return entry.stats;
      })
      .finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}
