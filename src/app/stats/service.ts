import { HIDDEN_GAME_STATUSES } from '../../globals';
import { ValidateError } from 'tsoa';
import { kdb, replicaDb, replicaKdb } from '../../config/database';
import { DivisionClassification, SeasonType } from '../enums';
import {
  AdvancedGameStat,
  AdvancedSeasonStat,
  GameHavocStats,
  PlayerGameSuccessRate,
  PlayerSeasonSuccessRate,
  PlayerSuccessRateSplit,
  PlayerStat,
  TeamStat,
} from './types';
import { QueryCreator, sql } from 'kysely';
import { createAdvancedSeasonCache } from './advancedSeasonCache';

import type { DB } from '../../config/types/db';

const PASSING_PLAY_STAT_TYPE_IDS = [1, 4, 20];
const RUSHING_PLAY_STAT_TYPE_IDS = [7];
const SACK_TAKEN_PLAY_STAT_TYPE_ID = 11;
const SACK_PLAY_TYPE_IDS = [7];
const PLAYER_SUCCESS_PLAY_STAT_TYPE_IDS = [
  ...PASSING_PLAY_STAT_TYPE_IDS,
  ...RUSHING_PLAY_STAT_TYPE_IDS,
  SACK_TAKEN_PLAY_STAT_TYPE_ID,
];

// One athlete's credited plays, joined straight after play. Without this
// bound the planner can read every play in history before probing play_stat,
// and with this many joins it keeps them roughly in written order.
const creditedPlays = (eb: QueryCreator<DB>, playerId: number) =>
  eb
    .selectFrom('playStat')
    .select('playId')
    .distinct()
    .where('athleteId', '=', playerId.toString())
    .where('statTypeId', 'in', PLAYER_SUCCESS_PLAY_STAT_TYPE_IDS)
    .as('playerPlays');

type NumericResult = number | string | null;

type PlayerSuccessRateAggregateRow = {
  season: number;
  seasonType?: PlayerGameSuccessRate['seasonType'];
  week?: number;
  gameId?: number;
  id: string;
  name: string;
  position: string;
  team: string;
  conference: string;
  opponent?: string;
  passingPlays: NumericResult;
  passingSuccesses: NumericResult;
  passingSuccessRate: NumericResult;
  rushingPlays: NumericResult;
  rushingSuccesses: NumericResult;
  rushingSuccessRate: NumericResult;
};

const playerSuccessSplitExpression = sql<string | null>`
  CASE
    WHEN EXISTS (
      SELECT 1
      FROM play_stat sack_ps
      WHERE sack_ps.play_id = ps.play_id
        AND sack_ps.athlete_id = ps.athlete_id
        AND sack_ps.stat_type_id = ${SACK_TAKEN_PLAY_STAT_TYPE_ID}
    )
      OR p.play_type_id IN (${sql.join(SACK_PLAY_TYPE_IDS)})
      OR LOWER(pt.text) LIKE '%sack%'
      OR LOWER(COALESCE(pt.abbreviation, '')) LIKE '%sack%'
      THEN 'passing'
    WHEN ps.stat_type_id IN (${sql.join(PASSING_PLAY_STAT_TYPE_IDS)})
      THEN 'passing'
    WHEN ps.stat_type_id IN (${sql.join(RUSHING_PLAY_STAT_TYPE_IDS)})
      THEN 'rushing'
    ELSE NULL
  END
`;

const passingPlaysSql = sql<number>`
  COUNT(*) FILTER (WHERE split = 'passing')
`;
const passingSuccessesSql = sql<number>`
  COUNT(*) FILTER (WHERE split = 'passing' AND success = true)
`;
const passingSuccessRateSql = sql<number | null>`
  CAST(
    COUNT(*) FILTER (WHERE split = 'passing' AND success = true) AS NUMERIC
  ) / NULLIF(COUNT(*) FILTER (WHERE split = 'passing'), 0)
`;
const rushingPlaysSql = sql<number>`
  COUNT(*) FILTER (WHERE split = 'rushing')
`;
const rushingSuccessesSql = sql<number>`
  COUNT(*) FILTER (WHERE split = 'rushing' AND success = true)
`;
const rushingSuccessRateSql = sql<number | null>`
  CAST(
    COUNT(*) FILTER (WHERE split = 'rushing' AND success = true) AS NUMERIC
  ) / NULLIF(COUNT(*) FILTER (WHERE split = 'rushing'), 0)
`;

const toPlayerSuccessNumber = (value: NumericResult): number =>
  value === null ? 0 : Number(value);

const roundSuccessRate = (value: NumericResult): number | null => {
  if (value === null) {
    return null;
  }

  return Math.round(Number(value) * 1000) / 1000;
};

const mapPlayerSuccessRateSplit = (
  plays: NumericResult,
  successes: NumericResult,
  successRate: NumericResult,
): PlayerSuccessRateSplit => ({
  plays: toPlayerSuccessNumber(plays),
  successes: toPlayerSuccessNumber(successes),
  successRate: roundSuccessRate(successRate),
});

export const getPlayerSeasonStats = async (
  year: number,
  conference?: string,
  team?: string,
  startWeek?: number,
  endWeek?: number,
  seasonType?: SeasonType,
  category?: string,
  playerId?: number,
): Promise<PlayerStat[]> => {
  let scope = replicaKdb
    .selectFrom('game')
    .where('game.status', 'not in', HIDDEN_GAME_STATUSES)
    .innerJoin('gameTeam', 'game.id', 'gameTeam.gameId')
    .innerJoin('gamePlayerStat', 'gameTeam.id', 'gamePlayerStat.gameTeamId')
    .innerJoin('athlete', 'gamePlayerStat.athleteId', 'athlete.id')
    .innerJoin('position', 'athlete.positionId', 'position.id')
    .innerJoin('team', 'gameTeam.teamId', 'team.id')
    .innerJoin('conferenceTeam', (join) =>
      join
        .onRef('team.id', '=', 'conferenceTeam.teamId')
        .onRef('conferenceTeam.startYear', '<=', 'game.season')
        .on((eb) =>
          eb.or([
            eb('conferenceTeam.endYear', 'is', null),
            eb('conferenceTeam.endYear', '>=', eb.ref('game.season')),
          ]),
        ),
    )
    .innerJoin('conference', 'conferenceTeam.conferenceId', 'conference.id')
    .innerJoin(
      'playerStatCategory',
      'gamePlayerStat.categoryId',
      'playerStatCategory.id',
    )
    .innerJoin('playerStatType', 'gamePlayerStat.typeId', 'playerStatType.id')
    .where('game.season', '=', year)
    .where('gamePlayerStat.stat', '<>', '--')
    .where('gamePlayerStat.stat', 'not like', '--/--');

  if (conference) {
    scope = scope.where((eb) =>
      eb(
        eb.fn('lower', ['conference.abbreviation']),
        '=',
        conference.toLowerCase(),
      ),
    );
  }

  if (team) {
    scope = scope.where((eb) =>
      eb(eb.fn('lower', ['team.school']), '=', team.toLowerCase()),
    );
  }

  if (startWeek) {
    scope = scope.where('game.week', '>=', startWeek);
  }

  if (endWeek) {
    scope = scope.where('game.week', '<=', endWeek);
  }

  if (seasonType && seasonType !== SeasonType.Both) {
    scope = scope.where('game.seasonType', '=', seasonType);
  }

  if (category) {
    scope = scope.where((eb) =>
      eb(
        eb.fn('lower', ['playerStatCategory.name']),
        '=',
        category.toLowerCase(),
      ),
    );
  }

  if (playerId) {
    scope = scope.where('athlete.id', '=', String(playerId));
  }

  const rushingAverages = [
    'rushing',
    'punting',
    'kickReturns',
    'puntReturns',
    'interceptions',
    'receiving',
  ];
  // One row per player, team, category and stat type, summed once from the
  // scoped game rows. Each total keeps the filter its consumer applied to raw
  // rows, so a value is only cast where it was before. Type names are unique
  // within a category, so these groups match the name-based groups below.
  const statTotals = scope
    .select([
      'game.season',
      'athlete.id as playerId',
      'athlete.name as player',
      'position.abbreviation as position',
      'team.school as team',
      'conference.name as conference',
      'playerStatCategory.id as categoryId',
      'playerStatCategory.name as category',
      'playerStatType.id as statTypeId',
      'playerStatType.name as statTypeName',
    ])
    .select((eb) => [
      eb.fn
        .sum<number>(eb.cast('gamePlayerStat.stat', 'numeric'))
        .filterWhere(
          eb.or([
            eb('playerStatType.id', 'in', [8, 14, 22]),
            eb.and([
              eb('playerStatCategory.id', '=', 1),
              eb('playerStatType.id', '=', 11),
            ]),
            eb.and([
              eb('playerStatCategory.id', '=', 2),
              eb('playerStatType.id', '=', 5),
            ]),
            eb.and([
              eb('playerStatCategory.id', '=', 3),
              eb('playerStatType.id', 'in', [6, 21]),
            ]),
            eb.and([
              eb('playerStatCategory.id', '=', 6),
              eb('playerStatType.id', '=', 18),
            ]),
            eb('playerStatCategory.id', '=', 7),
            eb.and([
              eb('playerStatCategory.id', '=', 8),
              eb('playerStatType.id', '=', 9),
            ]),
            eb.and([
              eb('playerStatCategory.id', '=', 9),
              eb('playerStatType.id', '=', 18),
            ]),
            eb('playerStatCategory.id', '=', 10),
          ]),
        )
        .as('total'),
      eb.fn
        .max<number>(eb.cast('gamePlayerStat.stat', 'integer'))
        .filterWhere('playerStatType.id', '=', 15)
        .as('longest'),
      eb.fn
        .sum<number>(
          eb.cast(
            sql<string>`split_part(game_player_stat.stat, '/', 1)`,
            'integer',
          ),
        )
        .filterWhere(
          eb.or([
            eb.and([
              eb('playerStatCategory.id', '=', 2),
              eb('playerStatType.id', 'in', [2, 10]),
            ]),
            eb.and([
              eb('playerStatCategory.id', '=', 9),
              eb('playerStatType.id', '=', 3),
            ]),
          ]),
        )
        .as('made'),
      eb.fn
        .sum<number>(
          eb.cast(
            sql<string>`split_part(game_player_stat.stat, '/', 2)`,
            'integer',
          ),
        )
        .filterWhere(
          eb.or([
            eb.and([
              eb('playerStatCategory.id', '=', 2),
              eb('playerStatType.id', 'in', [2, 10]),
            ]),
            eb.and([
              eb('playerStatCategory.id', '=', 9),
              eb('playerStatType.id', '=', 3),
            ]),
          ]),
        )
        .as('attempted'),
      eb.fn
        .sum<number>(eb.cast('gamePlayerStat.stat', 'integer'))
        .filterWhere(
          eb.and([
            eb('playerStatCategory.id', 'in', [1, 3, 4, 5, 6, 8, 9]),
            eb.or([
              eb('playerStatType.name', 'in', [
                'YDS',
                'CAR',
                'NO',
                'INT',
                'REC',
              ]),
              eb('playerStatType.id', '=', 8),
            ]),
          ]),
        )
        .as('counted'),
    ])
    .groupBy([
      'game.season',
      'athlete.id',
      'athlete.name',
      'position.abbreviation',
      'team.school',
      'conference.name',
      'playerStatCategory.id',
      'playerStatCategory.name',
      'playerStatType.id',
      'playerStatType.name',
    ]);

  const key = [
    'statTotals.season',
    'statTotals.playerId',
    'statTotals.player',
    'statTotals.position',
    'statTotals.team',
    'statTotals.conference',
    'statTotals.category',
  ] as const;

  const query = replicaKdb
    .with(
      (cte) => cte('statTotals').materialized(),
      () => statTotals,
    )
    .selectFrom('statTotals')
    .select(key)
    .select(['statTotals.statTypeName as statType', 'statTotals.total as stat'])
    .where('statTotals.total', 'is not', null)
    .union((eb) =>
      eb
        .selectFrom('statTotals')
        .select(key)
        .select([
          'statTotals.statTypeName as statType',
          'statTotals.longest as stat',
        ])
        .where('statTotals.statTypeId', '=', 15),
    )
    .union((eb) =>
      eb
        .selectFrom('statTotals')
        .select(key)
        .select((eb) =>
          eb
            .case()
            .when(
              eb.and([
                eb('statTotals.category', '=', 'kicking'),
                eb('statTotals.statTypeName', '=', 'FG'),
              ]),
            )
            .then('FGM')
            .when(
              eb.and([
                eb('statTotals.category', '=', 'kicking'),
                eb('statTotals.statTypeName', '=', 'XP'),
              ]),
            )
            .then('XPM')
            .when(
              eb.and([
                eb('statTotals.category', '=', 'passing'),
                eb('statTotals.statTypeName', '=', 'C/ATT'),
              ]),
            )
            .then('COMPLETIONS')
            .else('')
            .end()
            .as('statType'),
        )
        .select('statTotals.made as stat')
        .where('statTotals.made', 'is not', null),
    )
    .union((eb) =>
      eb
        .selectFrom('statTotals')
        .select(key)
        .select((eb) =>
          eb
            .case()
            .when(
              eb.and([
                eb('statTotals.category', '=', 'kicking'),
                eb('statTotals.statTypeName', '=', 'FG'),
              ]),
            )
            .then('FGA')
            .when(
              eb.and([
                eb('statTotals.category', '=', 'kicking'),
                eb('statTotals.statTypeName', '=', 'XP'),
              ]),
            )
            .then('XPA')
            .when(
              eb.and([
                eb('statTotals.category', '=', 'passing'),
                eb('statTotals.statTypeName', '=', 'C/ATT'),
              ]),
            )
            .then('ATT')
            .else('')
            .end()
            .as('statType'),
        )
        .select('statTotals.attempted as stat')
        .where('statTotals.attempted', 'is not', null),
    )
    .union((eb) =>
      eb
        .selectFrom('statTotals')
        .select(key)
        .select((eb) =>
          eb
            .case()
            .when(eb('statTotals.category', '=', 'rushing'))
            .then('YPC')
            .when(eb('statTotals.category', '=', 'receiving'))
            .then('YPR')
            .when(eb('statTotals.category', '=', 'punting'))
            .then('YPP')
            .when(eb('statTotals.category', '=', 'passing'))
            .then('YPA')
            .when(
              eb('statTotals.category', 'in', [
                'kickReturns',
                'puntReturns',
                'interceptions',
              ]),
            )
            .then('AVG')
            .else('')
            .end()
            .as('statType'),
        )
        .select((eb) => {
          const carries = eb.fn
            .sum<number>('statTotals.counted')
            .filterWhere('statTotals.statTypeName', 'in', [
              'CAR',
              'NO',
              'INT',
              'REC',
            ]);
          const yards = eb.fn
            .sum<number>('statTotals.counted')
            .filterWhere('statTotals.statTypeName', '=', 'YDS');
          const passYards = eb.fn
            .sum<number>('statTotals.counted')
            .filterWhere('statTotals.statTypeId', '=', 8);
          const passAttempts = eb.fn
            .sum<number>('statTotals.attempted')
            .filterWhere('statTotals.statTypeId', '=', 3);
          return eb
            .case()
            .when(
              eb.and([
                eb('statTotals.category', 'in', rushingAverages),
                eb(carries, '=', 0),
              ]),
            )
            .then(0)
            .when(eb('statTotals.category', 'in', rushingAverages))
            .then(sql<number>`ROUND(COALESCE(${yards}, 0) / ${carries}, 1)`)
            .when(
              eb.and([
                eb('statTotals.category', '=', 'passing'),
                eb(passAttempts, '=', 0),
              ]),
            )
            .then(0)
            .when(eb('statTotals.category', '=', 'passing'))
            .then(sql<number>`ROUND(${passYards} / ${passAttempts}, 1)`)
            .else(0)
            .end()
            .as('stat');
        })
        .where('statTotals.categoryId', 'in', [1, 3, 4, 5, 6, 8, 9])
        .groupBy([
          'statTotals.season',
          'statTotals.playerId',
          'statTotals.player',
          'statTotals.position',
          'statTotals.team',
          'statTotals.conference',
          'statTotals.category',
        ]),
    )
    .union((eb) =>
      eb
        .selectFrom('statTotals')
        .select(key)
        .select(sql<string>`'PCT'`.as('statType'))
        .select((eb) => {
          const made = sql<number>`CAST(${eb.ref('statTotals.made')} AS NUMERIC)`;
          const attempted = sql<number>`CAST(${eb.ref('statTotals.attempted')} AS NUMERIC)`;
          return eb
            .case()
            .when(
              eb.and([
                eb('statTotals.category', '=', 'passing'),
                eb('statTotals.statTypeId', '=', 3),
                eb('statTotals.attempted', '=', 0),
              ]),
            )
            .then(0)
            .when(
              eb.and([
                eb('statTotals.category', '=', 'passing'),
                eb('statTotals.statTypeId', '=', 3),
              ]),
            )
            .then(sql<number>`ROUND(${made} / ${attempted}, 3)`)
            .when(
              eb.and([
                eb('statTotals.category', '=', 'kicking'),
                eb('statTotals.statTypeId', '=', 2),
                eb('statTotals.attempted', '=', 0),
              ]),
            )
            .then(0)
            .when(
              eb.and([
                eb('statTotals.category', '=', 'kicking'),
                eb('statTotals.statTypeId', '=', 2),
              ]),
            )
            .then(sql<number>`ROUND(${made} / ${attempted}, 3)`)
            .else(0)
            .end()
            .as('stat');
        })
        .where('statTotals.categoryId', 'in', [2, 9])
        .where((eb) =>
          eb.or([
            eb('statTotals.statTypeId', '=', 3),
            eb('statTotals.statTypeId', '=', 2),
          ]),
        ),
    );

  const results = await query.execute();

  return results
    .filter(
      (r) =>
        r.stat !== null && r.stat !== 0 && r.stat !== 0.0 && !isNaN(r.stat),
    )
    .map(
      (r): PlayerStat => ({
        season: r.season,
        playerId: r.playerId,
        player: r.player,
        position: r.position,
        team: r.team,
        conference: r.conference,
        category: r.category,
        statType: r.statType,
        stat: r.stat.toString(),
      }),
    );
};

export const getPlayerSeasonSuccessRates = async (
  year?: number,
  conference?: string,
  team?: string,
  playerId?: number,
  seasonType?: SeasonType,
  startWeek?: number,
  endWeek?: number,
  threshold?: number,
  excludeGarbageTime?: boolean,
): Promise<PlayerSeasonSuccessRate[]> => {
  if (!year && !playerId) {
    throw new ValidateError(
      {
        year: {
          value: year,
          message: 'year required when playerId not specified',
        },
        playerId: {
          value: playerId,
          message: 'playerId required when year not specified',
        },
      },
      'Validation error',
    );
  }

  let query = kdb
    .with('creditedPlayerPlays', (eb) => {
      let withClause = eb
        .selectFrom('game as g')
        .where('g.status', 'not in', HIDDEN_GAME_STATUSES)
        .innerJoin('drive as d', 'd.gameId', 'g.id')
        .innerJoin('play as p', 'p.driveId', 'd.id')
        .$if(playerId !== undefined, (query) => {
          if (playerId === undefined) return query;
          return query.innerJoin(
            creditedPlays(eb, playerId),
            'playerPlays.playId',
            'p.id',
          );
        })
        .innerJoin('team as ot', 'ot.id', 'p.offenseId')
        .innerJoin('gameTeam as ogt', (join) =>
          join
            .onRef('ogt.gameId', '=', 'g.id')
            .onRef('ogt.teamId', '=', 'ot.id'),
        )
        .innerJoin('gameTeam as oppgt', (join) =>
          join
            .onRef('oppgt.gameId', '=', 'g.id')
            .onRef('oppgt.id', '<>', 'ogt.id'),
        )
        .innerJoin('team as opp', 'opp.id', 'oppgt.teamId')
        .innerJoin('playType as pt', 'pt.id', 'p.playTypeId')
        .innerJoin('playStat as ps', 'ps.playId', 'p.id')
        .innerJoin('athlete as a', 'a.id', 'ps.athleteId')
        .innerJoin('athleteTeam as ateam', (join) =>
          join
            .onRef('ateam.athleteId', '=', 'a.id')
            .onRef('ateam.teamId', '=', 'ot.id')
            .onRef('ateam.startYear', '<=', 'g.season')
            .onRef('ateam.endYear', '>=', 'g.season'),
        )
        .leftJoin('position as pos', 'pos.id', 'a.positionId')
        .innerJoin('conferenceTeam as ct', (join) =>
          join
            .onRef('ct.teamId', '=', 'ot.id')
            .onRef('ct.startYear', '<=', 'g.season')
            .on((eb) =>
              eb.or([
                eb('ct.endYear', '>=', eb.ref('g.season')),
                eb('ct.endYear', 'is', null),
              ]),
            ),
        )
        .innerJoin('conference as c', 'c.id', 'ct.conferenceId')
        .where('p.success', 'is not', null)
        .where('p.ppa', 'is not', null)
        .where('ps.statTypeId', 'in', PLAYER_SUCCESS_PLAY_STAT_TYPE_IDS)
        .select([
          'g.id as gameId',
          'g.season',
          'g.seasonType',
          'g.week',
          'ot.school as team',
          'opp.school as opponent',
          'a.name as name',
          'p.id as playId',
          'p.success',
        ])
        .select(sql<string>`a.id::text`.as('id'))
        .select(sql<string>`COALESCE(pos.abbreviation, '')`.as('position'))
        .select(sql<string>`COALESCE(c.abbreviation, c.name)`.as('conference'))
        .select(playerSuccessSplitExpression.as('split'))
        .distinct();

      if (year !== undefined) {
        withClause = withClause.where('g.season', '=', year);
      }

      if (conference) {
        withClause = withClause.where((eb) =>
          eb(eb.fn('lower', ['c.abbreviation']), '=', conference.toLowerCase()),
        );
      }

      if (team) {
        withClause = withClause.where((eb) =>
          eb(eb.fn('lower', ['ot.school']), '=', team.toLowerCase()),
        );
      }

      if (playerId !== undefined) {
        withClause = withClause.where('a.id', '=', playerId.toString());
      }

      if (seasonType && seasonType !== SeasonType.Both) {
        withClause = withClause.where('g.seasonType', '=', seasonType);
      }

      if (startWeek !== undefined) {
        withClause = withClause.where('g.week', '>=', startWeek);
      }

      if (endWeek !== undefined) {
        withClause = withClause.where('g.week', '<=', endWeek);
      }

      if (excludeGarbageTime === true) {
        withClause = withClause.where('p.garbageTime', '=', false);
      }

      return withClause;
    })
    .selectFrom('creditedPlayerPlays')
    .where('split', 'is not', null)
    .select(['season', 'id', 'name', 'position', 'team', 'conference'])
    .select(passingPlaysSql.as('passingPlays'))
    .select(passingSuccessesSql.as('passingSuccesses'))
    .select(passingSuccessRateSql.as('passingSuccessRate'))
    .select(rushingPlaysSql.as('rushingPlays'))
    .select(rushingSuccessesSql.as('rushingSuccesses'))
    .select(rushingSuccessRateSql.as('rushingSuccessRate'))
    .groupBy(['season', 'id', 'name', 'position', 'team', 'conference'])
    .orderBy('season', 'desc')
    .orderBy('team', 'asc')
    .orderBy('name', 'asc');

  if (threshold !== undefined) {
    query = query.having((eb) => eb.fn.countAll(), '>=', threshold);
  }

  const results = (await query.execute()) as PlayerSuccessRateAggregateRow[];

  return results.map(
    (r): PlayerSeasonSuccessRate => ({
      season: r.season,
      id: r.id,
      name: r.name,
      position: r.position,
      team: r.team,
      conference: r.conference,
      passing: mapPlayerSuccessRateSplit(
        r.passingPlays,
        r.passingSuccesses,
        r.passingSuccessRate,
      ),
      rushing: mapPlayerSuccessRateSplit(
        r.rushingPlays,
        r.rushingSuccesses,
        r.rushingSuccessRate,
      ),
    }),
  );
};

export const getPlayerGameSuccessRates = async (
  year: number,
  week?: number,
  seasonType?: SeasonType,
  conference?: string,
  team?: string,
  playerId?: number,
  threshold?: number,
  excludeGarbageTime?: boolean,
): Promise<PlayerGameSuccessRate[]> => {
  if (!week && !team && !playerId) {
    throw new ValidateError(
      {
        week: {
          value: week,
          message: 'week required when team and playerId not specified',
        },
        team: {
          value: team,
          message: 'team required when week and playerId not specified',
        },
        playerId: {
          value: playerId,
          message: 'playerId required when week and team not specified',
        },
      },
      'Validation error',
    );
  }

  let query = replicaKdb
    .with('creditedPlayerPlays', (eb) => {
      let withClause = eb
        .selectFrom('game as g')
        .where('g.status', 'not in', HIDDEN_GAME_STATUSES)
        .innerJoin('drive as d', 'd.gameId', 'g.id')
        .innerJoin('play as p', 'p.driveId', 'd.id')
        .$if(playerId !== undefined, (query) => {
          if (playerId === undefined) return query;
          return query.innerJoin(
            creditedPlays(eb, playerId),
            'playerPlays.playId',
            'p.id',
          );
        })
        .innerJoin('team as ot', 'ot.id', 'p.offenseId')
        .innerJoin('gameTeam as ogt', (join) =>
          join
            .onRef('ogt.gameId', '=', 'g.id')
            .onRef('ogt.teamId', '=', 'ot.id'),
        )
        .innerJoin('gameTeam as oppgt', (join) =>
          join
            .onRef('oppgt.gameId', '=', 'g.id')
            .onRef('oppgt.id', '<>', 'ogt.id'),
        )
        .innerJoin('team as opp', 'opp.id', 'oppgt.teamId')
        .innerJoin('playType as pt', 'pt.id', 'p.playTypeId')
        .innerJoin('playStat as ps', 'ps.playId', 'p.id')
        .innerJoin('athlete as a', 'a.id', 'ps.athleteId')
        .innerJoin('athleteTeam as ateam', (join) =>
          join
            .onRef('ateam.athleteId', '=', 'a.id')
            .onRef('ateam.teamId', '=', 'ot.id')
            .onRef('ateam.startYear', '<=', 'g.season')
            .onRef('ateam.endYear', '>=', 'g.season'),
        )
        .leftJoin('position as pos', 'pos.id', 'a.positionId')
        .innerJoin('conferenceTeam as ct', (join) =>
          join
            .onRef('ct.teamId', '=', 'ot.id')
            .onRef('ct.startYear', '<=', 'g.season')
            .on((eb) =>
              eb.or([
                eb('ct.endYear', '>=', eb.ref('g.season')),
                eb('ct.endYear', 'is', null),
              ]),
            ),
        )
        .innerJoin('conference as c', 'c.id', 'ct.conferenceId')
        .where('p.success', 'is not', null)
        .where('p.ppa', 'is not', null)
        .where('ps.statTypeId', 'in', PLAYER_SUCCESS_PLAY_STAT_TYPE_IDS)
        .where('g.season', '=', year)
        .select([
          'g.id as gameId',
          'g.season',
          'g.seasonType',
          'g.week',
          'ot.school as team',
          'opp.school as opponent',
          'a.name as name',
          'p.id as playId',
          'p.success',
        ])
        .select(sql<string>`a.id::text`.as('id'))
        .select(sql<string>`COALESCE(pos.abbreviation, '')`.as('position'))
        .select(sql<string>`COALESCE(c.abbreviation, c.name)`.as('conference'))
        .select(playerSuccessSplitExpression.as('split'))
        .distinct();

      if (week !== undefined) {
        withClause = withClause.where('g.week', '=', week);
      }

      if (seasonType && seasonType !== SeasonType.Both) {
        withClause = withClause.where('g.seasonType', '=', seasonType);
      }

      if (conference) {
        withClause = withClause.where((eb) =>
          eb(eb.fn('lower', ['c.abbreviation']), '=', conference.toLowerCase()),
        );
      }

      if (team) {
        withClause = withClause.where((eb) =>
          eb(eb.fn('lower', ['ot.school']), '=', team.toLowerCase()),
        );
      }

      if (playerId !== undefined) {
        withClause = withClause.where('a.id', '=', playerId.toString());
      }

      if (excludeGarbageTime === true) {
        withClause = withClause.where('p.garbageTime', '=', false);
      }

      return withClause;
    })
    .selectFrom('creditedPlayerPlays')
    .where('split', 'is not', null)
    .select([
      'season',
      'seasonType',
      'week',
      'gameId',
      'id',
      'name',
      'position',
      'team',
      'conference',
      'opponent',
    ])
    .select(passingPlaysSql.as('passingPlays'))
    .select(passingSuccessesSql.as('passingSuccesses'))
    .select(passingSuccessRateSql.as('passingSuccessRate'))
    .select(rushingPlaysSql.as('rushingPlays'))
    .select(rushingSuccessesSql.as('rushingSuccesses'))
    .select(rushingSuccessRateSql.as('rushingSuccessRate'))
    .groupBy([
      'season',
      'seasonType',
      'week',
      'gameId',
      'id',
      'name',
      'position',
      'team',
      'conference',
      'opponent',
    ])
    .orderBy('season', 'desc')
    .orderBy('seasonType', 'asc')
    .orderBy('week', 'asc')
    .orderBy('team', 'asc')
    .orderBy('name', 'asc');

  if (threshold !== undefined) {
    query = query.having((eb) => eb.fn.countAll(), '>=', threshold);
  }

  const results = (await query.execute()) as PlayerSuccessRateAggregateRow[];

  return results.map(
    (r): PlayerGameSuccessRate => ({
      season: r.season,
      seasonType: r.seasonType as PlayerGameSuccessRate['seasonType'],
      week: r.week ?? 0,
      gameId: r.gameId ?? 0,
      id: r.id,
      name: r.name,
      position: r.position,
      team: r.team,
      conference: r.conference,
      opponent: r.opponent ?? '',
      passing: mapPlayerSuccessRateSplit(
        r.passingPlays,
        r.passingSuccesses,
        r.passingSuccessRate,
      ),
      rushing: mapPlayerSuccessRateSplit(
        r.rushingPlays,
        r.rushingSuccesses,
        r.rushingSuccessRate,
      ),
    }),
  );
};

export const getTeamStats = async (
  year?: number,
  team?: string,
  conference?: string,
  startWeek?: number,
  endWeek?: number,
  classification: DivisionClassification = DivisionClassification.FBS,
): Promise<TeamStat[]> => {
  if (!year && !team) {
    throw new ValidateError(
      {
        year: { value: year, message: 'year required when team not specified' },
        team: { value: team, message: 'team required when year not specified' },
      },
      'Validation error',
    );
  }

  let baseQuery = kdb
    .selectFrom('game')
    .where('game.status', 'not in', HIDDEN_GAME_STATUSES)
    .innerJoin('gameTeam', 'game.id', 'gameTeam.gameId')
    .innerJoin('team', 'gameTeam.teamId', 'team.id')
    .innerJoin('gameTeamStat', 'gameTeam.id', 'gameTeamStat.gameTeamId')
    .innerJoin('teamStatType', 'gameTeamStat.typeId', 'teamStatType.id')
    .innerJoin('conferenceTeam', (join) =>
      join
        .onRef('team.id', '=', 'conferenceTeam.teamId')
        .onRef('conferenceTeam.startYear', '<=', 'game.season')
        .on((eb) =>
          eb.or([
            eb('conferenceTeam.endYear', 'is', null),
            eb('conferenceTeam.endYear', '>=', eb.ref('game.season')),
          ]),
        ),
    )
    .innerJoin('conference', (join) =>
      join
        .onRef('conferenceTeam.conferenceId', '=', 'conference.id')
        .on('conference.division', '=', classification),
    )
    .select(['game.season', 'team.school', 'conference.name as conference'])
    .groupBy([
      'game.season',
      'team.school',
      'conference.name',
      'teamStatType.id',
      'teamStatType.name',
    ]);

  let baseQueryOpp = kdb
    .selectFrom('game')
    .where('game.status', 'not in', HIDDEN_GAME_STATUSES)
    .innerJoin('gameTeam', 'game.id', 'gameTeam.gameId')
    .innerJoin('team', 'gameTeam.teamId', 'team.id')
    .innerJoin('gameTeam as gt2', (join) =>
      join
        .onRef('game.id', '=', 'gt2.gameId')
        .onRef('gt2.teamId', '<>', 'gameTeam.teamId'),
    )
    .innerJoin('gameTeamStat', 'gt2.id', 'gameTeamStat.gameTeamId')
    .innerJoin('teamStatType', 'gameTeamStat.typeId', 'teamStatType.id')
    .innerJoin('conferenceTeam', (join) =>
      join
        .onRef('team.id', '=', 'conferenceTeam.teamId')
        .onRef('conferenceTeam.startYear', '<=', 'game.season')
        .on((eb) =>
          eb.or([
            eb('conferenceTeam.endYear', 'is', null),
            eb('conferenceTeam.endYear', '>=', eb.ref('game.season')),
          ]),
        ),
    )
    .innerJoin('conference', (join) =>
      join
        .onRef('conferenceTeam.conferenceId', '=', 'conference.id')
        .on('conference.division', '=', classification),
    )
    .select(['game.season', 'team.school', 'conference.name as conference'])
    .groupBy([
      'game.season',
      'team.school',
      'conference.name',
      'teamStatType.id',
      'teamStatType.name',
    ]);

  let gamesQuery = kdb
    .selectFrom('game')
    .innerJoin('gameTeam', 'game.id', 'gameTeam.gameId')
    .innerJoin('team', 'gameTeam.teamId', 'team.id')
    .innerJoin('conferenceTeam', (join) =>
      join
        .onRef('team.id', '=', 'conferenceTeam.teamId')
        .onRef('conferenceTeam.startYear', '<=', 'game.season')
        .on((eb) =>
          eb.or([
            eb('conferenceTeam.endYear', 'is', null),
            eb('conferenceTeam.endYear', '>=', eb.ref('game.season')),
          ]),
        ),
    )
    .innerJoin('conference', (join) =>
      join
        .onRef('conferenceTeam.conferenceId', '=', 'conference.id')
        .on('conference.division', '=', classification),
    )
    .where('game.status', '=', 'completed')
    .select(['game.season', 'team.school', 'conference.name as conference'])
    .select(sql.lit('games').as('statType'))
    .select((eb) => eb.fn.countAll().as('stat'))
    .groupBy(['game.season', 'team.school', 'conference.name']);

  if (year) {
    baseQuery = baseQuery.where('game.season', '=', year);
    baseQueryOpp = baseQueryOpp.where('game.season', '=', year);
    gamesQuery = gamesQuery.where('game.season', '=', year);
  }

  if (team) {
    baseQuery = baseQuery.where((eb) =>
      eb(eb.fn('lower', ['team.school']), '=', team.toLowerCase()),
    );
    baseQueryOpp = baseQueryOpp.where((eb) =>
      eb(eb.fn('lower', ['team.school']), '=', team.toLowerCase()),
    );
    gamesQuery = gamesQuery.where((eb) =>
      eb(eb.fn('lower', ['team.school']), '=', team.toLowerCase()),
    );
  }

  if (conference) {
    baseQuery = baseQuery.where((eb) =>
      eb(
        eb.fn('lower', ['conference.abbreviation']),
        '=',
        conference.toLowerCase(),
      ),
    );
    baseQueryOpp = baseQueryOpp.where((eb) =>
      eb(
        eb.fn('lower', ['conference.abbreviation']),
        '=',
        conference.toLowerCase(),
      ),
    );
    gamesQuery = gamesQuery.where((eb) =>
      eb(
        eb.fn('lower', ['conference.abbreviation']),
        '=',
        conference.toLowerCase(),
      ),
    );
  }

  if (startWeek) {
    baseQuery = baseQuery.where((eb) =>
      eb.or([
        eb('game.week', '>=', startWeek),
        eb('game.seasonType', '=', 'postseason'),
      ]),
    );

    baseQueryOpp = baseQueryOpp.where((eb) =>
      eb.or([
        eb('game.week', '>=', startWeek),
        eb('game.seasonType', '=', 'postseason'),
      ]),
    );

    gamesQuery = gamesQuery.where((eb) =>
      eb.or([
        eb('game.week', '>=', startWeek),
        eb('game.seasonType', '=', 'postseason'),
      ]),
    );
  }

  if (endWeek) {
    baseQuery = baseQuery
      .where('game.week', '<=', endWeek)
      .where('game.seasonType', '<>', 'postseason');
    baseQueryOpp = baseQueryOpp
      .where('game.week', '<=', endWeek)
      .where('game.seasonType', '<>', 'postseason');
    gamesQuery = gamesQuery
      .where('game.week', '<=', endWeek)
      .where('game.seasonType', '<>', 'postseason');
  }

  const query = gamesQuery
    .union(
      baseQuery
        .where(
          'teamStatType.id',
          'in',
          [
            2, 3, 4, 7, 10, 11, 12, 13, 18, 21, 23, 24, 25, 26, 31, 32, 33, 34,
            35, 36, 37, 38,
          ],
        )
        .select('teamStatType.name as statType')
        .select(
          sql<number>`FLOOR(SUM(CAST(game_team_stat.stat AS NUMERIC)))`.as(
            'stat',
          ),
        ),
    )
    .union(
      baseQuery
        .where('teamStatType.id', 'in', [5, 6, 14, 15])
        .select((eb) =>
          eb
            .case()
            .when(eb('teamStatType.id', '=', 5))
            .then('passCompletions')
            .when(eb('teamStatType.id', '=', 6))
            .then('penalties')
            .when(eb('teamStatType.id', '=', 14))
            .then('thirdDownConversions')
            .when(eb('teamStatType.id', '=', 15))
            .then('fourthDownConversions')
            .else('')
            .end()
            .as('statType'),
        )
        .select(
          sql<number>`FLOOR(SUM(CAST(split_part(game_team_stat.stat, '-', 1) AS NUMERIC)))`.as(
            'stat',
          ),
        ),
    )
    .union(
      baseQuery
        .where('teamStatType.id', 'in', [5, 6, 14, 15])
        .select((eb) =>
          eb
            .case()
            .when(eb('teamStatType.id', '=', 5))
            .then('passAttempts')
            .when(eb('teamStatType.id', '=', 6))
            .then('penaltyYards')
            .when(eb('teamStatType.id', '=', 14))
            .then('thirdDowns')
            .when(eb('teamStatType.id', '=', 15))
            .then('fourthDowns')
            .else('')
            .end()
            .as('statType'),
        )
        .select(
          sql<number>`FLOOR(SUM(CAST(CASE WHEN split_part(game_team_stat.stat, '-', 2) = '' THEN '0' ELSE split_part(game_team_stat.stat, '-', 2) END AS INT)))`.as(
            'stat',
          ),
        ),
    )
    .union(
      baseQuery
        .where('teamStatType.id', '=', 8)
        .select('teamStatType.name as statType')
        .select(
          sql<number>`SUM(EXTRACT(epoch FROM CAST('00:' || BTRIM(game_team_stat.stat) AS INTERVAL)))`.as(
            'stat',
          ),
        ),
    )
    .union(
      baseQueryOpp
        .where(
          'teamStatType.id',
          'in',
          [
            2, 3, 4, 7, 10, 11, 12, 13, 18, 21, 23, 24, 25, 26, 31, 32, 33, 34,
            35, 36, 37, 38,
          ],
        )
        .select(sql<string>`team_stat_type.name || \'Opponent\'`.as('statType'))
        .select(
          sql<number>`FLOOR(SUM(CAST(game_team_stat.stat AS NUMERIC)))`.as(
            'stat',
          ),
        ),
    )
    .union(
      baseQueryOpp
        .where('teamStatType.id', 'in', [5, 6, 14, 15])
        .select((eb) =>
          eb
            .case()
            .when(eb('teamStatType.id', '=', 5))
            .then('passCompletionsOpponent')
            .when(eb('teamStatType.id', '=', 6))
            .then('penaltiesOpponent')
            .when(eb('teamStatType.id', '=', 14))
            .then('thirdDownConversionsOpponent')
            .when(eb('teamStatType.id', '=', 15))
            .then('fourthDownConversionsOpponent')
            .else('')
            .end()
            .as('statType'),
        )
        .select(
          sql<number>`FLOOR(SUM(CAST(split_part(game_team_stat.stat, '-', 1) AS NUMERIC)))`.as(
            'stat',
          ),
        ),
    )
    .union(
      baseQueryOpp
        .where('teamStatType.id', 'in', [5, 6, 14, 15])
        .select((eb) =>
          eb
            .case()
            .when(eb('teamStatType.id', '=', 5))
            .then('passAttemptsOpponent')
            .when(eb('teamStatType.id', '=', 6))
            .then('penaltyYardsOpponent')
            .when(eb('teamStatType.id', '=', 14))
            .then('thirdDownsOpponent')
            .when(eb('teamStatType.id', '=', 15))
            .then('fourthDownsOpponent')
            .else('')
            .end()
            .as('statType'),
        )
        .select(
          sql<number>`FLOOR(SUM(CAST(CASE WHEN split_part(game_team_stat.stat, '-', 2) = '' THEN '0' ELSE split_part(game_team_stat.stat, '-', 2) END AS INT)))`.as(
            'stat',
          ),
        ),
    )
    .union(
      baseQueryOpp
        .where('teamStatType.id', '=', 8)
        .select(sql<string>`team_stat_type.name || \'Opponent\'`.as('statType'))
        .select(
          sql<number>`SUM(EXTRACT(epoch FROM CAST('00:' || BTRIM(game_team_stat.stat) AS INTERVAL)))`.as(
            'stat',
          ),
        ),
    );

  const results = await query.execute();

  return results.map(
    (r): TeamStat => ({
      season: r.season,
      team: r.school,
      conference: r.conference,
      statName: r.statType,
      // @ts-ignore
      statValue: r.stat,
    }),
  );
};

export const getCategories = async (): Promise<string[]> => {
  const results = await kdb
    .selectFrom('teamStatType')
    .select('name')
    .orderBy('name')
    .execute();
  return results.map((r) => r.name);
};

const cachedWholeSeason = createAdvancedSeasonCache();

export const getAdvancedStats = (
  year?: number,
  team?: string,
  excludeGarbageTime = false,
  startWeek?: number,
  endWeek?: number,
  classification = DivisionClassification.FBS,
): Promise<AdvancedSeasonStat[]> => {
  const load = () =>
    loadAdvancedStats(
      year,
      team,
      excludeGarbageTime,
      startWeek,
      endWeek,
      classification,
    );
  if (!year || team || startWeek !== undefined || endWeek !== undefined) {
    return load();
  }

  return cachedWholeSeason(year, classification, excludeGarbageTime, load);
};

const loadAdvancedStats = async (
  year?: number,
  team?: string,
  excludeGarbageTime?: boolean,
  startWeek?: number,
  endWeek?: number,
  classification: DivisionClassification = DivisionClassification.FBS,
): Promise<AdvancedSeasonStat[]> => {
  if (!year && !team) {
    throw new ValidateError(
      {
        year: { value: year, message: 'year required when team not specified' },
        team: { value: team, message: 'team required when year not specified' },
      },
      'Validation error',
    );
  }

  const filters = [];
  const params = [];
  let index = 1;

  let havocTaskQuery = replicaKdb
    .selectFrom('gameHavocStats')
    .groupBy(['season', 'team'])
    .select(['season', 'team'])
    .select((eb) => [
      eb.fn.sum('defensivePlays').as('defensivePlays'),
      eb.fn.sum('offensivePlays').as('offensivePlays'),
      eb.fn.sum('havocEvents').as('havocEvents'),
      eb.fn.sum('frontSevenHavocEvents').as('frontSevenHavocEvents'),
      eb.fn.sum('dbHavocEvents').as('dbHavocEvents'),
      eb.fn.sum('havocEventsAllowed').as('havocEventsAllowed'),
      eb.fn
        .sum('frontSevenHavocEventsAllowed')
        .as('frontSevenHavocEventsAllowed'),
      eb.fn.sum('dbHavocEventsAllowed').as('dbHavocEventsAllowed'),
    ]);

  if (year) {
    filters.push(`g.season = $${index}`);
    params.push(year);
    index++;

    havocTaskQuery = havocTaskQuery.where('season', '=', year);
  }

  if (team) {
    filters.push(`LOWER(t.school) = LOWER($${index})`);
    params.push(team);
    index++;

    havocTaskQuery = havocTaskQuery.where(
      (eb) => eb.fn('lower', ['team']),
      '=',
      team.toLowerCase(),
    );
  }

  if (startWeek) {
    filters.push(`(g.week >= $${index} OR g.season_type = 'postseason')`);
    params.push(startWeek);
    index++;

    havocTaskQuery = havocTaskQuery.where((eb) =>
      eb.or([eb('week', '>=', startWeek), eb('seasonType', '=', 'postseason')]),
    );
  }

  if (endWeek) {
    filters.push(`g.week <= $${index} AND g.season_type <> 'postseason'`);
    params.push(endWeek);
    index++;

    havocTaskQuery = havocTaskQuery
      .where('week', '<=', endWeek)
      .where('seasonType', '<>', 'postseason');
  }

  const filter = `WHERE ${filters.join(' AND ')}`;
  const mainTaskParams = [...params, classification];
  const classificationParam = mainTaskParams.length;

  const mainTask = replicaDb.any(
    `
        WITH plays AS (
            SELECT  g.id,
                    g.season,
                    t.school,
                    p.drive_id,
                    p.down,
                    p.distance,
                    p.yards_gained,
                    c.name AS conference,
                    CASE
                        WHEN p.offense_id = t.id THEN 'offense'
                        ELSE 'defense'
                    END AS o_d,
                    CASE
                        WHEN p.down = 2 AND p.distance >= 8 THEN 'passing'
                        WHEN p.down IN (3,4) AND p.distance >= 5 THEN 'passing'
                        ELSE 'standard'
                    END AS down_type,
                    CASE
                        WHEN p.play_type_id IN (20,26,34,36,37,38,39,63) THEN false
                        WHEN p.scoring = true THEN true
                        WHEN p.down = 1 AND (CAST(p.yards_gained AS NUMERIC) / p.distance) >= 0.5 THEN true
                        WHEN p.down = 2 AND (CAST(p.yards_gained AS NUMERIC) / p.distance) >= 0.7 THEN true
                        WHEN p.down IN (3,4) AND (p.yards_gained >= p.distance) THEN true
                        ELSE false
                    END AS success,
                    CASE
                        WHEN p.play_type_id IN (3,4,6,7,24,26,36,51,67) THEN 'Pass'
                        WHEN p.play_type_id IN (5,9,29,39,68) THEN 'Rush'
                        ELSE 'Other'
                    END AS play_type,
                    CASE
                        WHEN p.period = 2 AND p.scoring = false AND ABS(p.home_score - p.away_score) > 38 THEN true
                        WHEN p.period = 3 AND p.scoring = false AND ABS(p.home_score - p.away_score) > 28 THEN true
                        WHEN p.period = 4 AND p.scoring = false AND ABS(p.home_score - p.away_score) > 22 THEN true
                        WHEN p.period = 2 AND p.scoring = true AND ABS(p.home_score - p.away_score) > 45 THEN true
                        WHEN p.period = 3 AND p.scoring = true AND ABS(p.home_score - p.away_score) > 35 THEN true
                        WHEN p.period = 4 AND p.scoring = true AND ABS(p.home_score - p.away_score) > 29 THEN true
                        ELSE false
                    END AS garbage_time,
                    p.ppa AS ppa
            FROM game AS g
                INNER JOIN game_team AS gt ON g.id = gt.game_id
                INNER JOIN team AS t ON gt.team_id = t.id
                INNER JOIN conference_team AS ct ON t.id = ct.team_id AND ct.start_year <= g.season AND (ct.end_year >= g.season OR ct.end_year IS NULL)
                INNER JOIN conference AS c ON ct.conference_id = c.id AND c.division = $${classificationParam}
                INNER JOIN drive AS d ON g.id = d.game_id
                INNER JOIN play AS p ON d.id = p.drive_id AND p.ppa IS NOT NULL
            ${filter}
        )
        SELECT 	season,
                school AS team,
                conference,
                o_d AS unit,
                COUNT(ppa) AS plays,
                COUNT(DISTINCT(drive_id)) AS drives,
                AVG(ppa) AS ppa,
                AVG(ppa) FILTER(WHERE down_type = 'standard') AS standard_down_ppa,
                AVG(ppa) FILTER(WHERE down_type = 'passing') AS passing_down_ppa,
                AVG(ppa) FILTER(WHERE play_type = 'Pass') AS passing_ppa,
                AVG(ppa) FILTER(WHERE play_type = 'Rush') AS rushing_ppa,
                SUM(ppa) AS total_ppa,
                SUM(ppa) FILTER(WHERE play_type = 'Pass') AS total_passing_ppa,
                SUM(ppa) FILTER(WHERE play_type = 'Rush') AS total_rushing_ppa,
                CAST(AVG(CASE WHEN down_type = 'standard' THEN 1 ELSE 0 END) AS NUMERIC) AS standard_down_rate,
                CAST(AVG(CASE WHEN down_type = 'passing' THEN 1 ELSE 0 END) AS NUMERIC) AS passing_down_rate,
                CAST(AVG(CASE WHEN play_type = 'Pass' THEN 1 ELSE 0 END) AS NUMERIC) AS passing_rate,
                CAST(AVG(CASE WHEN play_type = 'Rush' THEN 1 ELSE 0 END) AS NUMERIC) AS rush_rate,
                CAST((AVG(CASE WHEN success = true THEN 1 ELSE 0 END)) AS NUMERIC) AS success_rate,
                AVG(ppa) FILTER(WHERE success = true) AS explosiveness,
                CAST((AVG(CASE WHEN success = true THEN 1 ELSE 0 END) FILTER(WHERE down_type = 'standard')) AS NUMERIC) AS standard_down_success_rate,
                AVG(ppa) FILTER(WHERE success = true AND down_type = 'standard') AS standard_down_explosiveness,
                CAST((AVG(CASE WHEN success = true THEN 1 ELSE 0 END) FILTER(WHERE down_type = 'passing')) AS NUMERIC) AS passing_down_success_rate,
                AVG(ppa) FILTER(WHERE success = true AND down_type = 'passing') AS passing_down_explosiveness,
                CAST((AVG(CASE WHEN success = true THEN 1 ELSE 0 END) FILTER(WHERE play_type = 'Rush')) AS NUMERIC) AS rush_success_rate,
                AVG(ppa) FILTER(WHERE success = true AND play_type = 'Rush') AS rush_explosiveness,
                CAST((AVG(CASE WHEN success = true THEN 1 ELSE 0 END) FILTER(WHERE play_type = 'Pass')) AS NUMERIC) AS pass_success_rate,
                AVG(ppa) FILTER(WHERE success = true AND play_type = 'Pass') AS pass_explosiveness,
                CAST(AVG(CASE WHEN success = true THEN 1 ELSE 0 END) FILTER(WHERE distance <= 2 AND play_type = 'Rush') AS NUMERIC) AS power_success,
                CAST(AVG(CASE WHEN yards_gained <= 0 THEN 1 ELSE 0 END) FILTER(WHERE play_type = 'Rush') AS NUMERIC) AS stuff_rate,
                COALESCE(CAST(AVG(CASE WHEN yards_gained <= 0 THEN yards_gained * 1.2 WHEN yards_gained < 5 THEN yards_gained WHEN yards_gained < 11 THEN 4 + (yards_gained - 4) * .5 ELSE 7 END) FILTER (WHERE play_type = 'Rush') AS NUMERIC)) AS line_yards,
                ROUND(COALESCE(CAST(SUM(CASE WHEN yards_gained <= 0 THEN yards_gained * 1.2 WHEN yards_gained < 5 THEN yards_gained WHEN yards_gained < 11 THEN 4 + (yards_gained - 4) * .5 ELSE 7 END) FILTER (WHERE play_type = 'Rush') AS NUMERIC), 0), 0) AS line_yards_sum,
                CAST(AVG(CASE WHEN yards_gained >= 10 THEN 5 WHEN yards_gained > 5 THEN (yards_gained - 5) ELSE 0 END) FILTER(WHERE play_type = 'Rush') AS NUMERIC) AS second_level_yards,
                CAST(SUM(CASE WHEN yards_gained >= 10 THEN 5 ELSE (yards_gained - 5) END) FILTER(WHERE yards_gained >= 5 AND play_type = 'Rush') AS NUMERIC) AS second_level_yards_sum,
                CAST(AVG(CASE WHEN yards_gained > 10 THEN yards_gained - 10 ELSE 0 END) FILTER(WHERE play_type = 'Rush') AS NUMERIC) AS open_field_yards,
                CAST(SUM(yards_gained - 10) FILTER(WHERE play_type = 'Rush' AND yards_gained >= 10) AS NUMERIC) AS open_field_yards_sum
        FROM plays
        ${excludeGarbageTime === true ? 'WHERE garbage_time = false' : ''}
        GROUP BY season, school, conference, o_d
        `,
    mainTaskParams,
  );

  const scoringOppTasks = replicaDb.any(
    `
            WITH drive_data AS (
                SELECT 	p.drive_id,
                        g.season,
                        CASE
                            WHEN gt.team_id = p.offense_id THEN (100 - p.yard_line)
                            ELSE p.yard_line
                        END AS yardsToGoal
                FROM game AS g
                    INNER JOIN game_team AS gt ON g.id = gt.game_id AND gt.home_away = 'home'
                    INNER JOIN game_team AS gt2 ON g.id = gt2.game_id AND gt2.id <> gt.id
                    INNER JOIN team AS t ON t.id IN (gt.team_id, gt2.team_id)
                    INNER JOIN drive AS d ON g.id = d.game_id
                    INNER JOIN play AS p ON d.id = p.drive_id
                ${filter} AND d.start_period < 5
            ), drives AS (
                SELECT season, drive_id, MIN(yardsToGoal) AS min_yards
                FROM drive_data
                GROUP BY season, drive_id
            ), drive_points AS (
                SELECT  t.school,
                        season,
                        CASE
                            WHEN d.offense_id = t.id THEN 'offense'
                            ELSE 'defense'
                        END AS unit,
                        CASE
                            WHEN d.scoring AND d.result_id IN (12,20,24,26) THEN 7
                            WHEN d.scoring AND d.result_id IN (30) THEN 3
                            WHEN d.result_id IN (4,10,15,42,46) THEN -7
                            WHEN d.result_id IN (6) THEN -2
                            ELSE 0
                        END AS points
                FROM team AS t
                    INNER JOIN drive AS d ON t.id IN (d.offense_id, d.defense_id)
                    INNER JOIN drives AS dr ON d.id = dr.drive_id
                WHERE dr.min_yards <= 40
            )
            SELECT season, school, unit, COUNT(*) AS opportunities, AVG(points) AS points
            FROM drive_points
            GROUP BY season, school, unit
        `,
    params,
  );

  const fieldPositionTask = replicaDb.any(
    `
            WITH offensive_drives AS (
                SELECT 	g.season,
                        t.id AS team_id,
                        AVG(CASE
                            WHEN gt.home_away = 'home' THEN (100 - d.start_yardline)
                            ELSE d.start_yardline
                        END) as drive_start,
                        AVG(ppa.predicted_points) AS ppa
                FROM game AS g
                    INNER JOIN drive AS d ON g.id = d.game_id
                    INNER JOIN game_team AS gt ON g.id = gt.game_id AND gt.team_id = d.offense_id
                    INNER JOIN team AS t ON d.offense_id = t.id
                    INNER JOIN conference_team AS ct ON t.id = ct.team_id AND ct.start_year <= g.season AND (ct.end_year >= g.season OR ct.end_year IS NULL)
                    INNER JOIN ppa ON ppa.down = 1 AND ppa.distance = 10 AND ((gt.home_away = 'home' AND (100 - d.start_yardline) = ppa.yard_line) OR (gt.home_away = 'away' AND d.start_yardline = ppa.yard_line))
                ${filter} AND d.start_period < 5 AND d.result_id NOT IN (28, 41, 43, 44, 57)
                GROUP BY g.season, t.id
            ), defensive_drives AS (
                SELECT 	g.season,
                        t.id AS team_id,
                        AVG(CASE
                            WHEN gt.home_away = 'away' THEN (100 - d.start_yardline)
                            ELSE d.start_yardline
                        END) as drive_start,
                        AVG(ppa.predicted_points) AS ppa
                FROM game AS g
                    INNER JOIN drive AS d ON g.id = d.game_id
                    INNER JOIN game_team AS gt ON g.id = gt.game_id AND gt.team_id = d.defense_id
                    INNER JOIN team AS t ON d.defense_id = t.id
                    INNER JOIN conference_team AS ct ON t.id = ct.team_id AND ct.start_year <= g.season AND (ct.end_year >= g.season OR ct.end_year IS NULL)
                    INNER JOIN ppa ON ppa.down = 1 AND ppa.distance = 10 AND ((gt.home_away = 'away' AND (100 - d.start_yardline) = ppa.yard_line) OR (gt.home_away = 'home' AND d.start_yardline = ppa.yard_line))
                ${filter} AND d.start_period < 5 AND d.result_id NOT IN (28, 41, 43, 44, 57)
                GROUP BY g.season, t.id
            )
            SELECT 	o.season,
                    t.school,
                    ROUND(o.drive_start, 1) AS avg_start_off,
                    ROUND((o.ppa), 3) AS avg_predicted_points_off,
                    ROUND((d.drive_start), 1) AS avg_start_def,
                    ROUND((-d.ppa), 3) AS avg_predicted_points_def
            FROM team AS t
                INNER JOIN offensive_drives AS o ON o.team_id = t.id
                INNER JOIN defensive_drives AS d ON t.id = d.team_id AND o.season = d.season
        `,
    params,
  );

  const [results, scoringOppResults, fieldPositionResults] = await Promise.all([
    mainTask,
    scoringOppTasks,
    fieldPositionTask,
  ]);
  const havocResults = await havocTaskQuery.execute();

  let stats: AdvancedSeasonStat[] = [];
  const years = Array.from(new Set(results.map((r) => r.season)));

  for (const year of years) {
    const teams = Array.from(
      new Set(results.filter((r) => r.season == year).map((r) => r.team)),
    );

    const yearStats = teams.map((t): AdvancedSeasonStat => {
      const offense = results.find(
        (r) => r.season == year && r.team == t && r.unit == 'offense',
      );
      const defense = results.find(
        (r) => r.season == year && r.team == t && r.unit == 'defense',
      );
      const havoc = havocResults.find((r) => r.season == year && r.team == t);
      const scoringOppO = scoringOppResults.find(
        (r) => r.season == year && r.school == t && r.unit == 'offense',
      );
      const scoringOppD = scoringOppResults.find(
        (r) => r.season == year && r.school == t && r.unit == 'defense',
      );
      const fieldPosition = fieldPositionResults.find(
        (r) => r.season == year && r.school == t,
      );

      return {
        season: year,
        team: t,
        conference: offense.conference,
        offense: {
          plays: Number(offense.plays),
          drives: Number(offense.drives),
          ppa: Number(offense.ppa),
          totalPPA: Number(offense.total_ppa),
          successRate: offense.success_rate ? Number(offense.success_rate) : 0,
          explosiveness: offense.explosiveness
            ? Number(offense.explosiveness)
            : 0,
          powerSuccess: offense.power_success
            ? Number(offense.power_success)
            : 0,
          stuffRate: offense.stuff_rate ? Number(offense.stuff_rate) : 0,
          lineYards: offense.line_yards ? Number(offense.line_yards) : 0,
          lineYardsTotal: offense.line_yards_sum
            ? Number(offense.line_yards_sum)
            : 0,
          secondLevelYards: offense.second_level_yards
            ? Number(offense.second_level_yards)
            : 0,
          secondLevelYardsTotal: offense.second_level_yards_sum
            ? Number(offense.second_level_yards_sum)
            : 0,
          openFieldYards: offense.open_field_yards
            ? Number(offense.open_field_yards)
            : 0,
          openFieldYardsTotal: offense.open_field_yards_sum
            ? Number(offense.open_field_yards_sum)
            : 0,
          totalOpportunies: Number(scoringOppO ? scoringOppO.opportunities : 0),
          pointsPerOpportunity: Number(scoringOppO ? scoringOppO.points : 0),
          fieldPosition: {
            averageStart: fieldPosition
              ? Number(fieldPosition.avg_start_off)
              : null,
            averagePredictedPoints: fieldPosition
              ? Number(fieldPosition.avg_predicted_points_off)
              : null,
          },
          havoc: {
            total: havoc
              ? Math.round(
                  (Number(havoc.havocEventsAllowed) * 1000) /
                    Number(havoc.offensivePlays),
                ) / 1000
              : null,
            frontSeven: havoc
              ? Math.round(
                  (Number(havoc.frontSevenHavocEventsAllowed) * 1000) /
                    Number(havoc.offensivePlays),
                ) / 1000
              : null,
            db: havoc
              ? Math.round(
                  (Number(havoc.dbHavocEventsAllowed) * 1000) /
                    Number(havoc.offensivePlays),
                ) / 1000
              : null,
          },
          standardDowns: {
            rate: Number(offense.standard_down_rate),
            ppa: Number(offense.standard_down_ppa),
            successRate: Number(offense.standard_down_success_rate),
            explosiveness: Number(offense.standard_down_explosiveness),
          },
          passingDowns: {
            rate: Number(offense.passing_down_rate),
            ppa: Number(offense.passing_down_ppa),
            successRate: Number(offense.passing_down_success_rate),
            explosiveness: Number(offense.passing_down_explosiveness),
          },
          rushingPlays: {
            rate: Number(offense.rush_rate),
            ppa: Number(offense.rushing_ppa),
            totalPPA: Number(offense.total_rushing_ppa),
            successRate: Number(offense.rush_success_rate),
            explosiveness: Number(offense.rush_explosiveness),
          },
          passingPlays: {
            rate: Number(offense.passing_rate),
            ppa: Number(offense.passing_ppa),
            totalPPA: Number(offense.total_passing_ppa),
            successRate: Number(offense.pass_success_rate),
            explosiveness: Number(offense.pass_explosiveness),
          },
        },
        defense: {
          plays: Number(defense.plays),
          drives: Number(defense.drives),
          ppa: Number(defense.ppa),
          totalPPA: Number(defense.total_ppa),
          successRate: defense.success_rate ? Number(defense.success_rate) : 0,
          explosiveness: defense.explosiveness
            ? Number(defense.explosiveness)
            : 0,
          powerSuccess: defense.power_success
            ? Number(defense.power_success)
            : null,
          stuffRate: defense.stuff_rate ? Number(defense.stuff_rate) : 0,
          lineYards: defense.line_yards ? Number(defense.line_yards) : 0,
          lineYardsTotal: defense.line_yards_sum
            ? Number(defense.line_yards_sum)
            : 0,
          secondLevelYards: defense.second_level_yards
            ? Number(defense.second_level_yards)
            : 0,
          secondLevelYardsTotal: defense.second_level_yards_sum
            ? Number(defense.second_level_yards_sum)
            : 0,
          openFieldYards: defense.open_field_yards
            ? Number(defense.open_field_yards)
            : 0,
          openFieldYardsTotal: defense.open_field_yards_total
            ? Number(defense.open_field_yards_total)
            : 0,
          totalOpportunies: Number(scoringOppD ? scoringOppD.opportunities : 0),
          pointsPerOpportunity: Number(scoringOppD ? scoringOppD.points : 0),
          fieldPosition: {
            averageStart: fieldPosition
              ? Number(fieldPosition.avg_start_def)
              : null,
            averagePredictedPoints: fieldPosition
              ? Number(fieldPosition.avg_predicted_points_def)
              : null,
          },
          havoc: {
            total: havoc
              ? Math.round(
                  (Number(havoc.havocEvents) * 1000) /
                    Number(havoc.defensivePlays),
                ) / 1000
              : null,
            frontSeven: havoc
              ? Math.round(
                  (Number(havoc.frontSevenHavocEvents) * 1000) /
                    Number(havoc.defensivePlays),
                ) / 1000
              : null,
            db: havoc
              ? Math.round(
                  (Number(havoc.dbHavocEvents) * 1000) /
                    Number(havoc.defensivePlays),
                ) / 1000
              : null,
          },
          standardDowns: {
            rate: Number(defense.standard_down_rate),
            ppa: Number(defense.standard_down_ppa),
            successRate: Number(defense.standard_down_success_rate),
            explosiveness: Number(defense.standard_down_explosiveness),
          },
          passingDowns: {
            rate: Number(defense.passing_down_rate),
            ppa: Number(defense.passing_down_ppa),
            totalPPA: Number(defense.total_passing_ppa),
            successRate: Number(defense.passing_down_success_rate),
            explosiveness: Number(defense.passing_down_explosiveness),
          },
          rushingPlays: {
            rate: Number(defense.rush_rate),
            ppa: Number(defense.rushing_ppa),
            totalPPA: Number(defense.total_rushing_ppa),
            successRate: Number(defense.rush_success_rate),
            explosiveness: Number(defense.rush_explosiveness),
          },
          passingPlays: {
            rate: Number(defense.passing_rate),
            ppa: Number(defense.passing_ppa),
            totalPPA: Number(defense.total_passing_ppa),
            successRate: Number(defense.pass_success_rate),
            explosiveness: Number(defense.pass_explosiveness),
          },
        },
      };
    });

    stats = [...stats, ...yearStats];
  }

  return stats;
};

export const getAdvancedGameStats = async (
  year?: number,
  team?: string,
  week?: number,
  opponent?: string,
  excludeGarbageTime?: boolean,
  seasonType?: SeasonType,
): Promise<AdvancedGameStat[]> => {
  if (!year && !team) {
    throw new ValidateError(
      {
        year: { value: year, message: 'year required when team not specified' },
        team: { value: team, message: 'team required when year not specified' },
      },
      'Validation error',
    );
  }

  let query = replicaKdb
    .with('plays', (eb) => {
      let withClause = eb
        .selectFrom('game')
        .where('game.status', 'not in', HIDDEN_GAME_STATUSES)
        .innerJoin('gameTeam as gt', 'game.id', 'gt.gameId')
        .innerJoin('team as t', 'gt.teamId', 't.id')
        .innerJoin('gameTeam as gt2', (join) =>
          join
            .onRef('game.id', '=', 'gt2.gameId')
            .onRef('gt.id', '<>', 'gt2.id'),
        )
        .innerJoin('team as t2', 'gt2.teamId', 't2.id')
        .innerJoin('drive', 'game.id', 'drive.gameId')
        .innerJoin('play', (join) =>
          join
            .onRef('drive.id', '=', 'play.driveId')
            .on('play.ppa', 'is not', null),
        )
        .select([
          'game.id',
          'game.season',
          'game.seasonType',
          'game.week',
          't.school',
          't2.school as opponent',
          'play.driveId',
          'play.down',
          'play.distance',
          'play.yardsGained',
          'play.ppa',
          'play.downType',
          'play.success',
          'play.playCall as playType',
          'play.garbageTime',
        ])
        .select((eb) =>
          eb
            .case()
            .when(eb('play.offenseId', '=', eb.ref('t.id')))
            .then('offense')
            .else('defense')
            .end()
            .as('oD'),
        );

      if (year) {
        withClause = withClause.where('game.season', '=', year);
      }

      if (team) {
        withClause = withClause.where(
          (eb) => eb.fn('LOWER', ['t.school']),
          '=',
          team.toLowerCase(),
        );
      }

      if (opponent) {
        withClause = withClause.where(
          (eb) => eb.fn('LOWER', ['t2.school']),
          '=',
          opponent.toLowerCase(),
        );
      }

      if (week) {
        withClause = withClause.where('game.week', '=', week);
      }

      if (seasonType && seasonType !== SeasonType.Both) {
        withClause = withClause.where('game.seasonType', '=', seasonType);
      }

      return withClause;
    })
    .selectFrom('plays')
    .groupBy(['id', 'season', 'seasonType', 'week', 'school', 'opponent', 'oD'])
    .select([
      'id',
      'season as year',
      'seasonType',
      'week',
      'school as team',
      'opponent',
      'oD as unit',
    ])
    .select((eb) => eb.fn.count('ppa').as('plays'))
    .select((eb) => eb.fn.count('driveId').distinct().as('drives'))
    .select((eb) => eb.fn.avg('ppa').as('ppa'))
    .select((eb) => eb.fn.sum('ppa').as('totalPpa'))
    .select((eb) =>
      eb.fn
        .avg('ppa')
        .filterWhere('downType', '=', 'standard')
        .as('standardDownPpa'),
    )
    .select((eb) =>
      eb.fn
        .avg('ppa')
        .filterWhere('downType', '=', 'passing')
        .as('passingDownPpa'),
    )
    .select((eb) =>
      eb.fn.avg('ppa').filterWhere('playType', '=', 'pass').as('passingPpa'),
    )
    .select((eb) =>
      eb.fn.avg('ppa').filterWhere('playType', '=', 'rush').as('rushingPpa'),
    )
    .select((eb) =>
      eb.fn
        .sum('ppa')
        .filterWhere('playType', '=', 'pass')
        .as('totalPassingPpa'),
    )
    .select((eb) =>
      eb.fn
        .sum('ppa')
        .filterWhere('playType', '=', 'rush')
        .as('totalRushingPpa'),
    )
    .select(
      sql<number>`CAST((COUNT(*) FILTER(WHERE success = true)) AS NUMERIC) / COUNT(*)`.as(
        'successRate',
      ),
    )
    .select((eb) =>
      eb.fn.avg('ppa').filterWhere('success', '=', true).as('explosiveness'),
    )
    .select(
      sql<number>`CAST((COUNT(*) FILTER(WHERE success = true AND down_type = 'standard')) AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE down_type = 'standard'), 0), 1)`.as(
        'standardDownSuccessRate',
      ),
    )
    .select((eb) =>
      eb.fn
        .avg('ppa')
        .filterWhere('success', '=', true)
        .filterWhere('downType', '=', 'standard')
        .as('standardDownExplosiveness'),
    )
    .select(
      sql<number>`CAST((COUNT(*) FILTER(WHERE success = true AND down_type = 'passing')) AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE down_type = 'passing'), 0), 1)`.as(
        'passingDownSuccessRate',
      ),
    )
    .select((eb) =>
      eb.fn
        .avg('ppa')
        .filterWhere('success', '=', true)
        .filterWhere('downType', '=', 'passing')
        .as('passingDownExplosiveness'),
    )
    .select(
      sql<number>`CAST((COUNT(*) FILTER(WHERE success = true AND play_type = 'rush')) AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE play_type = 'rush'), 0), 1)`.as(
        'rushSuccessRate',
      ),
    )
    .select((eb) =>
      eb.fn
        .avg('ppa')
        .filterWhere('success', '=', true)
        .filterWhere('playType', '=', 'rush')
        .as('rushExplosiveness'),
    )
    .select(
      sql<number>`CAST((COUNT(*) FILTER(WHERE success = true AND play_type = 'pass')) AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE play_type = 'pass'), 0), 1)`.as(
        'passSuccessRate',
      ),
    )
    .select((eb) =>
      eb.fn
        .avg('ppa')
        .filterWhere('success', '=', true)
        .filterWhere('playType', '=', 'pass')
        .as('passExplosiveness'),
    )
    .select(
      sql<number>`CAST(COUNT(*) FILTER(WHERE distance <= 2 AND play_type = 'rush' AND success = true) AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE distance <= 2 AND play_type = 'rush'), 0), 1)`.as(
        'powerSuccess',
      ),
    )
    .select(
      sql<number>`CAST(COUNT(*) FILTER(WHERE play_type = 'rush' AND yards_gained <= 0) AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE play_type = 'rush'), 0), 1)`.as(
        'stuffRate',
      ),
    )
    .select(
      sql<number>`COALESCE(CAST(SUM(CASE WHEN yards_gained <= 0 THEN yards_gained * 1.2 WHEN yards_gained < 5 THEN yards_gained WHEN yards_gained < 11 THEN 4 + (yards_gained - 4) * .5 ELSE 7 END) FILTER (WHERE play_type = 'rush') AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE play_type = 'rush'), 0), 1), 0)`.as(
        'lineYards',
      ),
    )
    .select(
      sql<number>`ROUND(COALESCE(CAST(SUM(CASE WHEN yards_gained <= 0 THEN yards_gained * 1.2 WHEN yards_gained < 5 THEN yards_gained WHEN yards_gained < 11 THEN 4 + (yards_gained - 4) * .5 ELSE 7 END) FILTER (WHERE play_type = 'rush') AS NUMERIC), 0), 0)`.as(
        'lineYardsSum',
      ),
    )
    .select(
      sql<number>`CAST(SUM(CASE WHEN yards_gained >= 10 THEN 5 ELSE (yards_gained - 5) END) FILTER(WHERE yards_gained >= 5 AND play_type = 'rush') AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE play_type = 'rush'), 0), 1)`.as(
        'secondLevelYards',
      ),
    )
    .select(
      sql<number>`CAST(SUM(CASE WHEN yards_gained >= 10 THEN 5 ELSE (yards_gained - 5) END) FILTER(WHERE yards_gained >= 5 AND play_type = 'rush') AS NUMERIC)`.as(
        'secondLevelYardsSum',
      ),
    )
    .select(
      sql<number>`CAST(SUM(yards_gained - 10) FILTER(WHERE play_type = 'rush' AND yards_gained >= 10) AS NUMERIC) / COALESCE(NULLIF(COUNT(*) FILTER(WHERE play_type = 'rush'), 0), 1)`.as(
        'openFieldYards',
      ),
    )
    .select(
      sql<number>`CAST(SUM(yards_gained - 10) FILTER(WHERE play_type = 'rush' AND yards_gained >= 10) AS NUMERIC)`.as(
        'openFieldYardsSum',
      ),
    );

  if (excludeGarbageTime) {
    query = query.where('garbageTime', '=', false);
  }

  const results = await query.execute();

  let stats: AdvancedGameStat[] = [];
  const ids = Array.from(new Set(results.map((r) => r.id)));

  for (const id of ids) {
    const teams = Array.from(
      new Set(results.filter((r) => r.id == id).map((r) => r.team)),
    );

    // @ts-ignore
    const gameStats: AdvancedGameStat[] = teams
      .map((t): AdvancedGameStat | null => {
        const offense = results.find(
          (r) => r.id == id && r.team == t && r.unit == 'offense',
        );
        const defense = results.find(
          (r) => r.id == id && r.team == t && r.unit == 'defense',
        );

        if (!offense || !defense) {
          return null;
        }

        return {
          gameId: id,
          season: offense.year,
          seasonType: offense.seasonType,
          week: offense.week,
          team: t,
          opponent: offense.opponent,
          offense: {
            plays: Number(offense.plays),
            drives: Number(offense.drives),
            ppa: Number(offense.ppa),
            totalPPA: Number(offense.totalPpa),
            successRate: Number(offense.successRate),
            explosiveness: Number(offense.explosiveness),
            powerSuccess: Number(offense.powerSuccess),
            stuffRate: Number(offense.stuffRate),
            lineYards: Number(offense.lineYards),
            lineYardsTotal: Number(offense.lineYardsSum),
            secondLevelYards: Number(offense.secondLevelYards),
            secondLevelYardsTotal: Number(offense.secondLevelYardsSum),
            openFieldYards: Number(offense.openFieldYards),
            openFieldYardsTotal: Number(offense.openFieldYardsSum),
            standardDowns: {
              ppa: Number(offense.standardDownPpa),
              successRate: Number(offense.standardDownSuccessRate),
              explosiveness: Number(offense.standardDownExplosiveness),
            },
            passingDowns: {
              ppa: Number(offense.passingDownPpa),
              successRate: Number(offense.passingDownSuccessRate),
              explosiveness: Number(offense.passingDownExplosiveness),
            },
            rushingPlays: {
              ppa: Number(offense.rushingPpa),
              totalPPA: Number(offense.totalRushingPpa),
              successRate: Number(offense.rushSuccessRate),
              explosiveness: Number(offense.rushExplosiveness),
            },
            passingPlays: {
              ppa: Number(offense.passingPpa),
              totalPPA: Number(offense.totalPassingPpa),
              successRate: Number(offense.passSuccessRate),
              explosiveness: Number(offense.passExplosiveness),
            },
          },
          defense: {
            plays: Number(defense.plays),
            drives: Number(defense.drives),
            ppa: Number(defense.ppa),
            totalPPA: Number(defense.totalPpa),
            successRate: Number(defense.successRate),
            explosiveness: Number(defense.explosiveness),
            powerSuccess: Number(defense.powerSuccess),
            stuffRate: Number(defense.stuffRate),
            lineYards: Number(defense.lineYards),
            lineYardsTotal: Number(defense.lineYardsSum),
            secondLevelYards: Number(defense.secondLevelYards),
            secondLevelYardsTotal: Number(defense.secondLevelYardsSum),
            openFieldYards: Number(defense.openFieldYards),
            openFieldYardsTotal: Number(defense.openFieldYardsSum),
            standardDowns: {
              ppa: Number(defense.standardDownPpa),
              successRate: Number(defense.standardDownSuccessRate),
              explosiveness: Number(defense.standardDownExplosiveness),
            },
            passingDowns: {
              ppa: Number(defense.passingDownPpa),
              successRate: Number(defense.passingDownSuccessRate),
              explosiveness: Number(defense.passingDownExplosiveness),
            },
            rushingPlays: {
              ppa: Number(defense.rushingPpa),
              totalPPA: Number(defense.totalRushingPpa),
              successRate: Number(defense.rushSuccessRate),
              explosiveness: Number(defense.rushExplosiveness),
            },
            passingPlays: {
              ppa: Number(defense.passingPpa),
              totalPPA: Number(defense.totalPassingPpa),
              successRate: Number(defense.passSuccessRate),
              explosiveness: Number(defense.passExplosiveness),
            },
          },
        };
      })
      .filter((r) => r != null);

    stats = [...stats, ...gameStats];
  }

  return stats;
};

export const getGameHavocStats = async (
  year?: number,
  team?: string,
  week?: number,
  opponent?: string,
  seasonType?: SeasonType,
): Promise<GameHavocStats[]> => {
  if (!year && !team) {
    throw new ValidateError(
      {
        year: { value: year, message: 'year required when team not specified' },
        team: { value: team, message: 'team required when year not specified' },
      },
      'Validation error',
    );
  }

  let query = kdb
    .selectFrom('game')
    .where('game.status', 'not in', HIDDEN_GAME_STATUSES)
    .innerJoin('gameTeam as gt', 'game.id', 'gt.gameId')
    .innerJoin('team as t', 'gt.teamId', 't.id')
    .innerJoin('gameTeam as gt2', (join) =>
      join.onRef('game.id', '=', 'gt2.gameId').onRef('gt.id', '<>', 'gt2.id'),
    )
    .innerJoin('team as t2', 'gt2.teamId', 't2.id')
    .innerJoin('gameHavocStats', (join) =>
      join
        .onRef('game.id', '=', 'gameHavocStats.gameId')
        .onRef('gt.teamId', '=', 'gameHavocStats.teamId'),
    )
    .leftJoin('conferenceTeam as ct', (join) =>
      join
        .onRef('t.id', '=', 'ct.teamId')
        .onRef('ct.startYear', '<=', 'game.season')
        .on((eb) =>
          eb.or([
            eb('ct.endYear', 'is', null),
            eb('ct.endYear', '>=', eb.ref('game.season')),
          ]),
        ),
    )
    .leftJoin('conference as c', 'ct.conferenceId', 'c.id')
    .leftJoin('conferenceTeam as ct2', (join) =>
      join
        .onRef('t2.id', '=', 'ct2.teamId')
        .onRef('ct2.startYear', '<=', 'game.season')
        .on((eb) =>
          eb.or([
            eb('ct2.endYear', 'is', null),
            eb('ct2.endYear', '>=', eb.ref('game.season')),
          ]),
        ),
    )
    .leftJoin('conference as c2', 'ct2.conferenceId', 'c2.id')
    .select([
      'game.id',
      'game.season as year',
      'game.seasonType',
      'game.week',
      't.school as team',
      'c.abbreviation as conference',
      't2.school as opponent',
      'c2.abbreviation as opponentConference',
      'gameHavocStats.offensivePlays',
      'gameHavocStats.defensivePlays',
      'gameHavocStats.havocEvents',
      'gameHavocStats.havocEventsAllowed',
      'gameHavocStats.frontSevenHavocEvents',
      'gameHavocStats.frontSevenHavocEventsAllowed',
      'gameHavocStats.dbHavocEvents',
      'gameHavocStats.dbHavocEventsAllowed',
      'gameHavocStats.offensiveTotalHavoc',
      'gameHavocStats.offensiveFrontSevenHavoc',
      'gameHavocStats.offensiveDbHavoc',
      'gameHavocStats.defensiveTotalHavoc',
      'gameHavocStats.defensiveFrontSevenHavoc',
      'gameHavocStats.defensiveDbHavoc',
    ]);

  if (year) {
    query = query.where('game.season', '=', year);
  }

  if (week) {
    query = query.where('game.week', '=', week);
  }

  if (team) {
    query = query.where(
      (eb) => eb.fn('LOWER', ['t.school']),
      '=',
      team.toLowerCase(),
    );
  }

  if (opponent) {
    query = query.where(
      (eb) => eb.fn('LOWER', ['t2.school']),
      '=',
      opponent.toLowerCase(),
    );
  }

  if (seasonType && seasonType !== SeasonType.Both) {
    query = query.where('game.seasonType', '=', seasonType);
  }

  const results = await query.execute();

  return results.map(
    (r): GameHavocStats => ({
      gameId: r.id,
      season: r.year,
      seasonType: r.seasonType,
      week: r.week,
      team: r.team,
      conference: r.conference,
      opponent: r.opponent,
      opponentConference: r.opponentConference,
      offense: {
        totalPlays: Number(r.offensivePlays),
        totalHavocEvents: Number(r.havocEventsAllowed),
        frontSevenHavocEvents: Number(r.frontSevenHavocEventsAllowed),
        dbHavocEvents: Number(r.dbHavocEventsAllowed),
        havocRate: r.offensiveTotalHavoc ? Number(r.offensiveTotalHavoc) : 0,
        frontSevenHavocRate: r.offensiveFrontSevenHavoc
          ? Number(r.offensiveFrontSevenHavoc)
          : 0,
        dbHavocRate: r.offensiveDbHavoc ? Number(r.offensiveDbHavoc) : 0,
      },
      defense: {
        totalPlays: Number(r.defensivePlays),
        totalHavocEvents: Number(r.havocEvents),
        frontSevenHavocEvents: Number(r.frontSevenHavocEvents),
        dbHavocEvents: Number(r.dbHavocEvents),
        havocRate: r.defensiveTotalHavoc ? Number(r.defensiveTotalHavoc) : 0,
        frontSevenHavocRate: r.defensiveFrontSevenHavoc
          ? Number(r.defensiveFrontSevenHavoc)
          : 0,
        dbHavocRate: r.defensiveDbHavoc ? Number(r.defensiveDbHavoc) : 0,
      },
    }),
  );
};
