import type { CacheRedis } from '../config/redis';

export const fakeRedis = () => {
  const entries = new Map<string, { value: string; expires: number }>();
  const get = (key: string) => {
    const entry = entries.get(key);
    return entry && entry.expires > Date.now() ? entry.value : null;
  };
  const client: CacheRedis = {
    get: jest.fn(async (key) => get(key)),
    set: jest.fn(async (key, value, options) => {
      if (get(key) !== null) return null;
      entries.set(key, { value, expires: Date.now() + options.PX });
      return 'OK';
    }),
    eval: jest.fn(async (script, { keys, arguments: args }) => {
      if (get(keys[0]) !== args[0]) return 0;
      if (script.includes('psetex'))
        entries.set(keys[1], {
          value: args[2],
          expires: Date.now() + Number(args[1]),
        });
      else entries.delete(keys[0]);
      return 1;
    }),
  };
  return { client, entries };
};
export const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
