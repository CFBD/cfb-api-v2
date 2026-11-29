const mockPrimaryAny = jest.fn();
const mockPrimarySelectFrom = jest.fn();
const mockPrimaryTask = jest.fn();
const mockPrimaryWith = jest.fn();
const mockReplicaAny = jest.fn();
const mockReplicaSelectFrom = jest.fn();
const mockReplicaTask = jest.fn();
const mockReplicaWith = jest.fn();

jest.mock('../../config/redis', () => ({
  ...jest.requireActual('../../config/redis'),
  getRedisClient: jest.fn().mockResolvedValue(null),
}));

jest.mock('../../config/database', () => ({
  db: {
    any: mockPrimaryAny,
    task: mockPrimaryTask,
  },
  kdb: {
    selectFrom: mockPrimarySelectFrom,
    with: mockPrimaryWith,
  },
  replicaDb: {
    any: mockReplicaAny,
    task: mockReplicaTask,
  },
  replicaKdb: {
    selectFrom: mockReplicaSelectFrom,
    with: mockReplicaWith,
  },
}));

import {
  getAdvancedGameStats,
  getAdvancedStats,
  getPlayerGameSuccessRates,
  getPlayerSeasonStats,
  getPlayerSeasonSuccessRates,
} from './service';
import { DivisionClassification } from '../enums';

const createQueryBuilder = (): Record<string, jest.Mock> => {
  const builder: Record<string, jest.Mock> = {};
  const chainMethods = [
    'distinct',
    'groupBy',
    'having',
    'innerJoin',
    'leftJoin',
    'orderBy',
    'select',
    'selectFrom',
    'union',
    'where',
  ];

  for (const method of chainMethods) {
    builder[method] = jest.fn().mockReturnValue(builder);
  }

  builder.execute = jest.fn().mockResolvedValue([]);
  return builder;
};

describe('stats replica routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockPrimarySelectFrom.mockReturnValue(createQueryBuilder());
    mockPrimaryWith.mockReturnValue(createQueryBuilder());
    mockReplicaSelectFrom.mockReturnValue(createQueryBuilder());
    mockReplicaWith.mockReturnValue(createQueryBuilder());
    mockReplicaAny.mockResolvedValue([]);
  });

  test('routes /stats/player/season through the replica', async () => {
    await getPlayerSeasonStats(2025);

    expect(mockReplicaSelectFrom).toHaveBeenCalledWith('game');
    expect(mockPrimarySelectFrom).not.toHaveBeenCalled();
  });

  test('routes /stats/player/success/game through the replica', async () => {
    await getPlayerGameSuccessRates(2025, 1);

    expect(mockReplicaWith).toHaveBeenCalledWith(
      'creditedPlayerPlays',
      expect.any(Function),
    );
    expect(mockPrimaryWith).not.toHaveBeenCalled();
  });

  test('routes every /stats/season/advanced query through the replica', async () => {
    await getAdvancedStats(2025);

    expect(mockReplicaSelectFrom).toHaveBeenCalledWith('gameHavocStats');
    expect(mockReplicaAny).toHaveBeenCalledTimes(3);
    expect(mockReplicaTask).not.toHaveBeenCalled();
    expect(mockPrimarySelectFrom).not.toHaveBeenCalled();
    expect(mockPrimaryAny).not.toHaveBeenCalled();
    expect(mockPrimaryTask).not.toHaveBeenCalled();
  });

  test('shares equivalent whole-season reads until one minute after completion', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(100_000);
    try {
      const first = getAdvancedStats(2026);
      const second = getAdvancedStats(
        2026,
        undefined,
        false,
        undefined,
        undefined,
        DivisionClassification.FBS,
      );
      expect(second).toBe(first);
      clock.mockReturnValue(130_000);
      await first;
      clock.mockReturnValue(189_999);
      await getAdvancedStats(2026);
      expect(mockReplicaAny).toHaveBeenCalledTimes(3);
      clock.mockReturnValue(190_000);
      await getAdvancedStats(2026);
      expect(mockReplicaAny).toHaveBeenCalledTimes(6);
    } finally {
      clock.mockRestore();
    }
  });

  test('keeps classification, garbage time, team, and week scopes distinct', async () => {
    await getAdvancedStats(2024);
    await getAdvancedStats(2024, undefined, true);
    await getAdvancedStats(
      2024,
      undefined,
      false,
      undefined,
      undefined,
      DivisionClassification.FCS,
    );
    await getAdvancedStats(2024, 'Michigan');
    await getAdvancedStats(2024, undefined, false, 1, 3);
    expect(mockReplicaAny).toHaveBeenCalledTimes(15);
  });

  test('retries a failed whole-season calculation', async () => {
    mockReplicaAny.mockRejectedValueOnce(new Error('query failed'));
    await expect(getAdvancedStats(2023)).rejects.toThrow('query failed');
    await expect(getAdvancedStats(2023)).resolves.toEqual([]);
    expect(mockReplicaAny).toHaveBeenCalledTimes(6);
  });

  test('routes /stats/game/advanced through the replica', async () => {
    await getAdvancedGameStats(2025);

    expect(mockReplicaWith).toHaveBeenCalledWith('plays', expect.any(Function));
    expect(mockPrimaryWith).not.toHaveBeenCalled();
  });

  test('keeps /stats/player/success on the primary', async () => {
    await getPlayerSeasonSuccessRates(2025);

    expect(mockPrimaryWith).toHaveBeenCalledWith(
      'creditedPlayerPlays',
      expect.any(Function),
    );
    expect(mockReplicaWith).not.toHaveBeenCalled();
  });
});
