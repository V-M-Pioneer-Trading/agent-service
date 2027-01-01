# CLAUDE.md

Contributor and agent notes for agent-service. The README explains what the service is and
why; this file is what you need to change it safely.

The service is TypeScript (Node 24, Express 4, tsoa, mysql2). It replaced a Go implementation
at the cutover (agent-service#38, meta#103, auth-design.md decision 23), and its behaviour is
pinned to that implementation's by the black-box suite in `contract/`. Many comments say
"like Go"; read them as "as the contract suite pins it", and never edit `contract/` to make
code pass.

## Commands

| Task | Command |
|---|---|
| Install | `npm ci --ignore-scripts` (never plain `npm ci`, never `npm install` in CI) |
| Typecheck / build / test | `npm run typecheck` / `npm run build` / `npm test` |
| Lint | `npm run lint` (`eslint . --max-warnings 0`, the shared `@v-m-pioneer-trading/eslint-config`, meta#105; a step of the `test` job after the typecheck). No baseline: fix the code, or add an `eslint-disable-next-line <rule> -- <why>` that says why (a disable with no reason, or one that disables nothing, is itself an error). `contract/` and `src/generated/` are not linted. A script that uses `require()` is named `.cjs` (with a `.d.cts` for the tests that import it), not disabled |
| Integration tests | `TEST_MYSQL_HOST=127.0.0.1 TEST_MONGODB_URI='mongodb://127.0.0.1:27017/?directConnection=true' npm test` (CI does; `docker compose up -d mysql mongo` locally; the MongoDB tests drop database `agent`) |
| Regenerate the OpenAPI spec | `npm run openapi` (CI fails on drift in `openapi.json`) |
| Dependency allowlist | `npm run check:deps`; a new direct dependency needs a line in `allowed-dependencies.txt` |
| Contract suite against this build | `npm run build`, then `node scripts/run-contract.cjs` (runs `contract/` unchanged with `CONTRACT_COMMAND`; set `CONTRACT_IMAGE` to use an image). Needs a MySQL and a MongoDB: `CONTRACT_MYSQL_*` and `CONTRACT_MONGODB_URI` as in `contract/README.md`, and a fresh database |
| Production probe | `node scripts/cutover-probe.mjs --dry-run` lists the checks; a real run needs `OPERATOR_TOKEN` (see the script header). Prints status codes and member names only, never a token. `cutoverProbe.test.ts` runs it against a stub |
| Run locally | `PORT=8080 AUTH_INTROSPECTION_URL=http://localhost:8082/auth/v1/introspect AUTH_INTROSPECTION_SECRET=local-dev-introspection-secret npm start` (after `npm run build`) |
| Start the stores only | `docker compose up -d mysql mongo` |

CI is `.github/workflows/container.yml`. Required checks on `main` (enforce_admins on):
`test`, `image`, `contract`. A job must keep exactly those names. The deploy job (`docker`)
needs `test`, builds the root `Dockerfile` for arm64, and only on the tip of `main` tags
`:latest` and redeploys through SSM; a `v*` tag pushes `sha-<tip>` and deploys nothing.
The image is `node:24-slim` build stages on a `gcr.io/distroless/nodejs24-debian13` runtime (the debian12 tag is
frozen at Node 24.14), all three pinned by digest and moved by Dependabot; never drop a digest or go back to debian12.

* **Skip list.** `contract-skip.txt` is empty: the whole contract suite runs and has to pass, bar the
  one case the suite skips itself (`dynamic-skips=1` in `contract-skip.expected`: the swagger page
  names no spec URL because the spec is embedded in it). The mechanism stays: a listed pattern is a
  regex matched like `--test-skip-pattern`, `scripts/run-contract.cjs` runs the whole suite unfiltered
  and judges it, a case off the list must pass, a case on it must not (bar the vacuous ones in
  `contract-skip-passing.txt`), a pattern that matches nothing fails, and the measured numbers must
  equal `contract-skip.expected`. Never add a line for a case that fails for another reason.
* **Auth.** Routes are declared in `src/auth.ts` (`routePolicy`); tsoa's generated routes are
  registered through `declaring()`, which puts the clerk-client declaration first and refuses to start
  on a route with no entry. The app is also `secured()`, so a route registered anywhere else without a
  declaration refuses startup too. `AUTH_INTROSPECTION_*` are validated in `src/config.ts` (the verdicts
  are recorded in `config.test.ts`) and the URL must be fetch-identical: clerk-client calls
  `fetch(url)`, and WHATWG URL rewrites or rejects URLs the old implementation sent as written.
  clerk-client's own loader is not used.
* **HTTP artefacts.** `src/http/muxCompat.ts` reproduces gorilla/mux and net/http (400 on a bad escape,
  301 path cleaning, decoded-path routing, bare 405 / `404 page not found`), before any Express default;
  `json.ts` writes `application/json` with no charset, `cors.ts` four constant headers. Express runs case
  sensitive and strict (no trailing slash). No body parser is mounted: handlers read bodies themselves
  (contract README notes 19-30: int64 beyond 2^53 kept exact, RFC 3339 normalisation, case-insensitive
  member names, one JSON value then the rest ignored, Content-Type never checked, 1 MiB cap, validation
  before any gateway call but after auth). `express.json()` and tsoa's own body validation would answer first.
* **Gateway errors.** `src/gateway/errors.ts` is the mapping for st-gateway's answers; the fixture
  (`contract/fixtures/gateway-errors.json`, pinned by sha256, a copy of `meta/fixtures/gateway-errors.json`)
  is driven through it by `gatewayErrors.test.ts`. Failures are thrown (`UpstreamError`,
  `UnreadableAnswer`) and relayed by the app error handler in `server.ts`.
* **Gateway client.** `src/gateway/client.ts` is the only outbound HTTP: `GatewayClient`, redirects
  followed by hand (10 requests, then 504; `fetch`'s own follow would stop at 20 and strip Authorization
  on any origin change). Authorization goes only to the original host or a subdomain, and once a hop has
  left that domain it stays off, also if a later hop comes back (CVE-2024-45336); hosts compare as
  written, and Authorization goes only where both `gateway/location.ts`'s reading of the `Location` and
  the URL actually fetched say it may. `location.ts` reads a `Location` like Go's `url.Parse` and hands
  fetch a URL assembled from the parts (`scheme://host/path?query`), never the reference itself, because
  WHATWG reads several of them differently. A caller who hangs up cancels the call (`CallerGone`: nothing
  is answered or logged as a gateway failure) and a reconcile walk makes no further calls. Answers are
  decoded by `gateway/decode.ts` (schemas in `gateway/schema.ts`) on top of the lossless parser
  `gateway/json.ts`: int64 is bigint, a missing list is null, names fold like Go's. What the SpaceTraders spec
  types as `number` (a ship component's `condition`/`integrity`, 0..1) is `float64`, a JavaScript number
  written back as Go writes a float64 (`goFloat`); Go had it as int64 and 502'd every worn ship (#62). Stricter than the old
  implementation, on purpose: with a single-label or IP-literal gateway host only that exact host gets
  Authorization, and a hop from https to http never carries it. Times follow Go 1.25's lenient
  `time.Parse` (see `decode.ts`); an offset of a day or more is read but unencodable, and the answer is
  200 with an empty body (`UnencodableTime`). Known redirect deviations are listed in the contract README.
* **The copy reads the game only in a reconcile** (`getMyAgent`, `getMyShipsPage`, `getMyContractsPage`). The six live read
  routes (`current-agent`, `agent`, `ships`, `ships/{s}`, `contracts`, `contracts/{id}`) were retired in meta#306: they are 404 like any
  unrouted path. Never add a route that reads the game for a caller; readers read `/copy/...`.
* **The stored copy** (`src/copy/`, meta#297): game data kept on our side, read through `GET /copy/...` (never a call to the game),
  kept current by `apply` (one path table, `ACTIONS`, for every action family; `POST /copy/apply` for fleet-service's answers, and the
  accept, fulfil, purchase ship and trade routes call it in process after the history write, never failing the action; a
  construction supply is the one row whose path is not under `/my/` and whose ship comes from the request body) and corrected by
  `reconcile` (single flight; walk at `limit=20` with no page cap, ended by dedupe, a page with nothing new and the total; one transaction, on
  one in-process mutex shared with `apply`). Rows are `doc` text written by `stringifyJson` and read through the decoder, never as the
  store's own objects. **This service starts a reconcile by itself only after a game reset** (meta#415, below), **at its start and after an
  unwritten action** (below); the other triggers live in automation-service. The one other game read the service makes by itself is the rank's walk (meta#525, `rank/`). The six copy reads are tier `none` (meta#199: a visitor is served, a presented bad token is a 401; `publicReads.test.ts` pins the set and the write refusal); no route is `session` since meta#306 retired the live reads (the tier stays in `declaring`). Differences follow spec gate item 5 (`copy/reconcile.ts`
  `shipFields`, `contractFields`); time-moved values are worked out at read (`copy/read.ts` `shipAt`). The copy is in MongoDB (`copy/mongoStore.ts`, meta#574; `SqlCopyStore` is unused and goes
  with MySQL): a process serves what it holds, asking nothing, until it next writes the copy (`LedgerDatabase.copyVersion`), and asks
  again every `ASK_AGAIN_MS` (60 s) at the latest; then the version in the state document says what is new. So **every write
  of the copy goes through `transaction`**, which bumps both; a row written without it is never seen. Rollback: see README.
  **No read from before an answered action** (`copy/behind.ts`): `apply` marks what the answer touches before it awaits
  anything; while the mark is there a read of it waits for the write (`READ_WAIT_MS`, only for marks set before the read began)
  or answers 503, until the write is stored or a reconcile whose walk began later has stored the game's state. `Copy.catchUp` is
  the one state machine for a failed mark or a wanted first load: probe the store (`CopyStore.probe`) every `CATCH_UP_MS`, then
  reconcile, so an outage costs no game call. The marks are memory only, so `Copy.start` (server.ts) marks everything until the
  first reconcile. A new read of the copy goes through `CopyReader.current`.
* **A game reset and the copy** (meta#415, `copy/universe.ts`, the one place that decides it). The state's reset date is the
  universe the copy belongs to; a later date from `authStatus.ts` empties the copy and `last_reconciled_at` in one transaction on the
  copy's mutex. No flag: a date without an agent is a replacement still to be done, so it outlives a failed walk and a restart,
  and the reconcile that does it is an ordinary first load (no difference). `Copy.watchUniverse` checks at start and every 60 s,
  and runs that reconcile with no `Authorization` (st-gateway injects the token, background). A copy never loaded is not asked
  about. A walk during which the universe moved, or whose own status read shows a later one, stores nothing and is walked again
  (no ledger compare for it). Keep the watch free of game calls when nothing is pending, and a status read bounded as a whole
  (connection and body): the contract harness fails on a stray call.
* **The money ledger** (`src/ledger/`, meta#474): one entry per movement of credits. A movement is read off the answer by its
  row in `ACTIONS` (`copy/apply.ts`, `Parts.movement`), so there is one path table; `Ledger.record` decides sign, class, ledger,
  opening and identity, and never rejects. `apply` calls it under the copy's mutex, in its own transaction before the copy's
  write: an entry is written also when the copy is not loaded or drops the answer as old, and neither write can cost the other.
  A ledger is one agent symbol plus headquarters (an answer without both makes no entry), opened by its first movement
  (opening = credits after - amount). Whether a later answer happened before that one: by the two game times, `opener_game_time`
  being the opener's; where one is missing, by `counts_since` and, within `ANSWER_WINDOW_MS` of it, the balances. Each drop is
  logged. The members only the ledger reads are decoded apart (`Action.money`): one that cannot be read leaves no entry, and
  the copy is updated all the same.
  `accounted_credits` is opening plus the sum of the entries, set in the entry's transaction. The work label (`http/label.ts`, headers `X-Work-Kind`, `X-Work-Cycle`,
  `X-Work-Contract`, and the route of the work in `X-Work-From`, `X-Work-To`, `X-Work-Good` (meta#492, each optional on its own,
  only with kind and cycle)) is read by the handlers before the hand-control gate and the game call, and never goes to st-gateway.
  The route is stored on the entry (`route_from`, `route_to`, `route_good`), added by `ADDED_COLUMNS`, nullable.
* **The ledger against the game** (meta#474). A reconcile asks `authStatus.ts` for the universe's reset date after its walk and
  before the mutex, then, after `settle` and under the same mutex hold, calls `Ledger.compare` with the agent it read. It works
  on the ledger of the read's agent symbol and headquarters that has not ended, never on the newest one. A date later than a
  ledger's sets its `ended_at`, whoever's it is (an undated one is left alone); the next answer opens a new ledger, and an
  answer received before `ended_at` still goes to the old one. The read is stored (`checked_*`) and placed in the game's chain of
  balances (`ledger/settle.ts`, which says the rules); a gap is one `difference` entry. A movement received up to 30 s after the
  read holds the ledger against it again, so an answer the read had counted gets an opposite `difference`: readers **sum**
  differences, never count them. `Ledger.record` returns the balance the ledger vouches for and `apply` writes that into the
  stored agent, so a delayed answer does not put an old balance back. Only a running ledger vouches, and an older answer changes
  only a row with the same headquarters. Two things confirm the accounted balance: a movement received in the last 30 s that
  left it and did not happen before this answer, or the last read, when this answer's settlement placed every movement. A read
  that does not contain the ledger's opening movement is not compared.
* **Earnings** (`ledger/earnings.ts`, meta#475, meta#492): six public reads under `/earnings`, stored data only. Only the current ledger is
  read (the stored agent's, not ended). Terms: a window is **covered** when that ledger counted from its start; uncovered money
  with no entry is null, not 0. Earnings are class `work`; `investment` stands beside them (the class is set when the entry is written, `classOf` in `ledger/index.ts`; the one thing read from a label is the kind `construction`, which makes a cargo purchase an investment, meta#589). **Unattributed** is unlabelled work from
  before the first labelled entry in any ledger (`labelledSince`), `byHand` from it on. **Unexplained** is the sum of the
  `difference` entries (summed, never counted), in the fleet read only. A contract's `spent` and `net` are null unless its accept
  is in the ledger and labelled and its fulfil, if any, is labelled too (`spendingKnown`, the one place); hand purchases inside a
  contract the autopilot accepted and fulfilled are not seen. Sums are made in the store (`LedgerStore.sums`, an aggregation with a
  facet per window); the fleet read asks for 24 hour windows at a time. One earnings read runs at a time (its own `ReadQueue`), so
  public visitors cannot take the pool from the trades (`GET /earnings` of a service queues apart, `Earnings.apart`); `MAX_WAITING_READS` wait and one more is a 503, and a waiting read whose caller
  left is dropped. A read is one `snapshot`, and inside it only `tx` is used.
  Indexes: `(ledgerId, movementKey)` unique, `(ledgerId, receivedAt)`, and `(ledgerId, labelCycle)` for the routes read and the
  cycle read.
* **Earnings per route** (`ledger/routes.ts`, meta#492): `GET /earnings/routes?window=1h|6h|reset`. A route is
  `(kind, from, to, good)`, exact text. A cycle is never split: `routeOfCycle` picks one route from all its entries and its
  report (names `to` before none, then most income, then named last) and never looks at the kind. The rest is `not-named` (per
  kind), `by-hand`, `unattributed`. Rows and total come from one pass over one list, so they add up. Here the rows go to Node
  and are folded there, not summed in SQL (one statement was six times slower on a week, and the rule stays in one place).
  A week's ledger is some hundred milliseconds of work on the event loop the ship actions use (meta#524), so its rows are
  mapped, folded and written to text in steps (`ledger/steps.ts`, `STEP_ITEMS` to a turn), and there is one answer per window:
  callers share the read that waits or runs, and its bytes are served again for `KEPT_MS` (30 s, `http/sharedReads.ts`;
  `ROUTES_KEPT_MS`, 5 s, for a store without `version`; `end` says when it was
  worked out). It is for one agent and one current ledger, which with a store that has `version` is a matter of writes, else is looked up on every call (once for all
  who ask at the same moment), so a reset is never answered from before it. A failed read is not kept.
  So at most three are queued. One who joins counts against
  `MAX_WAITING_READS` like a waiting read (else 503), and the answer is written to JSON once, inside the read: every caller
  gets those bytes (serialising per caller, back to back, held up the trades for seconds).
  **Finished cycles** (`POST /earnings/cycles`, `fleet:control`, body `startedAt`, the label and route in the same headers): one
  row in `ledger_cycle` per cycle and ledger, the finish being when it was received, the first report kept. It asks nobody,
  writes no entry and takes neither the copy's mutex nor the earnings queue. 204 and nothing stored without a running ledger,
  or when it began before `counts_since`.
  Known limits: a lost report only undercounts; a task that survives a universe reset can still spend under its old route, and
  that money stays in that row; `reset` grows by 168 steps a week if a reset is never noticed.
* **Known limits of the ledger.** All but the reset ones are repaired by the next reconcile that starts after the answers are in.
  - An answer lost and another one late over the same read, or movements whose amounts bring the balance back exactly, cannot
    always be placed: usually nothing is written until the next reconcile. If a missing answer makes a wrong place look right,
    a `difference` is written and the next reconcile adds the opposite one; both stay, their sum is right.
  - After a lost or late answer the stored agent's credits can be wrong until the next reconcile or a later answer.
  - A movement without a game time (accept, fulfil) from before the opening, received up to 30 s after it, is counted when
    another movement lies between it and the opening. A `difference` takes it back.
  - The other way round, a movement from after the opening is left out when it was received before the opener, or when it left
    the opening balance and another movement was still under way. A `difference` then stands for it, and in the earnings reads it
    is `unexplained`.
  - Reset: an old-universe answer received after the new universe was read replaces the stored agent until the next reconcile
    (as before the ledger).
  - Reset with the same agent symbol and headquarters: the ledger notices only at the next reconcile (after meta#415 the one
    the copy's watch starts). Until then new movements go to the old
    ledger and stay there. Without a readable reset date, or while the ledger has no date yet, it is not noticed at all: the
    jump in credits is then one `difference`.
  - Whatever calls the game past our services (spacetraders-mcp-server) appears only as a difference.
* **Controllers** write their answers themselves (`controllers/support.ts`): tsoa would 204 a null list and
  cannot print a bigint. `controllers/models.ts` is the spec's view of the same shapes, and a type
  assertion there fails the build if it drifts from the decoder. Path symbols are read from
  `lastSegmentOf(req)` (the exact decoded bytes, kept by muxCompat) and re-escaped with `pathEscape`, so
  bytes that are not UTF-8 survive; a variable followed by a literal (`/ships/{shipSymbol}/sell`) is
  `segmentFromEnd(req, 1)`.
* **Bodies and queries are read by the handlers**, never by Express or tsoa. `http/body.ts` takes the first
  JSON value (`parseFirstJson`), never looks at Content-Type, answers `http: request body too large` past
  the cap; `decodeFirstValue` binds it with the gateway decoder's rules, and a refusal is the 400
  `invalid request body: <why>`. `http/query.ts` reads the query; Express' query parser is switched off
  (`app.set("query parser", false)`) so tsoa's `@Query()` parameters, which only document the route in
  OpenAPI, see nothing and validate nothing; the same goes for the optional `@Body()` parameters.
  `writes.test.ts` pins that tsoa never answers first. Validation comes after auth and before any gateway call.
* **MySQL** is `mysql2` with raw SQL and no ORM; `db/sql.ts` is the only module that imports it and the only
  door (`Sql`), which unit tests replace with `testSupport/fakeSql.ts`. Statements run prepared. The session
  is UTC (`SET time_zone='+00:00'` on each new connection) and times are sent as UTC text, microseconds
  truncated (`db/time.ts`); MySQL rounds a TIMESTAMP(0) and refuses what is outside 1970..2038 itself.
  BIGINT comes back as a string (`supportBigNumbers` + `bigNumberStrings`) and goes in as decimal text, so
  nothing passes through a double; a `LIMIT` is sent as text for the same reason. Pool: 16 connections, 16
  idle, none older than 3 minutes (checked at checkout), 15 pings 2 s apart at startup, all before any port is
  bound. `db/migrate.ts` is the schema, shared unchanged with the earlier implementation (a rollback to it
  must keep working).
* **The history is in MongoDB** (meta#573, database `agent`): `db/history.ts` is the interface and the answers' shapes,
  `db/columns.ts` what MySQL's columns refused and rounded, `db/mongoHistory.ts` the store, `db/mongo.ts` the settings
  (SRV host with AWS IAM, else a URI; constants for the timeouts and the pool of 5). Nothing connects before `listen`.
  `client.connect()` is called before first use on purpose: after a failed first connect the driver never reconnects by
  itself. Reads wait for the one-off copy (`db/historyCopy.ts`, marker in `migrations`). No request waits longer than `DEADLINE_MS` (3 s, `db/mongo.ts`): a write past it counts as failed, goes on, and logs
  its outcome with the row. A trade or delivery row not taken is kept and stored later
  (`db/heldQueue.ts`, shared with the ledger, meta#631): the caller still gets the failure, the `_id` set before the first
  try keeps it single. Only an error that can pass is tried again; else the row is dropped, logged and counted. Driver errors become
  `HistoryUnavailable`, whose message goes to the caller and whose cause (it can name the host) goes only to the log.
  Unit tests use `testSupport/memoryHistory.ts`.
* **The ledger and the rank are in MongoDB** (meta#574): `ledger/mongoStore.ts`, `rank/mongoStore.ts`, collections and
  indexes in `db/ledgerCollections.ts`, and `db/ledgerDatabase.ts` as their one door: until the one-off copy
  (`db/ledgerCopy.ts`) is done a read fails and a write waits, writes take turns, a write past `DEADLINE_MS` goes on and logs
  its outcome. `transaction` is for writes (it stands in the writers' line), `snapshot` for reads. A transaction's function
  may run again. Entry and ledger ids are numbers from `counters`, taken in the same transaction, and go on from MySQL's
  highest. `SqlLedgerStore` and `SqlRankStore` are no longer used by the service; they go with MySQL.
  **A store call may never end** (`db/within.ts`): the writers' line, the copy's queue (`APPLY_WAIT_MS`) and the one-off
  copy each have their own limit, and a booking the store did not take is held and written again (`Ledger`), which is safe
  only because a movement has one key per ledger. **No wire compression**: with it a dropped connection hangs the call.
  **What a read moves is limited** (the cluster caps its transfer): sums are aggregations, and
  `routeEntries`/`routeCycles` answer from an in-process mirror of the current ledger that asks for `_id` after the last one
  seen. That is sound only because entries and cycles are never changed or deleted and take their numbers inside the
  transaction that adds them; keep both true. Identical earnings, route and rank reads share an answer (`SharedReads`) that
  the store's `version` drops at every write, so **every write must go through `LedgerDatabase.write`**; another writer on
  this database would make answers stale for `KEPT_MS`. A read that would move rows with
  the ledger's size needs a bound in `ledgerTransfer.integration.test.ts`.
* **The server** is `http.createServer` with `connectionsCheckingInterval: 1000` (Node's default of 30 s
  makes the 10 s header timeout 10 to 40 s) and `headersTimeout`/`requestTimeout`; an answer that leaves the
  request body unread closes the connection (`closeWhenBodyUnread`: no listener on the socket, which would
  detach it from the parser and wedge a connection other callers share behind a proxy). A caller that is too
  slow is closed without a 408. `100 Continue` is sent by `http/body.ts` when a handler starts reading. The
  five Swagger assets are read into memory at startup and answered from there (a file stream per response
  blows memory up when a caller pipelines requests and never reads). `connections.test.ts` pins both on real
  sockets; `mysql.integration.test.ts` runs against a real MySQL with the server's global time zone moved to
  +05:00, so a session not pinned to UTC fails in behaviour. Node's heap still grows under pipelining
  clients: the memory cap is the host's (`--memory` in infrastructure's bootstrap document).
* **History is best effort** (`persistence.ts`, invariant 5): a failed write is logged and the answer still
  goes out; the store keeps the row for later, in memory only. Cargo trades take the ship from the path, a ship purchase from the answer, `occurredAt` from the
  answer or now when it is the zero time; an empty 2xx records a zero row. A path symbol that is not UTF-8
  cannot be a JavaScript string, so it is a refused insert and a query parameter is passed as bytes.
* **Swagger UI** is `swagger-ui-express` over the committed `openapi.json` (copied next to `dist/` in the
  image), mounted by `swagger.ts`. `/api/agent/swagger` without the slash is `404 page not found`, as is any
  method but GET and HEAD. The slash path serves the page itself, `HEAD` is served, the spec is embedded in
  `swagger-ui-init.js`. Only our page, `swagger-ui-init.js` and the files in `ASSETS` are served;
  swagger-ui-dist's own `index.html` and `swagger-initializer.js` (the Petstore demo) are `404`.
* **Known deviations** from the old implementation: ship component `condition`/`integrity` are float64 (#62);
  `deliveredAt` has millisecond precision; MySQL's error text
  in a 500 body or log line is mysql2's (a history failure says `the history store is unavailable`); forwarded JSON is not HTML-escaped; three or more repeats of one list
  key with a shorter middle one decode differently (stale-slice quirk, not reproduced).

## Module map

| File | Owns | Depends on |
|---|---|---|
| `src/server.ts` | Process lifecycle: config read, dependency construction, HTTP server, error handler, Swagger mount | everything below |
| `src/config.ts` | Environment variables and their validation; `AUTH_INTROSPECTION_*` | stdlib |
| `src/auth.ts` | `routePolicy` (the authorization table), `declaring()`, `secured()`, `fleet:control` | clerk-client |
| `src/controllers/*.controller.ts` | The routes, tsoa-annotated; they shape requests and responses | `gateway`, `db`, `persistence`, `copy`, `ledger` |
| `src/controllers/support.ts`, `models.ts` | Answer writers, path-symbol helpers; the spec's view of the shapes | `http`, `gateway` |
| `src/handControl.ts` | The autopilot gate: `requireHandControl(req, ship)`, `createFetchVerdict`, the 409/503 refusal (answered as JSON by the app error handler). Called by every route that acts on one ship, after body validation and before the gateway | `clerk-client` (`kindOf`), `http/muxCompat` |
| `src/copy/` | The stored copy of agent, ships and contracts (meta#297): `index.ts` (`Copy`: read / apply / reconcile / status), `read.ts`, `apply.ts` (the path table of action families), `reconcile.ts` (the walk and the compare), `store.ts` (the `CopyStore` interface and the old `copy_*` tables), `mongoStore.ts` (MongoDB), `mutex.ts` | `gateway`, `db`, `ledger`, `authStatus` |
| `src/ledger/` | The money ledger (meta#474): `index.ts` (`Ledger`), `settle.ts` (a read of the game against the movements), `store.ts` (the `LedgerStore` interface and the old MySQL tables), `mongoStore.ts` (MongoDB), `earnings.ts` (`Earnings`, the public reads, the cycle report), `routes.ts` (the per-route fold, meta#492) | `db`, `copy/mutex` |
| `src/http/readQueue.ts` | `ReadQueue`: the limit of a public read of our own database, one at a time, `MAX_WAITING_READS` (copy: `MAX_WAITING_COPY_READS`) waiting, else 503 | `copy/mutex` |
| `src/rank/` | Our rank by credits (meta#525): `index.ts` (`Rank`: hourly walk of `GET /agents`, background lane, only while st-gateway's queues are empty), `store.ts` (the `RankStore` interface and the old `rank_state` row), `mongoStore.ts` (MongoDB). `GET /rank` is stored data only | `gateway`, `db` |
| `src/authStatus.ts` | The universe's reset date from auth-service's public status (2 s, no retry, unknown on any failure); the URL is `AUTH_INTROSPECTION_URL` with `/status` for `/introspect` | stdlib |
| `src/gateway/` | The only outbound HTTP to st-gateway: `client.ts`, `decode.ts`, `schema.ts`, `json.ts`, `location.ts`, `errors.ts` | stdlib |
| `src/db/` | `sql.ts` (mysql2 door), `setup.ts` (startup wait), `migrate.ts` (DDL), `time.ts`; the ledger and rank: `ledgerDatabase.ts`, `ledgerCollections.ts`, `ledgerCopy.ts`; the stored copy: `copyCollections.ts`, `differenceCopy.ts`; the history: `history.ts`, `columns.ts`, `mongo.ts`, `mongoHistory.ts`, `historyCopy.ts`; shared with the ledger: `heldQueue.ts` | `mysql2`, `mongodb` |
| `src/persistence.ts` | Best-effort history writes after the game confirms | `db` |
| `src/http/` | muxCompat, body, query, json, cors | stdlib |
| `src/swagger.ts` | Swagger UI over `openapi.json` | `swagger-ui-express` |
| `src/generated/` | **Generated** by tsoa (`npm run codegen`); never hand-edit, not committed | — |
| `openapi.json` | **Generated** and committed; `npm run openapi` | — |
| `contract/` | The black-box suite (own `package.json`); never edited to make code pass | — |

### Dependency rules

* `db`, `gateway` and `http` never import `controllers`. `db` and `gateway` never import each other; they are
  joined only in controllers, `persistence.ts` and `copy/`.
* Only `gateway/client.ts`, `handControl.ts`, `authStatus.ts` and clerk-client make outbound HTTP calls. `authStatus.ts` is one public read, carrying no credential, made by each reconcile and, only for a loaded copy, at start and every 60 s (`Copy.watchUniverse`, meta#415; the contract suite loads no copy and fails on any other call to auth-service). `handControl.ts` is the autopilot gate (meta#191): one loopback GET to automation-service per operator hand trade, never carrying the caller's Authorization; it is the one read about a caller's action, so do not copy it. A new upstream call to st-gateway is a method on
  `GatewayClient`, not a `fetch` in a handler.
* Only `db` writes SQL. Handlers call named functions, never build queries.
* Nothing in this module parses, decodes or logs a token, or logs the introspection secret. No JWT library is
  a dependency, in code or in tests.
* Direct dependencies are exactly `allowed-dependencies.txt`, installed with `--ignore-scripts`.

## Invariants

Stated so a violation is recognisable in review:

1. **No SpaceTraders credential exists in this service.** Not as a header, a parameter or a field. st-gateway
   injects it (auth-design.md decision 5). Anything that reintroduces one is a regression, not a feature.
2. **`Authorization` is always the Clerk session, and it is forwarded verbatim.** It is read in exactly two
   places: clerk-client's guard, and the gateway call that relays the caller's header to st-gateway (decision 2).
   A handler that reads `Authorization` directly is wrong.
3. **The access tier is declared in `routePolicy`, never inside a handler.** A route with no entry refuses
   startup; a route answering a mutating method that declares `none` or ignores credentials refuses startup; a
   route added outside tsoa without a declaration refuses startup too. `policy.test.ts` pins the whole table
   against `openapi.json`.
4. **Every SpaceTraders-backed route is `session` or a scope** (the stored-copy and earnings reads are `none`: they never call the game), and relays the caller's session. A route that
   sends st-gateway no session lands every call in the background lane.
5. **History writes never fail a request.** The upstream call has already changed game state that cannot be
   rolled back. `persistence.ts` logs and returns.
6. **List endpoints return `[]`, never `null`.**
7. **The migration is idempotent and runs on every boot.** Any statement added must be `IF NOT EXISTS` or
   guarded by an `information_schema` check. It must stay readable by the previous implementation.
8. **Every path segment sent upstream is escaped (`pathEscape`).** An unescaped `../` steers the gateway at a
   different proxy path.
9. **Configuration errors fail before any port is bound**, with a message naming the variable and never the secret.
10. **This service decides one upstream verdict and relays the rest.** "st-gateway did not answer me" is a `504`;
    every status the gateway did send is relayed unchanged, with its `error.message` and pacing headers. `502`
    means only "answered with something this service could not decode". Normative across all three gateway
    clients: `meta/docs/design/upstream-errors.md`.
11. **`UpstreamError.message` is the upstream's own sentence and nothing else.** Where the call happened goes in
    the endpoint field, and a 504's transport error stays out of the caller's body (it names the internal gateway).
12. **A caller that hangs up is not a gateway failure** (`CallerGone`).
13. **One question to auth-service per request to verify the caller, and no other verification path.** 1 s timeout, no retry, no
    cache. (A reconcile also reads the public reset date, `authStatus.ts`, which verifies nothing.) Every failure is the one `503`. A bad token is a `401` on every method, never a visitor. `kind` is the
    centre's answer, never derived from `sub`. Scopes match by exact membership only.
14. **A ledger entry is never changed or deleted, and a ledger write never fails a request.** The ledger tables are never
    truncated, not after a rollback either. Every answer of an action that moves credits reaches `Ledger.record`.

* **The public reads are limited** (meta#475, meta#517, meta#533): each queue (`copy`, `history`, `earnings`, `rank`) runs one
  read at a time and only so many wait. A request the edge proxy passed on carries `X-Forwarded-For`; the services' own calls
  do not, and their reads of the copy and of `GET /earnings` run without the public queue (`controllers/support.ts`). **The
  edge must keep setting the header.** It decides about waiting, never about access (`routePolicy`).
* **The request log holds method and path only**, never the query string, at most 200 characters (`logPath`).

## Critical sequences

**Startup, in order.** Read and validate the introspection config first (instant; a missing
`AUTH_INTROSPECTION_*` must crash the container inside the bootstrap script's ~30 s liveness window rather than
after a slow MySQL ping loop), then the database (pool, ping with retry, migrate), the gateway address (read
once), the route policy, and only then bind `PORT` (default 80). MongoDB is never waited for: the history copy and the
ledger copy start beside `listen` and retry.

**Migration order:** create tables, widen columns (`WIDENED_COLUMNS`), add columns (`ADDED_COLUMNS`), create indexes
(`INDEXES`). Widening precedes indexing so an index is never built on a column about to be rebuilt; an added column exists
before an index on it.

**A write request:** ask auth-service (once), check scope, read and validate the body, call the gateway (session
forwarded), persist, respond. The upstream call is the point of no return; nothing after it may return an error status.

## Public surface

Changing any of these breaks a known consumer.

| Identifier | Consumer | Notes |
|---|---|---|
| `/api/agent/v1/*` route paths | command-interface, automation-service, fleet-service | The `/v1` prefix is the versioning story; new shapes go to `/v2` |
| `/health`, `/api/agent/health` | compose healthcheck, CloudFront | Both must stay; CloudFront only routes configured path patterns |
| `Authorization` forwarded verbatim to st-gateway | st-gateway's priority derivation | A human session lands in the interactive lane; a machine token in background |
| `fleet:control` scope string | Clerk session config, fleet-service | |
| `SHIP_PURCHASE`, `PURCHASE`, `SELL` | anything reading `GET /transactions` | Also the `?type=` filter's accepted values |
| JSON field names of transactions, deliveries and the stored-copy reads | command-interface, automation-service | |
| `503` with `Retry-After` of the public reads | anything reading them | Queues `copy`, `history` (transactions and deliveries), `earnings`, `rank`: "no answer", never an empty answer |
| `{"error":{"message":…}}` auth envelope | shared with automation-service / fleet-service | |
| `POST /contracts/{id}/deliveries` request body | fleet-service | `{shipSymbol, tradeSymbol, units}`; needs `fleet:control` since meta#71 |
| `AUTH_INTROSPECTION_URL`, `AUTH_INTROSPECTION_SECRET`, `X-Introspection-Secret` | infrastructure `agent-service/main.tf`, meta compose, auth-service | Names fixed by `meta/fixtures/introspection.json` |
| The five auth sentences and their statuses | command-interface, automation-service's classifier | clerk-client's messages |
| `MONGODB_SRV_HOST`, `MONGODB_URI` | infrastructure `agent-service/main.tf`, meta compose | The same names as market-service's |
| The MySQL schema | the previous (Go) image, for a rollback | See invariant 7; the `copy_*` and ledger tables are additive and inert for it, and the route columns are nullable |
| `X-Work-Kind`, `X-Work-Cycle`, `X-Work-Contract`, `X-Work-From`, `X-Work-To`, `X-Work-Good` | fleet-service (on `/copy/apply`), automation-service | 1-64 printable ASCII; stored byte for byte |
| `/api/agent/v1/earnings*` routes | command-interface, automation-service | Reads public, the cycle report `fleet:control`; null means unknown, never 0 (meta#475) |
| `/api/agent/v1/copy/*` routes | automation-service (check loop, anomalies, reads), fleet-service (`/copy/apply`, cooldown, cargo), command-interface | Shapes of `Agent`, `Ship`, `Contract` as the live reads; a difference's `fields` names are fixed |

## Domain and upstream facts

* **st-gateway, not SpaceTraders.** Every outbound call goes to `ST_GATEWAY_URL + /proxy + <the SpaceTraders
  path>`. The gateway owns the shared rate budget (meta#1/meta#7). Calling SpaceTraders directly would bypass it.
* **Priority is the gateway's call (decision 2).** It derives it from the Clerk session this service forwards: an
  operator is interactive, anything else (automation-service's machine token, no session) is background.
* **SpaceTraders wraps everything in `data`.**
* **Accept and fulfil return the same shape** (contract and agent), as do purchase-cargo and sell-cargo.
* **Purchase and sell live here, not in fleet-service**, because they move credits and this service owns the
  transaction history.
* **auth-service verifies, this service asks (decision 21).** The answer's `scope` is one string, split on runs of
  space, tab, CR and LF only (fixture v6); it is ABSENT for a scopeless session, which is the empty list.
* **Agent credits exceed `INT`.** Money columns are `BIGINT` for that reason.
* **MySQL is `mysql:9`, in compose and in production alike** (`infrastructure/agent-service/main.tf`). Both track
  the latest 9.x on purpose. Do not pin one side to a different major: MySQL refuses to start against a data
  directory written by a newer server. `mysql_native_password` was removed in 9, so neither side sets
  `MYSQL_NATIVE_PASSWORD`; mysql2 authenticates with `caching_sha2_password`. The first sign-in after a MySQL restart
  needs the server's RSA key, so the pool sets `allowPublicKeyRetrieval` (meta#451: without it the service is down after
  every MySQL restart, and every deploy restarts MySQL).

## Testing

| Layer | Where | Harness |
|---|---|---|
| Routes, auth, validation, writes, reads | `src/__tests__/app.test.ts`, `reads.test.ts`, `writes.test.ts`, `requestBody.test.ts`, `segments.test.ts`, `policy.test.ts` | supertest against the real app (`testSupport/createTestApp.ts`), `FakeSql` for the DB, a stub gateway and a stub auth centre on loopback |
| Gateway client and decoding | `client.test.ts`, `decode.test.ts`, `json.test.ts`, `gatewayErrors.test.ts` | stub HTTP server; the pinned fixture |
| Config, DB, persistence | `config.test.ts`, `db.test.ts`, `sql.test.ts`, `persistence.test.ts` | `FakeSql`; `persistence.test.ts` the memory history store |
| Connections | `connections.test.ts` | real sockets |
| Real MySQL | `mysql.integration.test.ts`, `copy.integration.test.ts` | run when `TEST_MYSQL_HOST` is set (`TEST_MYSQL_PORT` too) |
| The history | `history.integration.test.ts` (MongoDB, `TEST_MONGODB_URI`; the copy also needs MySQL), `historyHeld.integration.test.ts` (the same), `historyHeld.test.ts`, `historyStateChange.test.ts`, `mongoUnavailable.test.ts`, `columns.test.ts` | the same scenarios against the memory store and MongoDB |
| The money ledger, rank and earnings per route | `ledger.test.ts` (memory store), `earnings.test.ts` (the fleet read's statement text, the earnings routes in the spec), `ledgerMongo.integration.test.ts` (MongoDB), `ledgerTransfer.integration.test.ts` (MongoDB: bytes on the wire per read), `ledger.integration.test.ts` (MySQL, database `<TEST_MYSQL_DATABASE>-ledger`; goes with MySQL), `ledgerCopy.integration.test.ts` (both): the same scenarios, `testSupport/ledgerScenarios.ts` | supertest, `fakeGame.ts`, entries read through the ledger store |
| The stored copy | `copy.test.ts` (memory store), `copyMongo.integration.test.ts` (MongoDB; with MySQL too: the answers byte for byte and the difference ids across the move), `copy.integration.test.ts` (MySQL; goes with it): the same scenarios, `testSupport/copyScenarios.ts` | supertest, `testSupport/fakeGame.ts` (a counting fake st-gateway), a fake clock |
| Tooling | `dependencies.test.ts`, `runContract.test.ts` | the dependency checker and the contract judge, pure |
| Black box | `contract/`, via `scripts/run-contract.cjs` | the built image or process, MySQL, stubs it plays itself |

Tests sign nothing: tokens are opaque strings a stub auth-service answers for. Never assert on wall-clock
timing without a two-orders-of-magnitude margin.

## Extending things

* **A new upstream call:** a method on `GatewayClient`, a schema in `gateway/schema.ts`, then a controller method.
* **A new route:** add the tsoa controller method, an entry in `routePolicy` (a mutating route cannot be
  `none`), a case in `contract/` if it is part of the public surface, then `npm run openapi` and commit the spec.
* **A new action that moves credits:** give its `ACTIONS` row a movement (`paid` or its like), widen its parts schema to the
  answer members the entry needs, add the type to `MovementType` and, if it pays us or is an investment, to `INCOME` or
  `INVESTMENT` (`ledger/index.ts`), and a case in `testSupport/ledgerScenarios.ts`.
* **A new transaction type:** add it to the list the `?type=` filter, its error message and the spec enum derive from.
* **A new table or column:** `CREATE TABLE IF NOT EXISTS` in `db/migrate.ts`; for existing databases a nullable column in
  `ADDED_COLUMNS`, a wider type in `WIDENED_COLUMNS`, an index in `INDEXES`. Money columns are `BIGINT`; time columns are read back as UTC.
* **A new config value:** read it once at startup in `config.ts`, never per request, and add it to the README's table.
* **A new tunable:** a named constant with a comment saying what it bounds, plus a row in the README's table.
* **A new dependency:** a line in `allowed-dependencies.txt`, justified in the PR; `npm ci --ignore-scripts` only. Any lockfile change (a new or upgraded package, a moved dev flag) also needs `npm run snapshot:deps` and the resulting `dependency-snapshot.txt` diff committed: `check:deps` compares every lockfile entry with it. The shared lint config is the one other release tarball (`devDependencies`, v1.1.0+); a bump is `npm install --save-dev <release URL>` and then `npm run lint`.
  The checker also refuses `workspaces`, lockfile `link` entries, and any `resolved` that is not exactly
  `https://registry.npmjs.org/<name>/-/<basename>-<version>.tgz` (or, at its own lock path only, the clerk-client release in `dependencies` or the eslint-config release in `devDependencies`, resolved exactly where package.json says and at the version its URL names). The Dockerfile's deps
  stage installs with `--omit=dev --omit=optional` and fails the build on any compiled file (ELF, `*.node`, `*.so`, `*.wasm`, ...) in `node_modules`.

---

Update this file in the same PR as the change it describes.

## Agent skills (heinzelwerk)

- **Precedence**: for heinzelwerk team work, these pointers override any other agent-skills block in this file.
- **Issue tracker**: GitHub issues, one tracker for the workspace in V-M-Pioneer-Trading/meta. See `docs/agents/heinzelwerk/issue-tracker.md` before creating, reading, or labelling issues.
- **Triage labels**: the five canonical labels, defined in meta only. See `docs/agents/heinzelwerk/triage-labels.md` before applying any label.
- **Domain docs**: multi-context workspace, one context per repo; map in `../meta/GLOSSARY-MAP.md`. Read `docs/agents/heinzelwerk/domain.md` before exploring code or naming anything.
- **Team rules**: read `docs/agents/heinzelwerk/team.md` before any team task.
- **Out of scope**: see `../meta/docs/agents/heinzelwerk/out-of-scope.md` before proposing or triaging discovered work.
- **Repo map**: see `docs/agents/heinzelwerk/repo-map.md` when locating code.
- **Learnings**: read `../meta/docs/agents/heinzelwerk/learnings.md` before starting any task.
- **Sibling paths** (workspace mode only): `../<repo>/…` above is relative to this repo's main checkout, i.e. the workspace folder. From a task worktree (`.claude/worktrees/<x>`), resolve it as `$(cd "$(git rev-parse --git-common-dir)/../.." && pwd)/<repo>/…`.
