# CFB API v2 Architecture

Last reviewed: 2026-11-17

## System Purpose

CFB API v2 is a Node.js, TypeScript, Express, and TSOA REST API for
CollegeFootballData. It serves college football data from PostgreSQL, exposes
OpenAPI documentation generated from controller annotations, and deploys as a
Docker image through GitHub Actions.

## Request Flow

1. Production starts `src/cluster.ts`, which launches up to two workers sharing
   the existing listening port. Each worker runs `src/app.ts`, loads environment
   variables, creates an Express application, and delegates setup to
   `configureServer`. Development runs `src/app.ts` directly.
2. `src/config/express.ts` configures proxy trust, Sentry, Helmet, cookie and
   body parsing, CORS, quota refund handling, generated TSOA routes, the shared
   error handler, `/api-docs.json`, Swagger UI at `/swagger`, and Zudoku
   documentation at `/`.
3. TSOA registers routes generated from `src/**/controller.ts` into
   `build/routes`.
4. Controllers receive and document request parameters with TSOA decorators,
   then call named service functions.
5. Services validate cross-field requirements, build database queries, and map
   database rows into API response types.
6. `src/config/errors.ts` maps `ValidateError` to 400, `AuthorizationError` to
   401, `UserMessageError` to 400, and unexpected errors to 500.

## Source Layout

- `src/cluster.ts`: production launcher; `src/config/clusterRuntime.ts` manages
  worker replacement and shutdown.
- `src/app.ts`: worker and development application entrypoint.
- `src/config/concurrencyCoordinator.ts`: primary-owned admission leases and
  worker IPC client.
- `src/config/serverLifecycle.ts`: HTTP draining and resource cleanup.
- `src/config/workers.ts`: worker count and database pool budgets.
- `src/config/express.ts`: Express server composition and Swagger exposure.
- `src/config/documentation.ts`: Zudoku static files, GA redirects, and the
  allowlisted HTML fallback.
- `src/config/auth.ts`: strict TSOA bearer authentication and service-principal
  scope enforcement.
- `src/config/servicePrincipals.ts`: page/exporter identity classification and
  exact operation policy.
- `src/config/redis.ts`: optional Redis connection used by the scoreboard
  snapshot.
- `src/config/database.ts`: PostgreSQL connection setup for both `pg-promise`
  and Kysely.
- `src/config/middleware/`: CORS, quota metering/refunds, bad parameter
  rejection, and per-user slowdown middleware.
- `src/config/types/db.d.ts`: generated Kysely database type definitions.
- `src/globals/`: shared constants, API user shape, and custom error classes.
- `src/app/<domain>/`: endpoint domains. Use `controller.ts`, `service.ts`,
  and `types.ts` for each feature area.
- `docs-site/`: authored Zudoku configuration, pages, styles, and public
  assets.

## Endpoint Pattern

Controllers are the public API contract:

- Decorate classes with `@Route`, `@Tags`, and usually
  `@Middlewares(middlewares.standard)`.
- Decorate handlers with TSOA HTTP method decorators such as `@Get`.
- Document query parameters in JSDoc so generated OpenAPI output stays useful.
- Start each handler JSDoc with one `Returns ...` sentence that fits on one
  line, such as `Returns team rushing statistics by season.` Clients use it as
  the endpoint label. Add at most one more sentence, and only for an access
  tier, parameter rule, or status behavior. Put data semantics in response
  type JSDoc or `docs-site/pages/metrics-and-definitions.mdx`.
- Keep handlers thin; they should collect parameters and call service
  functions.

Postponed and cancelled football games retain their database IDs. Public game
queries exclude those statuses, including lookup by ID and the scoreboard.

Services are the behavior boundary:

- Export named async functions.
- Validate required parameter combinations with `ValidateError`.
- Prefer `kdb` from `src/config/database.ts` for typed Kysely queries.
- Map raw query results into response types declared in `types.ts`.

## Authentication, Quotas, And Slowdown

TSOA uses `expressAuthentication` from `src/config/auth.ts` for the `apiKey`
security definition in `tsoa.json`. Data requests require the exact
`Authorization: Bearer <token>` form. Browser `Origin` and `Host` values are not
authentication. `POST /auth/key` is explicitly anonymous through TSOA's
`@NoSecurity()` decorator.

Two non-admin website service users are classified by configured numeric user
ID. The page user can call only the explicit website-page operation set. The
exporter user can call documented GET operations except the reviewed deny set.
Scope denial happens before successful metrics, quota, controller, or database
work.

After authentication and scope checks pass, request metrics are written
asynchronously once the response closes. The row records the final HTTP status
and elapsed milliseconds from authentication entry to close. A client
disconnect before the response finishes is recorded as `499`. The shared auth
database supplies the insert timestamp, so a request appears in `/info/usage`
after its metrics row lands.

Production requires these private configuration values:

| Variable                           | Purpose                                                        |
| ---------------------------------- | -------------------------------------------------------------- |
| `CFBD_PUBLIC_PAGE_SERVICE_USER_ID` | Positive numeric auth-user ID for curated website page traffic |
| `CFBD_EXPORTER_SERVICE_USER_ID`    | Distinct positive numeric auth-user ID for exporter traffic    |
| `REDIS_URL`                        | Shared Redis endpoint for scoreboard, previews, rankings and advanced season stats |
| `REDIS_PASSWORD`                   | Redis password when required by the endpoint                   |

The IDs classify already authenticated users; they are not credentials. Both
users must be non-admin, unblacklisted, and have no Patreon tier. The page
service is limited to these GET operations:

- `/teams`
- `/teams/season/overview`
- `/conferences`
- `/games`
- `/games/schedule`
- `/games/{gameId}/preview`
- `/games/{gameId}/preview/adjusted`
- `/player/search`
- `/plays/types`
- `/plays/stats/types`
- `/ppa/predicted`
- `/teams/matchup`
- `/stats/season/advanced`
- `/player/usage`
- `/ppa/players/season`
- `/player/ppa/passing`
- `/ratings/core`
- `/ratings/fpi`
- `/ratings/srs`
- `/ratings/elo`
- `/wepa/team/season` (authenticated website Tier 1+ viewing only)
- `/ratings/sp`
- `/ratings/sp/conferences`
- `/metrics/wp`
- `/game/box/advanced`

The exporter service can call generated, documented GET operations except:

- `/games/weather`
- `/games/{gameId}/preview/adjusted`
- `/scoreboard`
- `/live/plays`
- `/game/box/advanced`
- `/wepa/team/season`
- `/wepa/players/passing`
- `/wepa/players/rushing`
- `/wepa/players/kicking`
- `/info`

The team-season WEPA and adjusted-preview handlers accept the authenticated `websitePage`
principal as an explicit alternative to Patreon membership. The website checks
its visitor session and Tier 1+ entitlement before using the private page
credential. The service user remains non-admin and Tier 0; personal API quota
is not consumed, including for visitors with zero calls remaining. Other WEPA
handlers and the exporter retain their existing restrictions.

Patreon checks are operation-bound middleware on paid handlers. This keeps tier enforcement consistent for canonical, mixed-case,
and trailing-slash requests without changing the existing tiers.

Quota behavior lives in `src/config/middleware/quotas.ts`:

- `checkCallQuotas` reserves one monthly call for authenticated, non-admin
  users unless the matched operation is ignored. The page service is not hard
  metered; the exporter uses the normal atomic quota path.
- `updateQuotas` refunds a reserved call for non-2xx responses and writes
  `X-CallLimit-Remaining`. The send wrapper returns the Express response
  synchronously, permits only the first response attempt, and waits for any
  refund before sending. It checks for committed or closed responses after the
  refund and forwards asynchronous send failures to Express error handling.
  Refunds already started still complete if the client disconnects.

Per-user slowdown rules are composed in `src/config/middleware/index.ts` with
`createRateSlowdown`. Slowdown counters remain per worker; their thresholds
apply independently in each process. Monthly quotas remain database-backed.

The standard concurrency limiter allows two active requests per individual
API user per configured endpoint across both workers in one API container. This
covers `/live/plays` (across all game IDs), `/plays/stats`,
`/stats/player/season`, `/stats/season/advanced`, `/stats/game/advanced`,
`/stats/player/success/game`, `/stats/player/success`, `/ppa/players/season`,
`/passing/players/season`, and `/rushing/players/season`. The player season
reads were added after parallel per-player, all-career sweeps saturated
database I/O. Separate containers have independent coordinators.
The primary owns admission leases; workers acquire and release them over IPC.
Excess requests receive 429 with `Retry-After: 1` before quota reservation.
Unavailable or timed-out admission returns 503 with `Retry-After: 1`, without
running the endpoint or reserving quota. Direct development starts use a local
store with the same semantics.

Authenticated `websitePage` and `websiteExporter` service principals bypass
this concurrency limiter because each identity serves many website visitors.
The exemption uses the principal class assigned by bearer authentication from
the configured service user IDs, never browser headers or query parameters.
Service operation scopes and existing quota rules still apply, including the
exporter's monthly quota. The website relay retains its separate per-IP export
rate and concurrency limits. API slowdown rules remain separate and still
apply to service users.

Slots are released when responses finish, when the owning worker exits, or
after the existing 75-second safety lease. Disconnect alone does not release
active work; an IPC-disconnected worker shuts down. Each lease has its own
identifier so late completion cannot release another request's slot. Lease
expiry does not cancel unfinished upstream work.

## Live Play Cache

`GET /live/plays` caches successful computed game results in process memory for
five seconds after completion, with at most 128 games retained. Concurrent
requests for the same game share one upstream fetch and calculation. Failed
calculations are not cached; subsequent requests can retry. Authentication,
Tier 2 checks, concurrency enforcement, and per-request quotas still run before
cache access. Each API process maintains its own cache.

The EPA table is loaded through one shared promise and indexed in memory by
down, distance, and yards to the end zone. Failed table loads can retry. This
preserves the previous first-match semantics without scanning the entire table
for every play. The upstream game feed has a 10-second timeout; the optional ML
prediction has a two-second timeout and retains its existing fallback of
omitting `deserveToWin` when unavailable.

## Scoreboard Cache

`GET /scoreboard` remains Tier 1 and quota-exempt. Its service reads a
versioned, canonical full scoreboard snapshot from Redis with a 60-second TTL,
then applies classification and conference filtering in memory. A short Redis
lock coalesces cache misses. Redis connection, read, write, lock, or parse
failures fall back to the original filtered PostgreSQL query and do not change
the public `ScoreboardGame[]` contract.

Each worker retains the parsed snapshot for up to one second and coalesces
concurrent Redis reads. This avoids repeated JSON parsing and date conversion
while Redis remains the canonical shared cache. Local retention never extends
the snapshot's original 60-second lifetime; Redis updates can take up to one
second to become visible in a worker. Database fallback results are not cached
locally. Filtering, authentication, and tier checks retain their behavior.

## Data Access

The primary API database, optional read replica, and auth database are
configured from environment variables in `src/config/database.ts`.

- Use `kdb` for new Kysely query work.
- Use `replicaKdb` for endpoint query paths that can tolerate replica lag. Use
  `replicaDb` for equivalent legacy `pg-promise` paths.
- Set both `DATABASE_REPLICA_HOST` and `DATABASE_REPLICA_PORT` to create the
  replica connections. They reuse the primary `DATABASE_USER`,
  `DATABASE_PASSWORD`, and `DATABASE` values.
- If either replica setting is missing at initialization, `replicaKdb` and
  `replicaDb` alias their primary counterparts. This keeps opt-in endpoints on
  the primary without creating a redundant pool.
- The following read endpoints opt into the replica connections:
  `/plays/stats`, `/stats/player/season`, `/stats/season/advanced`,
  `/stats/game/advanced`, and `/stats/player/success/game`.
- `db` and `authDb` remain available for existing `pg-promise` paths and auth
  database queries.
- Each distinct Kysely or `pg-promise` pool keeps an aggregate maximum of ten
  connections per API container: five per worker with two workers, ten with
  one. The launcher sets internal `CFBD_WORKER_COUNT`; it is not an operator
  setting. Shutdown closes each distinct pool once.
- Refresh generated database types with `pnpm build:db` when schema changes are
  available to the local environment.

## Generated Outputs

`pnpm build` runs `tsoa spec-and-routes`, TypeScript compilation, the Zudoku
static build, and documentation-output verification. TSOA uses `tsoa.json` to:

- scan `src/**/controller.ts`,
- generate routes into `build/routes`, and
- generate the OpenAPI spec into `build/swagger.json`.

Do not edit generated files by hand. Change controllers, types, or `tsoa.json`,
then regenerate. `pnpm docs:build` refreshes only the OpenAPI document before
building and verifying `docs-site/dist`; generated documentation remains
uncommitted.

## Testing

Jest tests are co-located with source under `src/**/*.test.ts`; generated
copies under `build/` are excluded from discovery. `pnpm test` generates TSOA
routes/specs before Jest so generated-contract tests use current artifacts.

`jest.config.ts` caps workers at two and recycles workers that exceed 512 MB
of idle heap between suites. This is not a hard per-test memory limit.
`tsconfig.test.json` enables per-file transpilation so each worker avoids
retaining a full TypeScript compiler program. Full type checking is a separate
`pnpm typecheck` step in CI and remains part of `pnpm build`.

Every suite loads `src/test/setup.ts` before application imports. Its `pg`
guard throws on client/pool connect or query calls and native-driver access;
it reapplies after module resets and survives mock restoration. This blocks
primary, replica, and auth database access through Kysely and pg-promise too.
Database service tests must use explicit mocks or a Kysely `DummyDriver`.
The passing live-database opt-in has been removed; no test loads `.env` to
establish a database connection. Guard regression tests cover both raw drivers
and the application adapters. Local HTTP and the database-free cluster/IPC
subprocess fixture continue to run normally.

## Release And Deployment

`pnpm start` and the Docker image launch `build/src/cluster.js`. The default
worker count is two, capped by available CPU parallelism; optional
`API_WORKERS=1` or `API_WORKERS=2` overrides it. No required environment or
nginx/port changes are introduced. Invalid worker settings fail startup.

The primary uses round-robin connection distribution. Unexpected worker exits
trigger replacements with bounded exponential backoff. SIGTERM/SIGINT stops
replacement, signals workers, and allows active HTTP requests to drain before
closing database and Redis connections. Workers force exit after eight seconds;
the primary kills remaining workers after nine seconds to fit within Docker's
usual ten-second stop window. In-memory EPA/live/scoreboard caches belong to
each worker and warm independently. Two workers increase application memory
usage; they do not eliminate CPU-heavy response serialization.

`.github/workflows/release.yml` runs on pushes to `main`. It installs
dependencies, checks documentation, validates the commit message with
commitlint, runs tests, publishes a semantic-release release, builds and signs a
Docker image, deploys over SSH, announces to Discord, and regenerates the Python
client from the deployed OpenAPI spec. The Python job runs OpenAPI Generator
7.28.0 locally on Temurin Java 17 with the `python-pydantic-v1` generator. It
downloads the pinned CLI JAR from Maven Central, validates the spec version,
and generates the `cfbd` package without using the public generation service.

The C# SDK job applies a private schema-name compatibility alias, generates
with pinned Kiota 1.35.0, and removes stale generated source. It verifies repeat
generation, Release build, local pack, and a JSON round trip before pushing.
Failures fail the job and prevent the SDK push. See
[C# SDK generation](docs/references/csharp-sdk-generation.md) for reproduction,
compatibility guarantees, and local validation commands.

`.github/workflows/codeql-analysis.yml` runs CodeQL for JavaScript on pushes,
pull requests to `main`, and a weekly schedule.

The pnpm version is pinned in `package.json`, `.github/workflows/release.yml`,
and `Dockerfile`; keep all three pins aligned when upgrading. Supply-chain
release-age policy and any approved, version-specific exceptions live in
`pnpm-workspace.yaml`.

Deploy the CBB API deny-only containment before activating either CFB website
credential. The CFB web container and monthly reset job must use the same
service identities configured here. The reset job assigns the exporter a
100,000-call monthly allowance as an operational backstop.

Rotate the two keys independently: provision the replacement, update only the
matching private website runtime value, restart and smoke the affected website
route class, verify an out-of-scope operation returns 401, and then revoke the
old token. For an exporter incident, disable its website relay with
`NUXT_EXPORTER_ENABLED=false`; blacklisting a service user is the API-side
emergency revocation.

## Change Boundaries

- Keep public response shapes stable unless the task is explicitly a breaking
  API change.
- Keep controller annotations, response types, and service return values in
  sync so OpenAPI output matches runtime behavior.
- Keep quota, Patreon gating, and API usage telemetry changes coordinated
  across `auth.ts`, quota middleware, and relevant endpoint docs.
- Update `docs/index.md` when adding a durable source of truth.

## Team season overview

`GET /teams/season/overview` accepts required `year` and canonical school-name
`team` only. Standard bearer access and one-call consumer metering apply; the
page service has exact operation access and retains its quota exemption. The
exporter inherits generated GET eligibility.

The primary Kysely connection executes one bounded team/snapshot LEFT JOIN,
then validates format 1 and all nested payload identities. Missing team/snapshot
returns 404; invalid/unsupported or recognized unavailable snapshot storage
returns 503. Controlled errors use no-store and normal quota refunds. Other
query failures follow normal server-error handling. No play-stat calculation, snapshot generation, or writes occur during requests.
Optional stat-ranking context uses the bounded cohort cache described below. Coverage depends on
services publication/backfill; canonical school renames require rebuilding
stored labels. Services disposable PostgreSQL checks pass; historical source parity and
performance checks remain pending before activation.

The manual `scripts/compare-team-season.ts` helper is invoked by the services
comparison runner, not API startup or Jest. It compares stdin payloads against
all five existing service calculations using the runner's explicit read-only
primary database settings. See the companion services runner README for the
command and the stable-source requirement; this does not validate HTTP latency.

The overview reader formats advanced metrics after validating the stored payload:
PPA (including totals), rates, explosiveness and expected points use at most
three decimal places; yardage averages and points per opportunity use at most
two. Counts and nulls are preserved. Stored calculations retain full precision,
so existing snapshots benefit without regeneration. This formatting is specific
to the overview; legacy endpoints and the source-parity runner remain unchanged.

Season overview responses also join live `record` and `ratings` fields onto the
stored snapshot by canonical team ID and requested season. CORE, SRS and SP+
come from their season rating rows; Elo is the latest non-null postgame value
from a completed game, ordered by start date and game ID. No rating falls back
to another season. Missing rating systems are null; absent SP+ special teams
is null. CORE, SRS and SP+ values are rounded to two decimal places.

The record is a bounded lateral aggregate over the selected team's completed
games, including postseason, using the same winner rules as `/records`.
Games/wins/losses/ties are returned under `record`, and CORE/Elo/SRS/SP+ under
`ratings` (`core`, `elo`, `srs`, `sp`). These fields are read in the same SQL
statement, outside snapshot JSONB, so they update without a snapshot rebuild.
A snapshot is still required; ratings and records do not provide a fallback.

CORE/SRS/SP+ metrics now expose `{ rating, rank }` pairs. `ratings.fpi` exposes
four efficiency pairs (`overall`, `offense`, `defense`, `specialTeams`), not the
FPI points rating. Elo remains a numeric rating without a rank. Missing systems
are null; missing individual metrics have both rating and rank null.

Ranks use unrounded values and SQL competition ranking (`1, 2, 2, 4`) within
the requested season and historical conference division. All metrics rank
higher values first except CORE defense and SP+ defense, where lower is better. Each metric's
nulls sort last and receive no rank. Cohorts include rated teams without a
snapshot; the requested team filter applies only after ranking. Matching
same-division affiliation rows are collapsed; missing or ambiguous divisions
retain rating values with null ranks. All live enrichments remain outside
snapshot JSONB. See [query cost measurements](docs/references/team-season-ranking-cost.md).

## Game schedule and previews

`GET /games/schedule` selects the active regular/postseason calendar window,
then the next known window. Explicit selection requires `year`, `seasonType`,
and `week` together. Stored UTC inclusive-minute ends become exclusive ends
by adding one minute; ambiguous default overlaps return 503. Games follow
kickoff bounds, not their stored week. Either participant may satisfy FBS/FCS
and conference filters. Broadcasts and DraftKings/Bovada odds are batched.

`GET /games/{gameId}/preview` combines validated season snapshots with
independent records, full-cohort ratings, recent results, and series history.
`GET /games/{gameId}/preview/adjusted` reads stored team/player WEPA and kicker
PAAR with Tier 1 gating. Both return metadata only after a known start or
confirmed kickoff. TBD placeholders do not establish kickoff; status caching
adds at most ten seconds to upstream status lag.

Only successful current-team source absence permits previous-season team
fallback. Players, records, ratings, and recent results remain in the game's
season. Optional families distinguish absence from source/validation failures.
Snapshot timestamps are publication times, not games-through cutoffs.
Receiving lists use position-filtered pass involvement, not target share;
adjusted transfers retain the source's season-membership attribution.

Both preview templates have exact Express-to-policy mappings. The page
service has access to all three operations and the adjusted handler's narrow
paid exception; the exporter cannot access adjusted previews. Normal individual
quotas apply once per successful request. All responses are private/no-store,
and unexpected errors are sanitized in every environment.

Feature-local Redis entries retain section timestamps and validate identity
before reuse. Independent base-preview components start their cache reads
together. Adjusted passing, rushing, and kicking share one source query, with
separate ranking and limits per team/category; team fallback runs alongside it.
Each refresh uses at most two source connections. Refreshes use token-owned
locks, two active jobs and sixteen
queued keys per worker, an eight-second assembly deadline, and transaction-local
three-second statement limits. Optional failures shorten cache reuse. Lifecycle
and calendar selection are checked again after waits. No source generation,
production writes, new infrastructure, or migration is required.

See [preview verification](src/app/games/fixtures/game-previews/README.md) for
source evidence, local measurements, and remaining production capacity limits.

The website page service also permits exact `GET /calendar` for the schedule
season/week picker. Calendar metadata does not change schedule selection or
grant access to other operations. Deploy this policy before website schedule
routes that depend on it.

## CBB service containment

The CBB migration adds `CBBD_PUBLIC_PAGE_SERVICE_USER_ID` and
`CBBD_EXPORTER_SERVICE_USER_ID` to production configuration. All four sports'
service IDs must be distinct positive safe integers. CBB service credentials
are rejected before CFB scope classification, successful metrics or quota work;
ordinary shared consumer keys retain their existing behavior. Deploy this
containment before activating CBB service accounts. The
[CBB cutover runbook](../web/docs/runbooks/cbb-api-access-cutover.md) owns the
coordinated rollout; production verification is pending.

## Team efficiency stat rankings

Overview and free game-preview responses include optional `statRankings` for
20 existing advanced rate/average metrics per unit. The fixed catalog in
`seasonStatRankings.ts` ranks stored precision by source season and season-valid
division, with metric-specific sample eligibility, competition ranks, and
average-position tie percentiles. Missing power-rush counts suppress only power
context. Snapshot format 1 and existing endpoint/access contracts are retained.

`seasonStatRankingCache.ts` shares one ten-minute cohort per season across both
pages using the existing preview cache factory under a separate namespace.
The bounded read projects advanced JSON only; it never aggregates plays.
Preview enrichment runs after component cache reads, with one shared maximum
three-second deadline, before the final game-status check. Overview and preview
attach context only when team, source season and snapshot publication time
match; absolute expiry is preserved. Failure returns null context without
changing base-stat availability. Deployment and production regeneration remain
separate operations; see the canonical web team-stat-rankings specs.

## Punting

Punting routes read `punt_play`, which the services punting writer fills with
one normalized, attributed row per punt during live post-processing and
backfill. Each request uses one read-only repeatable-read snapshot with three
bulk SELECTs: game participants, season affiliations, and stored punts by
`game_id`. Team aggregates read `punt_play` alone; only plays join `play`.
Games without stored punts are omitted from aggregates. Requests never parse
play text, repair data or call a provider. See the
[punting README](src/app/punting/README.md).

## Passing team seasons

`GET /passing/teams/season` for FBS without a season type, or with `both`, reads
`team_season_snapshot.payload -> 'passing'` for the season-valid participants in
scope and projects stored CPOE through the season's selected model, like season
overviews. The response comes from snapshots only when every in-scope
team-season with pass plays has a valid format-1 snapshot whose conference
matches; unsnapshotted participants trigger a bounded pass-play probe. Any gap
serves the live read below for the whole request rather than a partial result.
Snapshots aggregate all season types, so `regular` and `postseason` always read
live. Other divisions also read live, because only FBS snapshots are rebuilt
daily (see [Rushing reads](#rushing-reads)). Snapshot CPOE reflects the
predictions current when services last rebuilt that team-season.

The live read uses a read-only repeatable-read transaction for
three bulk SELECTs: filtered season-valid game participants, unchanged ordinary
passing aggregates, and current CPOE predictions. The scoped prediction read
first excludes games without any stored predictions, but obtains probability
values only from `pass_play_cpoe_current`. It retains the view's source/model
validity checks. In-memory CPOE aggregation preserves game/team attribution,
conference grouping multiplicity, model consistency, defensive sign and final
rounding. The shared snapshot prevents source or policy changes between reads
from producing inconsistent results. A transaction-local JIT setting avoids
compilation overhead and resets before the connection returns to the pool.
See [performance verification](docs/references/passing-season-performance.md).

## Passing player seasons

`GET /passing/players/season` uses the same snapshot discipline in one
read-only repeatable-read transaction: the unchanged production aggregate,
then current-prediction CPOE read from the predictions outward. That second
read resolves each predicted attempt's passer with the same role rules, groups
by season, passer, offense team ID and model version, and only then joins team
and conference to group by school and conference. Rows merge in memory by
season, passer, school and conference. Joining predictions to every season
attempt instead let small row estimates on both sides produce a nested loop
over all pairs, and full-season requests exceeded the 60-second statement
timeout. Team and conference filters only narrow the prediction games; the
merge key excludes CPOE for groups the production aggregate filtered out.
Other passing routes retain their existing queries.

## Rushing reads

`GET /rushing/teams/season` for FBS whole seasons (no season type, or `both`)
reads `team_season_snapshot.payload -> 'rushing'` with the same participant,
affiliation, gap, fallback and FBS-only rules as passing team seasons, and
serves the stored rows unchanged. Only FBS snapshots are rebuilt daily; on
October 26, 8 of 94 FCS 2025 snapshots, built on September 22, no longer matched
the live aggregate. `regular` and `postseason` also read live. The live
aggregate pairs every play with both game teams before its per-play work, and
`rush_play` covering only recent seasons leaves the planner far below actual row
counts, so full seasons took 5–11 seconds live against under a second from
snapshots.

Rushing plays, player seasons and player games start a team scope from that
team's games (`game_team`) and a rusher scope from the athlete's rush and sack
`play_stat` rows. Both are exact supersets: every rush play's offense and
defense participate in its game, and every guarded rusher holds one of those
stats. The original predicates still filter. Each join sits directly after
the table it narrows; these queries exceed `join_collapse_limit`, and the same
condition written as a later join or `WHERE … IN` was applied too late.

## Advanced season stats

`GET /stats/season/advanced` shares whole-season results through the existing
`REDIS_URL` connection, keyed by year, classification and garbage-time
filtering. A successful result is fresh for 60 seconds from calculation.
Workers share identical local requests and keep the eight most recent results
in memory with their original expiry. If Redis is unavailable, this local
cache continues to serve and refresh results.

On a shared miss, one worker takes a 90-second Redis lease. Other workers wait
up to 30 seconds for that result, then return HTTP 503 with `Retry-After: 5`
if the refresh is still running. A worker that loses its lease cannot overwrite
the new owner's result. Redis operations time out after 250 milliseconds.
Team and week filters use the live queries. The service awaits the three
submitted replica queries directly, then reads havoc totals. Authentication
and quota handling apply to each request, including cache hits.

To shed load during an incident, set `PAUSE_ADVANCED_SEASON_STATS=true` on
each API container and recreate it with the updated environment. The route
then returns HTTP 503 with `Retry-After: 60` and `Cache-Control: no-store`
before authentication, quota accounting, or queries. Check the public route
for the 503 and monitor replica statement counts as outstanding work drains.
Unset the flag and recreate the containers to resume service.

## Player season stats

`GET /stats/player/season` (and the player overview that reuses it) aggregates
the scoped `game_player_stat` rows once, in a materialized `stat_totals` CTE
with one row per player, team, category and stat type. Each total keeps the
filter its consumer previously applied to raw rows, so values are only cast
where they were before, and type names are unique within a category. The six
result families (totals, longs, made, attempted, averages and percentages)
then read those totals instead of each rescanning the season. On October 26,
alternating runs under the same load cut database time 2–10× for category,
conference and team scopes and roughly in half for full seasons, with
identical responses.
