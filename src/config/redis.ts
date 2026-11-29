import { createClient, RedisClientType } from 'redis';

export interface CacheRedis {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options: { NX: true; PX: number },
  ): Promise<string | null>;
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
}

export const publishCacheEntry =
  "if redis.call('get',KEYS[1]) == ARGV[1] then " +
  "redis.call('psetex',KEYS[2],ARGV[2],ARGV[3]); return 1 else return 0 end";
export const releaseCacheLock =
  "if redis.call('get',KEYS[1]) == ARGV[1] then " +
  "return redis.call('del',KEYS[1]) else return 0 end";

let client: RedisClientType | undefined;
let connection: Promise<RedisClientType | null> | undefined;

export const getRedisClient = async (): Promise<RedisClientType | null> => {
  const url = process.env.REDIS_URL?.trim();
  if (!url) {
    return null;
  }

  if (client?.isReady) {
    return client;
  }
  if (connection) {
    return connection;
  }

  client = createClient({
    url,
    password: process.env.REDIS_PASSWORD?.trim() || undefined,
  });
  client.on('error', () => {
    console.error('Redis client error.');
  });

  connection = client
    .connect()
    .then(() => client ?? null)
    .catch(() => {
      console.error('Redis connection unavailable; using database fallback.');
      client = undefined;
      connection = undefined;
      return null;
    });

  return connection;
};

export const closeRedisConnection = async (): Promise<void> => {
  if (client?.isOpen) await client.disconnect();
  client = undefined;
  connection = undefined;
};
