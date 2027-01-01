# Agent Info Service

The agent's view of itself: profile, fleet, contracts — and the actions that move credits.

Everything the service reads lives on SpaceTraders, not here. It holds **no game credential
of its own**: the caller sends a Clerk session or machine token, auth-service verifies it, the
service relays it verbatim to st-gateway, and st-gateway injects the agent's SpaceTraders token.
That single fact explains most of the design —
including why the two history endpoints need no session at all (they never touch SpaceTraders).
Every read is public (the stored copy, the earnings and the two history reads come from what we store); the live read routes that asked the game
for a signed-in session were retired in meta#306. Writes need `fleet:control`.

What the service *does* keep is history. Ship purchases, cargo purchases and cargo sells are
the actions that spend or earn credits, so they are owned here rather than in fleet-service,
and each one is written to the transaction history in MongoDB (database `agent`, meta#573) after the game confirms it. Contract
accepts and fulfils are recorded the same way. Deliveries are made by fleet-service, which
reports each one here: a plain insert with no gateway call, answering 500 if the write fails.

## Architecture

```mermaid
flowchart LR
    browser["command-interface<br/>(browser UI)"]
    autopilot["automation-service<br/>(autopilot)"]
    fleet["fleet-service"]

    subgraph this["agent-service"]
        router["routes + auth policy<br/>src/controllers, src/auth.ts"]
        client["gateway client<br/>src/gateway/client.ts"]
        store["history writer<br/>src/db/"]
    end

    gateway["st-gateway<br/>shared rate budget"]
    st["SpaceTraders API"]
    mongo[("MongoDB<br/>history, ledger, rank,<br/>stored copy")]
    mysql[("MySQL<br/>read once, until removed")]
    auth["auth-service<br/>POST /auth/v1/introspect"]

    browser -->|"Clerk session<br/>(human)"| router
    autopilot -->|"Clerk M2M token<br/>(machine)"| router
    fleet -->|"records deliveries<br/>(caller's session forwarded)"| router

    router -->|"token → {active, sub, kind, scope}<br/>1 s, no retry, no cache"| auth
    router --> client
    router --> store
    client -->|"session forwarded →<br/>interactive / background lane"| gateway
    gateway --> st
    store --> mongo
    router --> mysql
```

agent-service verifies no token itself (auth-design.md decision 21). It sends the bearer it
received to auth-service, the one verifier in the fleet, and decides only what its own route
needs from the answer. The cost is stated plainly: with auth-service down, every request that
carries a token answers `503`, while anonymous reads of the history routes and health keep
working. There is no cache and no fallback to local verification, deliberately.

## How a request is decided

Every route declares its requirement in one table — `none`, `session`, a scope, or "ignore
credentials" for health and Swagger — so `routePolicy` in `src/auth.ts` reads as the authorization
policy. The policy itself is the shared `@v-m-pioneer-trading/clerk-client` package (an Express
adapter over the introspection client), pinned case by case by
[`meta/fixtures/introspection.json`](https://github.com/V-M-Pioneer-Trading/meta/blob/main/fixtures/introspection.json).

**Default-deny.** A route that answers a mutating method (anything but `GET`, `HEAD`, `OPTIONS`)
must declare a session or a scope. The service refuses to start otherwise; and a handler that reaches the router without any declaration is answered `500 this
route declares no required scope` at request time. That is what makes another unauthenticated
write like meta#71 impossible rather than unlikely. `HEAD` is registered on the same route as
`GET` and carries its requirement.

```mermaid
flowchart TD
    req["incoming request"] --> tier{"which tier?"}

    tier -->|"ignore<br/>(health, Swagger)"| handler["handler"]
    tier -->|"public / read / write"| bearer{"Bearer token<br/>presented?"}
    bearer -->|"no, public"| handler
    bearer -->|"no, read or write"| e401a["401<br/>a bearer token is required"]
    bearer -->|yes| center{"auth-service<br/>says?"}
    center -->|"no answer / non-2xx /<br/>malformed"| e503["503<br/>could not process"]
    center -->|"active: false"| e401b["401<br/>invalid or expired session"]
    center -->|"active, write,<br/>no fleet:control"| e403["403<br/>missing scope"]
    center -->|"active"| handler

    handler --> up{"calls<br/>SpaceTraders?"}
    up -->|no| db[("read/write the store")] --> ok["200"]
    up -->|yes| gw["st-gateway"]
    gw -->|"2xx"| persist["persist history<br/>(best effort)"] --> ok
    gw -->|"4xx / 5xx"| passthru["upstream status<br/>passed through"]
```

`Authorization` is the only credential, and it is always the Clerk session. It is verified
by auth-service, then forwarded verbatim to st-gateway, which derives queue priority from it: a human
session earns the interactive lane, automation-service's machine token queues as background
(auth-design.md decision 2). A stale caller still sending the old `X-SpaceTraders-Token`
header is served normally; the header is simply ignored.

## A credit-moving action, end to end

Purchases and sells are the only flows where a failure has to be reasoned about carefully,
because the game state changes before the history row is written.

```mermaid
sequenceDiagram
    participant C as caller
    participant A as agent-service
    participant G as st-gateway
    participant S as SpaceTraders
    participant D as MongoDB

    C->>A: POST /ships/{sym}/purchase
    A->>A: ask auth-service, check fleet:control
    A->>A: validate body
    A->>G: POST /my/ships/{sym}/purchase (caller's session forwarded)
    G->>S: forward within rate budget
    S-->>G: transaction + new agent credits
    G-->>A: 200
    A->>D: insert into transactions
    Note over A,D: best effort — the purchase already<br/>happened and cannot be undone, so a<br/>failed write is logged, not surfaced
    A-->>C: 200 with the game's own response
```

## Running it

### Prerequisites

* Node 24 (`engines` in `package.json`)
* Docker, for the MySQL and MongoDB containers
* A reachable auth-service and its introspection secret — **the service refuses to start
  without `AUTH_INTROSPECTION_URL` and `AUTH_INTROSPECTION_SECRET`.** `meta/docker-compose.yml`
  runs one on `localhost:8082` with the secret `local-dev-introspection-secret`.

### Local development

```bash
export AUTH_INTROSPECTION_URL=http://localhost:8082/auth/v1/introspect   # the FULL endpoint URL
export AUTH_INTROSPECTION_SECRET=local-dev-introspection-secret
docker compose up -d mysql mongo                                          # MySQL on :3306, MongoDB on :27017

npm ci --ignore-scripts
npm run build
MYSQL_HOST=127.0.0.1 MYSQL_USER=user MYSQL_PASSWORD=pass \
  MONGODB_URI='mongodb://localhost:27017/?directConnection=true' PORT=8080 npm start
```

`PORT` matters: the service defaults to port 80 to match its deployment, and binding 80
requires root. Set `PORT=8080` (or anything above 1024) to run it as yourself.

To run the whole stack in containers instead, run `docker compose up`; compose passes
`AUTH_INTROSPECTION_URL` / `AUTH_INTROSPECTION_SECRET` through, defaulting to meta's local
auth-service on the host. The app is published on `localhost:8080`.

Check it is alive, then call a real route:

```bash
curl localhost:8080/health
curl localhost:8080/api/agent/v1/copy/agent \
  -H "Authorization: Bearer <clerk-session-jwt>"
```

Swagger UI: `http://localhost:8080/api/agent/swagger/`. The spec is `openapi.json` (OpenAPI 3,
generated by tsoa from the controllers and committed). Regenerate it after changing a controller;
it needs no server or DB, and CI fails if it is stale:

```bash
npm run openapi
```

The `sync-openapi` job syncs `openapi.json` to meta's `openapi/agent-service.json` (meta#26)
after the `test` job, on a push or manual dispatch on `main`. meta's workflow skips a commit
that is no longer the tip of `main` and never pushes to meta's `main` directly: it opens a pull
request there with auto-merge on, which lands on `main` once meta's required checks pass.

### Tests

```bash
npm test                              # jest; no network needed
TEST_MYSQL_HOST=127.0.0.1 npm test    # also runs the real-MySQL integration tests (what CI does)
TEST_MONGODB_URI='mongodb://127.0.0.1:27017/?directConnection=true' npm test   # and the MongoDB ones; they DROP database `agent`
node scripts/run-contract.cjs          # the black-box contract suite against this build (needs MySQL and MongoDB; see contract/README.md)
```

The DB layer is exercised through a fake `Sql` door, the gateway through a stub HTTP server and
auth-service through a stub centre on loopback. `contract/` is a black-box HTTP suite that starts
the built image (or process) and plays st-gateway and auth-service itself; CI runs it as the
`contract` job.

## Deploying and rolling back

CI (`.github/workflows/container.yml`) reports three required checks on every pull request:
`test` (dependency allowlist, audit, typecheck, build, spec freshness, unit tests with a real
MySQL and MongoDB), `contract` (the contract suite against the image) and `image` (a push-less build of the
arm64 image). A push to `main` builds and pushes
`ghcr.io/v-m-pioneer-trading/agent-service:latest` and `:sha-<40 hex>`, then redeploys through
SSM on the shared host, but only when that commit is still the tip of `main`. A `v*` tag pushes
`sha-<tip>` only: it never tags `latest` and never deploys.

Roll back (or deploy a tag's image) by sha, with the bootstrap document's `imageTag` parameter
(infrastructure README, "Rolling back a service image"):

```bash
INSTANCE_ID=i-011b6b82a9072a385
SHA=<40-hex commit sha>
aws ssm send-command --region eu-central-1 \
  --document-name "agent-service-bootstrap-$INSTANCE_ID" \
  --targets "Key=InstanceIds,Values=$INSTANCE_ID" \
  --parameters imageTag=sha-$SHA --timeout-seconds 600 \
  --query Command.CommandId --output text
```

A rollback is not sticky: the next merge to `main`, or a `terraform apply` that changes the
document, redeploys `:latest`. Follow a rollback with a revert PR on `main` before anything else
merges there, and check that `main`'s CI deploy is idle first. The MySQL schema is the one the
earlier Go implementation used, unchanged, so a rollback across the cutover needs no data change.

A memory cap for the container (`--memory` on its `docker run`, and/or
`NODE_OPTIONS=--max-old-space-size=…`) belongs in the bootstrap document in infrastructure: a client
that pipelines requests and never reads the answers grows Node's heap.

`scripts/cutover-probe.mjs` is the production probe used for the Go to TypeScript cutover
(see its header); it is safe to re-run after any deploy of this service.

## API

Base path `/api/agent/v1`. Operational routes sit outside the version prefix on purpose —
they are not part of the resource API's compatibility surface.

| Method | Path | Tier | Notes |
|---|---|---|---|
| GET | `/health` | ignore | Also mounted at `/api/agent/health`, because production's CloudFront only routes paths matching a configured pattern |
| GET | `/api/agent/swagger/` | ignore | Swagger UI. `GET`/`HEAD` only |
| POST | `/contracts/{contractId}/accept` | write | Persists the resulting contract state |
| POST | `/contracts/{contractId}/fulfill` | write | Persists the resulting contract state |
| POST | `/ships/purchase` | write | Body `{ shipType, waypointSymbol }`; records a `SHIP_PURCHASE` |
| POST | `/ships/{shipSymbol}/purchase` | write | Body `{ symbol, units }`; records a `PURCHASE` |
| POST | `/ships/{shipSymbol}/sell` | write | Body `{ symbol, units }`; records a `SELL` |
| POST | `/contracts/{contractId}/deliveries` | write | Internal; called by fleet-service after a successful deliver-contract, forwarding its caller's session (meta#71) |
| GET | `/contracts/{contractId}/deliveries` | public | Oldest first |
| GET | `/transactions` | public | Newest first; `shipSymbol`, `type`, `limit` filters |
| GET | `/rank` | public | Our rank by credits, the number of agents, the first three and the next reset time, stored; `ranking` is null until a walk (at most hourly) has stored it, and after a reset (meta#525) |
| GET | `/earnings?hours=` | public | The fleet over time: one-hour buckets, newest first, and their total (meta#475) |
| GET | `/earnings/ships?hours=`, `/earnings/kinds?hours=` | public | Per ship and per kind of work over a window |
| GET | `/earnings/contracts`, `/earnings/cycle?cycle=` | public | Per contract, and what one cycle label earned and spent |
| GET | `/earnings/routes?window=1h\|6h\|reset` | public | Per route: money, finished cycles and their average time, in steps (meta#492); one answer per window, served again for up to 30 s, until the next write (meta#524, meta#574) |
| POST | `/earnings/cycles` | `fleet:control` | Report of a finished work cycle: label and route headers, body `startedAt` |
| GET | `/copy` | public | How the stored copy stands: `{ lastReconciledAt, reconciling, startedAt, latestDifferenceId }` |
| GET | `/copy/agent`, `/copy/ships`, `/copy/ships/{shipSymbol}`, `/copy/contracts` | public | The stored copy (`Agent`, `Ship`, `Contract`), never a call to the game; 503 + `Retry-After: 10` before the first reconcile |
| GET | `/copy/differences?after=<id>` | public | What reconciles found different, id ascending, at most 100 |
| POST | `/copy/reconcile` | write | Compares the copy with the game and takes the game's value; joins a running one; answers `{ lastReconciledAt }` |
| POST | `/copy/apply` | write | Internal; fleet-service forwards each action's answer so the copy follows without a read. 204 |

**Tiers:** `ignore` never reads the `Authorization` header and never calls auth-service.
`public` serves a caller with no header; a presented token is still verified, and a bad one is a
`401`, never a visitor. `read` needs a verified session (any scope, or none). `write`
additionally needs the `fleet:control` scope. Every `GET` route also answers `HEAD` under the
same requirement.

### `GET /transactions` parameters

| Parameter | Type | Default | Behaviour |
|---|---|---|---|
| `shipSymbol` | string | — | Exact match; omitted means no filter |
| `type` | enum | — | One of `SHIP_PURCHASE`, `PURCHASE`, `SELL`. Anything else is a `400`, not an empty list |
| `limit` | int | 100 | Must be a positive integer, otherwise `400`. Capped at 1000 |

The read has the same limit as the earnings reads, in a queue it shares with `GET /contracts/{contractId}/deliveries`: one at a
time, at most 20 waiting, and one more is a `503` with `Retry-After`.

The reads of the stored copy (`/copy`, `/copy/*`) have a queue of their own: one at a time, at most 40 waiting, then the same
`503`. The other services' own reads of the copy and of `GET /earnings` do not wait in these public queues.

The request log holds method and path, without the query string, at most 200 characters.

### Error responses

| Status | Body shape | Raised by |
|---|---|---|
| 400 | `text/plain` | Malformed body, missing required field, bad query parameter |
| 401 | `{"error":{"message":…}}` | `a bearer token is required` (no header, or not exactly `Bearer <token>`) or `invalid or expired session` (auth-service said `active: false`) |
| 403 | `{"error":{"message":…}}` | Valid session without `fleet:control`. The scope is never named |
| 500 | `{"error":{"message":…}}` | `this route declares no required scope`: a routing-table defect, not the caller's |
| 503 | `{"error":{"message":…}}` | `the authentication service could not process this request`: auth-service unreachable, slow (>1 s), non-2xx (including rejecting our secret) or malformed |
| 4xx/5xx | `text/plain` | Relayed from st-gateway with its own status and message, and with its `Retry-After` / `X-RateLimit-*` headers |
| 500 | `text/plain` | A history read failed — or a relayed gateway 500. The message says which |
| 502 | `text/plain` | st-gateway answered with something this service could not decode |
| 504 | `text/plain` | st-gateway did not answer at all — unreachable, DNS failure, or a timeout |

The relayed row is st-gateway's verdict, not this service's. It is the only party
that talked to SpaceTraders and the only one that can see whether a credential
exists, so re-deciding its answer here would be a guess overwriting a fact — which
is what collapsing an unreachable gateway and a rejected credential into one 502
used to be. The rule and its conformance cases are
[specified in meta](https://github.com/V-M-Pioneer-Trading/meta/blob/main/docs/design/upstream-errors.md).

One caveat worth knowing: the relayed sentence does not reach the dashboard yet.
command-interface parses errors as JSON, and everything below the auth tier here is
plain text, so it falls back to the status line. The message is in the response and
in the logs; it is the last hop that drops it.

The auth tier answers in JSON; everything downstream of it is plain text, as it always was.
That inconsistency is deliberate for now — see known limitations.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `AUTH_INTROSPECTION_URL` | — | **Required.** The FULL introspection endpoint, e.g. `http://localhost:3005/auth/v1/introspect`, POSTed to verbatim. http(s) only; no credentials, query or fragment |
| `AUTH_INTROSPECTION_SECRET` | — | **Required.** Sent as `X-Introspection-Secret`. Never logged, never echoed in an error. Not the vault's `AUTH_SERVICE_SHARED_SECRET` |
| `ST_GATEWAY_URL` | `http://localhost:3002` | st-gateway's base address; `/proxy` is appended. Read once at startup |
| `AUTOMATION_SERVICE_URL` | `http://localhost:3003/api/automation/v1` | automation-service base URL, asked before a hand purchase or sell on a ship (409 `ship_on_autopilot` when the autopilot drives it; 503 `autopilot_state_unavailable` when that cannot be confirmed; a refused connection, a name that does not resolve (`ENOTFOUND`: on a docker network a stopped or removed container has no name) or 404 allows; a timeout, temporary resolver failure (`EAI_AGAIN`), other network error, 5xx or unreadable body is 503; a wrong host name does not resolve either, so it opens the gate and the warning is the only sign). Trailing slashes trimmed; logged at startup |
| `CORS_ALLOWED_ORIGIN` | `http://localhost:3000` | The single frontend origin allowed to call this service |
| `PORT` | `80` | Listen port |
| `MYSQL_HOST` | `mysql` | |
| `MYSQL_PORT` | `3306` | |
| `MYSQL_USER` | `root` | |
| `MYSQL_PASSWORD` | `example` | Special characters are safe — the pool is built from a config object, not a connection string |
| `MYSQL_DATABASE` | `vnm-agent-db` | |
| `MONGODB_SRV_HOST` | none | Production: the Atlas host. TLS, and sign-in as the host's AWS role (no password). Wins over `MONGODB_URI` |
| `MONGODB_URI` | none | Local runs and tests. With neither set, or an unusable one, the service runs; the history, the ledger, the earnings reads and the rank are unavailable |

Both `AUTH_INTROSPECTION_*` variables are required and read before the database wait, so a
missing one crashes the container immediately with a message naming the variable. Everything
else has a working default. `CLERK_JWT_KEY` / `CLERK_ISSUER` are no longer read.

### The history

Transactions, contract deliveries and contracts are kept in MongoDB, database `agent`, collections `transactions`,
`contractDeliveries` and `contracts` (`src/db/mongoHistory.ts`, meta#573). Ship symbols and contract ids match without
regard to case or accents, times are whole seconds, and the service refuses what MySQL's columns refused (`db/columns.ts`).

On start the history that MySQL holds is copied once (`db/historyCopy.ts`); MySQL is only read, and a marker written
last says it is done. Until then history reads answer 500 and writes are recorded. The log lines that report it:
`history copied from MySQL in … ms: transactions mysql=… mongodb=…` (later starts: `history already copied …`),
`history: not ready, trying again every 30 s: …`, and `history read took … ms` / `history write took … ms` for the first
five of each. With MongoDB unreachable a history read fails within a few seconds with `the history store is unavailable`
and the reason is logged. No request waits longer than 3 s for the history: a write that takes longer counts as failed (the
trade answers as usual, a delivery record answers 500), goes on, and logs `history write landed after … ms` or `history
write failed after … ms`. Every failed write is logged with its row. `/health` and everything that does not use the history keep answering.

A trade or delivery row the store did not take is kept in memory and stored later (meta#631), at most 500, one at a time,
every 5 s until the store takes it (`db/heldQueue.ts`, as for the ledger's bookings). Its `_id` is set before the first try,
so a write that did land is not added twice and a list shows the rows in the order they were recorded. While any wait, a new
row joins them without being tried: the trade answers at once, and a delivery record answers 500 although its row is kept, so
sending it again makes a second row. The log of the failed write says `the row is kept and stored later` or `the row is
dropped`; only a dropped one is to be written again by hand. A row is tried again only after an error that can pass (the
store away or not answering in time, changing its primary or shutting down, its address not looked up). A row the store refuses for good, or fails with any other
error, is dropped at once, on the first try or a later one, and the rows behind it go on. Such a row and one more than 500
are logged as `history: dropped, …` with the row, and health adds `"lostHistoryRows": <number dropped since the start>` until a restart. A restart loses the waiting
rows: a stop logs each (`history: lost at the stop: …`), a killed process does not, and their rows are then only in the log
lines of the failed writes. Nothing waiting is on disk.

A rollback to an image from before this records history in MySQL again, which is not copied later.

### The ledger and the rank

The money ledger and our rank are kept in the same database, collections `ledgers`, `ledgerEntries`, `ledgerCycles`,
`rank` and `counters` (`src/ledger/mongoStore.ts`, `src/rank/mongoStore.ts`, meta#574). Money is int64, times are UTC to the
millisecond. Booking a movement and settling a read are each one MongoDB transaction.

On start what MySQL holds is copied once (`db/ledgerCopy.ts`); MySQL is only read. The copy begins only into empty
collections, writes over its own half after a break-off, and is marked done in `migrations` only when every count, sum of
money and row agree. It logs one line: `ledger copied from MySQL in … ms: ledgers mysql=… mongodb=…, entries …, cycles …,
rank …; all rows match field for field` (later starts: `ledger already copied …`). Until then the earnings and rank reads
answer 500, and a booking waits in memory and is made after the copy; a restart meanwhile loses the waiting ones, and the
next reconcile shows them as a `difference`.

MongoDB's transfer is limited, so reads move little (`ledgerTransfer.integration.test.ts` measures it at 35,000 entries):
the sums are made in MongoDB, and the routes read keeps the current ledger's work entries and
cycles in memory (some tens of MB at most), filled by the first routes read after a start and then asking only for rows it
has not seen.

Identical earnings, route and rank reads share one answer (`http/sharedReads.ts`): those that arrive together wait for one
read of the store, and it is given again for at most 30 s. Every write to the store drops it (a booking, a settled read, a
cycle report, a rank walk; not the stored copy's own writes, which change no money), and so does another agent, so no answer is older than the last write; its time window can end
up to 30 s in the past. This service is the only writer. A failed read is not kept. The traffic is not compressed: with
compression the driver can leave a call waiting for ever when a connection drops.

With MongoDB away a booking or a reconcile waits at most 3 s and a read at most 10 s. The 3 s are for waiting in line and
writing together, however many come at once; `POST /copy/apply` answers within them. A trade, which also records history
(above), waits at most 6 s for the two stores. The work goes on in its turn: a booking under way logs `ledger write landed
after … ms` or `ledger write failed after … ms`, and the stored copy may lag the trade's answer by that long. A call the
driver has not ended after 15 s is given up (`… no end within 15000 ms, given up`), which frees the writers' line and the
start copy; such a call keeps one of the 5 connections until a restart. With all 5 held every ledger, rank and history
call fails after 2 s until the service is restarted; nothing restarts it by itself. `/health` stays 200 and adds
`"store": "unavailable"`.

A booking the store did not take is kept in memory, at most 500, and stored in the order it came, every 5 s until the store
takes it; a booking already there is not added twice. Such a retry has no caller waiting and is not held to the 3 s, so a store that is only slow gets through them one by one. While any wait, a reconcile does not compare the ledger with the game
(`ledger: not compared with the game …`). One more than 500 is dropped: logged with its type, amount, time and ship, and health adds `"lostBookings": <number dropped since the start>` until a restart. A restart loses the waiting ones and logs
each (`ledger: lost at the stop: …`); the first reconcile after it books what is missing as one `difference`, without
type, ship or label.

### The stored copy

Game data is kept on our side and SpaceTraders is called only when required (meta#297). Ships, contracts and the
agent are stored in MongoDB (`src/copy/`), kept current from the answers of actions (`POST /copy/apply`, and this service's own
accept, fulfil, purchase ship, purchase and sell cargo), and corrected by a **reconcile**: the agent, then ships and
contracts walked at `?page=k&limit=20`, compared with the copy, the game's value taken, one difference recorded per ship,
contract or agent that differed. A reconcile costs ceil(ships/20) + ceil(contracts/20) + 1 requests (17 for 60 ships and 250
contracts); the walk has no page cap and ends itself (ids deduplicated, a page with nothing new, the latest `meta.total`), and
when it falls short of the total the reconcile fails and writes nothing.

A process keeps the copy it has read. This service is the only writer, so until it writes again a read is answered from
memory and moves nothing; after a write only the rows written since are fetched. It asks the store again at least once a
minute, so a database emptied or restored by hand is seen within that.

automation-service's check loop and the operator's button call `POST /copy/reconcile`, the only route that reads the game for
the copy; the `/copy` reads never do (the live read routes were retired in meta#306). This service starts one by itself only after a
game reset, at its start and after an action whose write was not stored (below).

**A game reset and the copy** (meta#415). The service asks auth-service for the universe's `resetDate` at start and every 60 s
(only once the copy has been loaded; each reconcile reads it too). A later date than the one the copy was stored under empties
the copy: the `/copy` reads answer `503` as before the first reconcile, actions are not applied to it, and a reconcile with no
credential of its own (st-gateway injects the agent token, background priority) stores the new universe. Nothing of that
replacement is recorded as a difference. A failed one (the new agent not registered yet, a walk broken off, a restart) is
tried again every 60 s. A reconcile that was running across the reset stores nothing of its walk and walks again.

A walk whose `meta.total` changes between two of its pages fails the reconcile (a row can move to a page already read and be
missed while the count still adds up); nothing is written, and the next reconcile starts over.

**Trust and limits of `POST /copy/apply`.** An answer for `/my/ships/{s}/...` or `/my/contracts/{id}/...` writes nothing when the
ship or contract it carries (the cooldown's or transaction's ship, the contract's id) is not the path's. Beyond that, any caller
with `fleet:control` can still write the copy through `/copy/apply` (a ship that does not exist through `POST /my/ships`, the
agent's credits) until the next reconcile corrects it and records a difference; `fleet:control` already spends credits. The one
exception is a negotiated offer (`POST /my/ships/{s}/negotiate/contract`): it is insert-only, so an answer whose contract has no id,
is accepted or fulfilled, or has an id the copy already holds writes nothing, and no caller can replace a stored contract through that
path. Jettison (`POST /my/ships/{s}/jettison`) replaces the named ship's cargo, like transfer's sender side. The second hand actions
(meta#344): siphon and refine change cargo and cooldown, the three scans (`scan/systems`, `scan/waypoints`, `scan/ships`) only the
cooldown (what a scan finds is not stored here), chart only the agent (its reward). A construction supply (meta#520,
`POST /systems/{s}/waypoints/{w}/construction/supply`, the one path outside `/my/` the route takes) replaces the cargo of the ship the
request body names, and writes nothing when the answer's site is another waypoint than the path's. Repair replaces the whole ship of a row the copy
already has and never inserts one; scrap deletes the ship's row, and the copy then ignores later answers for it. Both write only when
the answer's transaction names the path's ship (a repair's `ship.symbol` must too), and scrap deletes nothing from an answer older than
the row. Known limit: a reconcile that read the ship before the scrap and settles after puts it back until the next reconcile. An exact
duplicate delivery of one transfer answer (same `receivedAt`) applies the receiver's units twice: fleet-service sends each answer once
with no retry, and a strict comparison would drop a real second transfer in the same millisecond. An answer is dropped only when
older than its row; the stored agent's credits alone still follow a balance the ledger vouches for.

**Where it is kept** (meta#574): collections `copyShips`, `copyContracts`, `copyAgent`, `copyState` and `copyDifferences`.
The copy is not taken over from MySQL: the first reconcile after the move fills it, as a first load, and the reads answer 503
until then. The differences are taken over with their ids (log line `copy differences copied from MySQL: …`), and new ids go
on after MySQL's highest one, so automation-service's cursor misses and repeats none. A process keeps the copy it has read
and answers from it without asking MongoDB until it writes the copy again or an action is answered, and for a minute at most;
then it asks whether the copy changed, and only for what did.

**Never from before an answered action.** From the moment an action's answer is being applied until its write is stored, what
it touches (`/copy/agent`, `/copy/ships`, `/copy/ships/{s}`, `/copy/contracts`) is not read as before: a read waits for the
writes that began before it, up to 1 s, and else answers 503 with `Retry-After`. An action that begins after the read does not
extend the wait. So no caller's time limit matters (fleet-service gives up on `/copy/apply` after 2 s and answers its action). A
write that failed (MongoDB slow or away) leaves them 503 until the game has been read again. The service does that itself, with
no credential of its own (as for a game reset): every 5 s it tries a small write to the store, and once one lands it reconciles.
A new process cannot know what the last one left unwritten, so after every start those reads are 503 until its first reconcile,
which it starts itself when a copy is stored. A first load that was asked for and failed is tried the same way until one is
stored; the write of a whole fleet has 30 s, not a caller's 3 s.
That reconcile costs 1 + ceil(ships/20) + ceil(contracts/20) requests (each list at least one: 3 for two ships and no
contracts, about 2 s at the gateway budget of 2 requests/s, longer while others queue). A reconcile that failed is
tried again after 5 s, then 10 s, then 15 s, or up to 60 s while the game does not answer; one that ran and could not be stored
is followed by the next no sooner than 15 s later, and at once when the store itself was silent in between. Health says why copy
reads are refused (`"copyBehind"`), also for a copy that no reconcile has stored yet, once somebody has read it.

**Rollback runbook.** An image from before the move reads the copy tables as they were at the move. Empty `copy_ship`,
`copy_contract` and `copy_agent` before starting it, so that its first reconcile is a first load and serves no stale ship.
Rolling forward again, empty the collections `copyShips`, `copyContracts` and `copyAgent` first. The difference rows
the older image found in MySQL meanwhile are **not** taken over then (the take-over runs once): pull them before rolling
forward if they are wanted. **Never include `ledger` or
`ledger_entry` or `ledger_cycle`** in that or any truncation: they are not a copy of anything, and MongoDB was filled from them.

### The money ledger

One entry for every movement of credits (`src/ledger/`, meta#474), written from the answers of our own actions: sales, cargo
purchases, contract payments on accept and on fulfil, fuel (refuel and the antimatter of a jump), repair, scrap, mounts,
modules, ship purchases and the chart reward. It asks SpaceTraders nothing. An entry says when, which ship, where, what (good,
part or ship type, units), the signed amount, the credits after, and the contract. Its class is **work** (sale, cargo
purchase, contract payment, fuel, chart) or **investment** (ship, mount, module, repair, scrap, a trade of a `MOUNT_*` or
`MODULE_*` good, and a cargo purchase labelled with the kind `construction`, meta#589). An amount of 0 makes no entry.

A ledger belongs to one agent symbol and headquarters; an answer without both makes no entry. The first movement opens it:
the balance before that movement is the opening balance, and `counts_since` is when its answer was received. An answer from
before it makes no entry and is logged: where it and the opener both have the game's time, the earlier time decides; else it
was received before `counts_since`, or at most 30 s after it while leaving the opening balance and not following from the
ledger's current one. A transaction that cannot be read costs the entry only, never the copy's update. Nothing is
backfilled from `transactions`, and no entry is ever changed or deleted. The same answer twice makes one entry. A failed
ledger write is logged and fails neither the action nor the copy. The `/earnings` routes read it (below).

**Work label.** A caller may say what an action was for, in the headers `X-Work-Kind` and `X-Work-Cycle` (both or neither)
and optionally `X-Work-Contract`, and the route of the work in `X-Work-From`, `X-Work-To` and `X-Work-Good` (meta#492, each
optional on its own, only with kind and cycle): on `/ships/purchase`, `/ships/{s}/purchase`, `/ships/{s}/sell`, `/contracts/{id}/accept`,
`/contracts/{id}/fulfill`, and `/copy/apply` (how fleet-service's actions carry it). Each is 1 to 64 printable ASCII
characters (0x20-0x7E), sent once; HTTP strips spaces at the ends. Anything else is a `400` before the game is asked. The
strings are stored as sent and never passed to st-gateway. One of them is read: a cargo purchase with the kind `construction`
is booked as an investment; sales, fuel and every other kind are not affected. No label means the action was made by hand.
The CORS headers do not allow them, so a browser on another origin cannot send a label.

**Against the game.** Each reconcile compares the ledger with the credits it read. A gap (a lost answer, a failed write, a
spend past our services) becomes one entry of type and class **difference**: signed, no ship, no label. An answer that arrives
after a reconcile already counted it keeps both entries and adds a difference of the opposite amount, so sum differences, do
not count them. Nothing is rewritten.

**A game reset and the ledger.** A reconcile also reads the universe's `resetDate` from auth-service (`GET /auth/v1/status`, derived from
`AUTH_INTROSPECTION_URL` when that ends in `/introspect`; 2 s, no retry). A later date ends every ledger dated earlier, adds no
difference for the jump in credits, and the next movement opens a new ledger. An unreadable date changes nothing and refuses nothing.

**Earnings** (meta#475). The `/earnings` routes answer from the current ledger only, and cost no request to SpaceTraders.
Earnings are net: class **work**; investments are reported beside them. A window is **covered** when the ledger counted from
its start; money without an entry in a window that is not covered is `null`, not 0, and `countsSince` says since when it
counts. Unlabelled money is `byHand` from the first labelled entry on (`labelledSince`) and **unattributed** before it.
**Unexplained** is the sum of the difference entries, in the fleet read only. `hours` is 1 to 168 (default 24 for the fleet,
6 for ships and kinds; an empty `hours=` takes the default); anything else is a `400`. A contract's `spent` and `net` are `null` unless its accept is in the
ledger and labelled, and its fulfil, if there is one, labelled too. The public reads run one at a time (`GET /earnings` of
another service queues apart), so they cannot take the
connections the trades need; at most 20 wait, and one more is a `503` with `Retry-After`. Who shares a routes read (below)
counts as one that waits.

**Contract payments per ship** (meta#503). Accept and fulfil are booked without a ship. The per-ship read counts such a
payment, whole, for the ship of its work cycle label: the one ship with entries of the current ledger under that label,
whenever received. Without a label, or with no such ship or several, it stays in `noShip`; automation-service labels an
accept with a cycle of its own, sent before a ship has the contract. A read only: the stored entries and the other reads are
unchanged.

**Earnings per route** (meta#492). `GET /earnings/routes?window=1h|6h|reset` answers one row per route `(kind, from, to,
good)` plus `not-named` (per kind), `by-hand` and `unattributed`; their `net` adds up to the total's. A cycle's entries are all
in one route: one that names where it goes, then the one that took in most, then the one named last. `stepNet` and
`stepNetPerHour` hold one number per step (5 min, 30 min or 1 h, newest first). Cycles and their average time come from
`POST /earnings/cycles` (`{"startedAt": …}` with the label and route headers, `204`, also when nothing is stored: already
known, no running ledger, or begun before it counted). Callers of one window share one read and get the same bytes; each of
them counts against the limit of 20 above.

A rollback to the image before meta#574 reads the ledger in MySQL as it was at the copy: what was booked in MongoDB since
is not there, and what that image books is not copied again. The next reconcile on either side shows the gap as a
`difference`.

### Tunable values

These are constants in the source rather than environment variables, because none of them has
ever needed to differ between environments.

| Constant | Value | Where | What it bounds |
|---|---|---|---|
| request timeout | 30s | `src/gateway/client.ts` | A single upstream call |
| redirects | 10 | `src/gateway/client.ts` | Hops followed by hand, then a 504 |
| contracts page size | 20 | `src/gateway/client.ts` | Contracts asked per page when following `GET /my/contracts` (the game's maximum) |
| contracts page cap | 50 | `src/gateway/client.ts` | Pages read after the bare one (1000 contracts), then a 502; an upstream that ignores `page` or over-reports its total cannot spend the rate budget without end |
| reconcile page size | 20 | `src/copy/reconcile.ts` | Ships and contracts asked per page by a reconcile (the game's maximum); no page cap |
| copy retry hint | 10s | `src/copy/read.ts` | `Retry-After` of a copy read before the first reconcile |
| differences page | 100 | `src/copy/index.ts` | Most differences one `GET /copy/differences` holds |
| difference retention | 30 days | `src/copy/reconcile.ts` | How long a recorded difference is kept |
| request body | 1 MiB | `src/http/body.ts` | An inbound request body |
| introspection timeout | 1s | clerk-client | One call to auth-service, body read included. Fixed by the fixture's contract |
| reset date timeout / answer | 2s / 64 KiB | `src/authStatus.ts` | One read of auth-service's status, by a reconcile or the reset watch |
| reset check interval | 60 s | `src/copy/index.ts` | How often the reset date is asked, and a failed replacement tried again (meta#415) |
| answer window | 30s | `src/ledger/window.ts` | How long after a read a late answer is still held against it |
| earnings window | 168 h | `src/ledger/earnings.ts` | Most `hours` an earnings read takes (one universe) |
| hour windows per statement | 24 | `src/ledger/earnings.ts` | Windows the fleet read asks the store for at a time, as often as `hours` needs |
| reads waiting, per queue | 20 | `src/http/readQueue.ts` | Earnings reads (callers sharing a routes read included), `GET /transactions` with the deliveries reads, and `GET /rank`, each behind its one under way; one more is a `503` with `Retry-After: 1` |
| copy reads waiting | 40 | `src/http/readQueue.ts` | The public reads of the stored copy |
| rank walk interval | 1 h (looked at every 5 min, first after 1 min) | `src/rank/index.ts` | At most one walk of `GET /agents` an hour, failed ones included; none begins while a call waits in st-gateway's queues |
| rank walk size | 20 per page, 50 pages | `src/rank/index.ts` | Most agents a walk reads (1000); with more, or with one missed, it stores nothing |
| introspection answer | 64 KiB | clerk-client | auth-service's answer; anything larger is a `503` |
| default / max `limit` | 100 / 1000 | `src/controllers/history.controller.ts` | `GET /transactions` page size and ceiling |
| `headersTimeout` / `requestTimeout` | 10s / 30s | `src/server.ts` | Slow inbound clients |
| `keepAliveTimeout` | 120s | `src/server.ts` | Keep-alive connections |
| pool lifetime | 3m | `src/db/sql.ts` | Connection recycling, well inside MySQL's `wait_timeout` |
| pool size | 16 | `src/db/sql.ts` | Connections |
| ping attempts × delay | 15 × 2s | `src/db/setup.ts` | How long startup waits for MySQL |

## Storage

The history, the ledger and the rank are in MongoDB (above); their MySQL tables are only read by the one-off copies. They and the five old copy tables are created and migrated on every boot (`src/db/migrate.ts`). The migration is idempotent: it consults
`information_schema` before widening a column or adding an index, so a boot against an
up-to-date database issues no DDL beyond `CREATE TABLE IF NOT EXISTS`.

| Table | Written by | Read by |
|---|---|---|
| `contracts`, `contract_deliveries`, `transactions` | nothing since meta#573 | the one-off copy into MongoDB |
| `copy_ship`, `copy_contract`, `copy_agent`, `copy_state` | nothing since meta#574 | nothing |
| `copy_difference` | nothing since meta#574 | the one-off take-over into MongoDB |
| `rank_state` | the hourly rank walk; a reconcile's status read writes the reset date and next reset time | `GET /rank` (one row) |
| `ledger_cycle` | `POST /earnings/cycles` | the routes read (one row per finished cycle and ledger; kept forever) |
| `ledger`, `ledger_entry` | every applied answer that moved credits; a reconcile writes `difference` rows and the `checked_*`, `reset_date` and `ended_at` columns | the `/earnings` routes (one ledger per agent and headquarters, one row per movement; kept forever) |

Money columns are `BIGINT`. A late-game agent's credit balance passes `INT`'s ceiling of
2,147,483,647, at which point MySQL in strict mode rejects the insert and in non-strict mode
silently clamps it.

Both ends of the connection are pinned to UTC. MySQL converts `TIMESTAMP` columns to the
session time zone on the way in and back out, so without that pinning every recorded time
round-trips to a different instant.

## Known limitations

Things this implementation deliberately does not do, and honest gaps.

* **auth-service is a hard dependency for every credentialed request.** Down, slow or
  misconfigured, it turns every mutation and every token-bearing read into a `503`. Anonymous
  reads of `/transactions` and `/deliveries`, and health, keep working. Accepted in decision 21;
  there is no cache and no local fallback by design.
* **History writes are best-effort.** A purchase that succeeds upstream but fails to persist
  returns 200 and logs the failure. The game state cannot be rolled back, so the history is
  allowed to be incomplete: a row is tried again from memory only (see The history), there is no outbox on disk and no
  reconciliation job.
* **Error bodies are not one shape.** Auth rejections are JSON; validation and upstream errors
  are plain text. Unifying them would change the wire format for existing consumers.
* **An upstream 401 is indistinguishable at the status-code level from an invalid session.** It means st-gateway's injected credential was rejected (auth-service has no
  token, or a universe reset), not that the caller did anything wrong; read the body.
* **`contracts` is written but never read.** It is populated on accept and fulfil against a
  reporting need that does not exist yet.
* **Migrations run at startup with no locking.** Two instances booting simultaneously against a
  fresh database can race on `CREATE INDEX`. In practice this deployment runs one instance.
* **`TIMESTAMP` columns stop working in 2038.** Not a concern for a game service, noted so the
  choice is a choice.
* **The MySQL DDL is checked against a real server only in CI.** Unit tests use a fake `Sql`;
  `mysql.integration.test.ts` runs the migration and the queries on a real MySQL when
  `TEST_MYSQL_HOST` is set.

## References

* SpaceTraders API — https://spacetraders.stoplight.io/docs/spacetraders/11f2735b75b02-space-traders-api
* auth-design.md decision 23 (agent-service and auth-service in TypeScript), in meta
