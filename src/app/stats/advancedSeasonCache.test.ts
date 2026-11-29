import { AdvancedSeasonRefreshPending } from '../../globals';
import { deferred, fakeRedis } from '../../test/cacheRedis';
import { DivisionClassification } from '../enums';
import fixture from '../teams/fixtures/team-season-snapshots/advanced-mapping.json';
import { createAdvancedSeasonCache } from './advancedSeasonCache';
import { AdvancedSeasonStat } from './types';

const scope = [2025, DivisionClassification.FBS, false] as const;
const key = 'cfb-api:v1:advanced-season:{2025:fbs:false}';
const stats = [fixture.expected];
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('shares a slow cold miss between workers and preserves the original expiry on a shared hit', async () => {
  const { client } = fakeRedis();
  const worker = () => createAdvancedSeasonCache(async () => client);
  const first = worker();
  const second = worker();
  const late = worker();
  const calculation = deferred<AdvancedSeasonStat[]>();
  const load = jest.fn(() => calculation.promise);
  const owner = first(...scope, load);
  const follower = second(...scope, load);
  await jest.advanceTimersByTimeAsync(18_000);
  expect(load).toHaveBeenCalledTimes(1);
  calculation.resolve(stats);
  await expect(owner).resolves.toEqual(stats);
  await jest.advanceTimersByTimeAsync(250);
  await expect(follower).resolves.toEqual(stats);
  await jest.advanceTimersByTimeAsync(59_749);
  await expect(late(...scope, load)).resolves.toEqual(stats);
  expect(load).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  await late(...scope, load);
  expect(load).toHaveBeenCalledTimes(2);
});

it('keeps concurrent callers and successful results in memory when Redis hangs', async () => {
  const { client } = fakeRedis();
  jest
    .mocked(client.get)
    .mockImplementation(() => new Promise(() => undefined));
  const worker = createAdvancedSeasonCache(async () => client);
  const load = jest.fn(async () => stats);
  const first = worker(...scope, load);
  expect(worker(...scope, load)).toBe(first);
  await jest.advanceTimersByTimeAsync(251);
  await expect(first).resolves.toEqual(stats);
  await expect(worker(...scope, load)).resolves.toEqual(stats);
  expect(load).toHaveBeenCalledTimes(1);
  expect(client.get).toHaveBeenCalledTimes(1);
});

it('serves the local result after a failed Redis publish', async () => {
  const { client } = fakeRedis();
  jest.mocked(client.eval).mockRejectedValueOnce(new Error('Redis offline'));
  const worker = createAdvancedSeasonCache(async () => client);
  const load = jest.fn(async () => stats);
  await expect(worker(...scope, load)).resolves.toEqual(stats);
  await expect(worker(...scope, load)).resolves.toEqual(stats);
  expect(load).toHaveBeenCalledTimes(1);
});

it('releases the lease on a database failure and repairs a malformed entry', async () => {
  const { client, entries } = fakeRedis();
  entries.set(key, { value: '{', expires: Date.now() + 60_000 });
  const first = createAdvancedSeasonCache(async () => client);
  const second = createAdvancedSeasonCache(async () => client);
  await expect(
    first(...scope, async () => {
      throw new Error('replica error');
    }),
  ).rejects.toThrow('replica error');
  await expect(second(...scope, async () => stats)).resolves.toEqual(stats);
  const load = jest.fn(async () => []);
  await expect(first(...scope, load)).resolves.toEqual(stats);
  expect(load).not.toHaveBeenCalled();
});

it('times out followers without starting duplicate work and fences late owners', async () => {
  const { client } = fakeRedis();
  const first = createAdvancedSeasonCache(async () => client);
  const second = createAdvancedSeasonCache(async () => client);
  const slow = deferred<AdvancedSeasonStat[]>();
  const owner = first(...scope, () => slow.promise);
  await jest.advanceTimersByTimeAsync(1);
  const load = jest.fn(async () => stats);
  const follower = expect(second(...scope, load)).rejects.toBeInstanceOf(
    AdvancedSeasonRefreshPending,
  );
  await jest.advanceTimersByTimeAsync(30_000);
  await follower;
  expect(load).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(60_000);
  await expect(second(...scope, load)).resolves.toEqual(stats);
  slow.resolve([]);
  await expect(owner).resolves.toEqual(stats);
  await expect(first(...scope, load)).resolves.toEqual(stats);
  const third = createAdvancedSeasonCache(async () => client);
  await expect(third(...scope, load)).resolves.toEqual(stats);
  expect(load).toHaveBeenCalledTimes(1);
});
