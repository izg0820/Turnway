# turnway

A Redis-backed virtual waiting room for Node.js. Users join a queue, the library admits them in
arrival order up to a configured capacity, and your application verifies admission before running
protected work.

Ships a NestJS module and a framework-free entry point, so it also runs on Express, Fastify,
Hono, or a plain script.

![Three browsers sharing a room with capacity 2: two are admitted, the third waits and is admitted when one leaves](https://raw.githubusercontent.com/izg0820/TurnWay/main/assets/demo.gif)

> **Status:** the library core is implemented and covered by unit and real-Redis integration
> tests. A local load-testing script and a [browser demo](https://github.com/izg0820/TurnWay#demo)
> are available. Production failure validation remains incomplete.

## Install

```bash
pnpm add turnway ioredis
```

`ioredis` is the only required peer dependency. `@nestjs/common`, `@nestjs/core`, and
`reflect-metadata` are optional peers, needed only for the NestJS entry point.

## Declare rooms

Rooms live in a YAML file:

```yaml
# rooms.yaml
generation: 1
rooms:
  ticket-sale:
    capacity: 500
    maxStay: 10m
  course-reg:
    capacity: 200
    waiting: 2m
```

| Field | Default | Meaning |
|---|---|---|
| `capacity` | required | Maximum number of concurrent admitted sessions |
| `waiting` | `60s` | How long a waiting pass stays valid without a heartbeat |
| `session` | `60s` | How long an admitted session stays valid without a heartbeat |
| `maxStay` | `10m` | Hard limit on a session, measured from first admission |
| `retention` | `60s` | How long finished passes are kept before deletion |

Durations take `ms`, `s`, `m`, or `h`, up to 7 days. Unknown fields are rejected, so a typo fails
at startup instead of falling back to a default. Room ids allow letters, digits, `.`, `_`, and `-`.

### Changing rooms

On startup each instance applies its spec to Redis, and every operation reads room settings from
there. Raise `generation` whenever you change the file:

- A higher generation replaces the applied spec. Instances still running the old file follow it on
  their next call, so a rolling deploy needs no restart of the old pods.
- A lower generation is ignored with a warning; that instance runs on the applied spec. An old
  pod restarting mid-rollout cannot roll the change back.
- The same generation with different rooms fails startup with `GENERATION_CONFLICT`. Defaults are
  filled in before the comparison, so an upgrade that changes a default also needs a new
  generation for files that omit that field.

The admission worker re-applies the instance's spec on every run. If Redis loses data, the
highest generation still running restores itself within one interval.

Lowering `capacity` does not evict anyone: admitted users keep their sessions, and new admissions
wait until the count drops below the new limit. New TTLs apply from the next heartbeat.

A room removed from the file is drained: `join()` fails with `ROOM_DRAINING`, waiting passes
expire on the next admission run, admitted sessions continue until they leave or expire, and then
the room's keys are deleted. Adding the room back in a later generation makes it active again.

`status(roomId)` reports `phase`, `generation`, and `observedGeneration`, the generation the
admission worker last reconciled.

## Register the module (NestJS)

```ts
import { Module } from '@nestjs/common';
import { TurnwayModule } from 'turnway';

@Module({
  imports: [
    TurnwayModule.forRoot({
      redis: { url: process.env.REDIS_URL! },
      spec: './rooms.yaml',
      // Defaults to 1, which needs a replica; 0 for a Redis without replicas (see Failover)
      replicaAcks: 0,
    }),
  ],
})
export class AppModule {}
```

A relative `spec` path resolves against the working directory. `spec` also takes the same
structure as an object, `{ generation: 1, rooms: { 'ticket-sale': { capacity: 500 } } }`.

`forRootAsync({ imports, inject, useFactory })` is available when the options come from another
module. `useClass` / `useExisting` accept a `TurnwayOptionsFactory`.

Other options:

| Option | Default | Meaning |
|---|---|---|
| `keyPrefix` | `wr` | Prefix of every Redis key. Give each deployment sharing one Redis its own |
| `logger` | NestJS `Logger`; stderr in `createTurnway()` | Object with `debug`, `warn`, and `error`, used for background work and configuration failures |
| `isGlobal` | `false` | `forRoot` / `forRootAsync` only. Registers the module globally |

You can also hand over an existing client with `redis: { client }`. The library closes only the
connections it created; an injected client stays open after the module shuts down.

Admission runs as a background job inside the module: `admission: { enabled, intervalMs,
batchSize, expiryScanLimit, maxBackoffMs }`. Each run covers every room in the applied spec,
including rooms added by a newer generation. Turn `enabled` off on instances that should not
promote, and call `runAdmission(roomId)` yourself when you need to control timing.

### Heartbeats and expiry

A waiting pass expires 60 seconds after joining by default. Each heartbeat renews that TTL;
`check()` only reads status and does not extend it. If heartbeats stop, for example after a browser
tab closes, the pass expires and the user loses their place. Rejoining after expiry creates a new
pass at the back of the queue.

After admission, heartbeats extend `session` without exceeding `maxStay`,
measured from the first admission. Heartbeats cannot revive an expired pass. Use `leave()` to
cancel a wait or release an admitted session early.

Expired admitted sessions stop counting toward capacity immediately. Redis data cleanup is
bounded per operation; pending deletion does not hold a slot. Expired waiting entries can still
affect the reported queue position until cleaned up.

Choose a heartbeat interval shorter than the applicable TTL, allowing for network delays.
Setting `waiting` to `24h` still renews it on each heartbeat; it does not impose a fixed
24-hour deadline from joining.

## Without NestJS

```ts
import { createTurnway } from 'turnway/standalone';

const turnway = await createTurnway({
  redis: { url: process.env.REDIS_URL! },
  spec: './rooms.yaml',
  replicaAcks: 0, // a Redis without replicas (see Failover)
});

await turnway.service.join('ticket-sale', userId);

// on shutdown
await turnway.close();
```

`createTurnway()` applies the spec and starts the admission worker when enabled before
resolving. It loads no NestJS packages. The handle exposes the same
`service` described below.

## Use the service

```ts
import { Injectable } from '@nestjs/common';
import { TurnwayService } from 'turnway';

@Injectable()
export class TicketService {
  constructor(private readonly turnway: TurnwayService) {}

  async enterQueue(userId: string) {
    return this.turnway.join('ticket-sale', userId);
  }

  async withAdmission<T>(userId: string, passId: string, work: () => Promise<T>): Promise<T> {
    // Verify admission immediately before the protected work
    await this.turnway.assertAdmitted('ticket-sale', userId, passId);
    return work();
  }
}
```

| Method | Returns |
|---|---|
| `join(roomId, userId)` | A new pass, or the caller's existing valid pass |
| `check(roomId, userId, passId)` | Current state, queue position, expiry |
| `heartbeat(roomId, userId, passId)` | Extends a valid session, never revives an expired one |
| `leave(roomId, userId, passId)` | Cancels a wait or ends a session |
| `assertAdmitted(roomId, userId, passId)` | The active session, or throws `NotAdmittedError` |
| `status(roomId)` | Applied settings, phase, generations, valid waiting and admitted counts |
| `rooms()` | Room ids in the applied spec, draining rooms included |
| `runAdmission(roomId)` | Runs one admission pass on demand |

State is a discriminated union on `state`: `WAITING`, `ADMITTED`, `LEFT`, `EXPIRED`.

### Request flow

1. Authenticate the request and apply participation rules before calling `enterQueue()`.
   Pass the authenticated user's ID, not a user-supplied ID.
2. Return the pass to the client. While waiting, use `check()` to poll status and `heartbeat()`
   to renew the pass. Both require the authenticated user's ID and the pass ID.
3. Once admitted, verify admission again on each protected request. For example,
   `withAdmission(user.id, passId, () => bookingService.reserve(user.id))` checks admission on
   the server before making the reservation.
4. Keep sending heartbeats if the admitted session must stay active. Call `leave()` when the
   user finishes or cancels; otherwise the session holds its slot until expiry.
5. Stop heartbeats when the pass is `LEFT` or `EXPIRED`. If the pass has already been deleted,
   handle `PASS_NOT_FOUND`. A new attempt starts with `join()`.

## Errors

Waiting and expiry are returned as pass states. `assertAdmitted()` throws `NotAdmittedError`
for a waiting or finished pass; a deleted pass produces `PassNotFoundError`. Every library error
extends `WaitingRoomError` and carries a `code`:

`INVALID_ARGUMENT`, `ROOM_NOT_REGISTERED`, `ROOM_DRAINING`, `GENERATION_CONFLICT`,
`PASS_NOT_FOUND`, `PASS_OWNER_MISMATCH`, `NOT_ADMITTED`, `STORAGE_FAILURE`.

An invalid spec, including a YAML syntax error with its line, fails startup with
`INVALID_ARGUMENT`.

HTTP status codes and `HttpException` are not part of the public contract — map errors to
responses in your own application.

## What the library does and does not do

Turnway maintains queue order, capacity, pass ownership, admission state, and expiry. Repeated
joins for the same `userId` return that user's existing live pass in the room. Different user IDs
are separate participants; the library does not determine whether they belong to the same person.

Your application is responsible for authentication, bot protection, preventing abuse through
multiple accounts, access policy, transport, and error translation. Apply these checks in a guard,
middleware, or service before calling `join()`. No Turnway-specific guard interface is required.

Derive `userId` from the authenticated request on every call. A `passId` identifies a pass;
possession of it does not authenticate the caller. Verify admission with `assertAdmitted()` on
the server before protected work, even if the client previously received an admitted status.

## Performance

With 500,000 users queued, one local Redis served 25,000 check/heartbeat calls per second at
p99 9.5 ms and saturated near 50,000. These are single local runs without HTTP; see the
[benchmarks](https://github.com/izg0820/TurnWay/blob/main/benchmarks/README.md) for conditions
and limits.

## Current boundaries

- Capacity is measured in active sessions, not requests per second.
- A disconnected user holds a slot until the session expires.
- Admission follows the order in which joins are processed by Redis.
- Targets one Redis primary, optionally with Sentinel failover (see [Failover](#failover)). Redis Cluster is not supported.
- `position` is an upper bound: expired waiters that have not been cleaned up yet can still be
  counted ahead of you.
- Performance has been measured only locally, without HTTP (see [Performance](#performance)).
  Treat the default timings as starting points.

## Redis requirements

Tested on Redis 7.4 and 8.x; earlier versions are not tested. Use a release that still receives
security fixes. Waiting state is the source of truth, so the instance must not evict it: run
with `maxmemory-policy noeviction`, and enable AOF persistence if you need state to survive a
restart.

Turnway fails closed. When Redis cannot be reached, or refuses writes, every call throws
`STORAGE_FAILURE`, `assertAdmitted()` included, so nothing is let through on stale or unknown
state. Redis refuses writes on a replica, when out of memory, and on a primary short of
`min-replicas-to-write`; Turnway's scripts are declared as writing, so Redis refuses its reads
there too.

### Failover

For failover, run Redis Sentinel with at least two replicas and set this on every node, since any
of them can become the primary:

```
min-replicas-to-write 1
min-replicas-max-lag 1
```

At startup, Turnway logs a warning if the primary has replicas but `min-replicas-to-write` is
off. It reads `INFO replication` for this; if that command is disabled, the check is skipped.

The setting still lets a cut-off primary acknowledge writes for up to about two seconds, until
it notices the replicas are gone. `replicaAcks` closes that gap, and defaults to 1: after each
join, heartbeat, leave, and admission, Turnway runs `WAIT <replicaAcks> 1000` and fails the call
with `STORAGE_FAILURE` unless that many replicas have the write. The write may still have landed
on the primary, so a retried `join()` returns the same pass and a retried `leave()` changes
nothing. Reads are not waited on.

Because every write would otherwise fail, startup fails with `INVALID_ARGUMENT` when the primary
has fewer online replicas than `replicaAcks`. Pass `replicaAcks: 0` for a Redis without
replicas.

`WAIT` holds the connection until a replica answers, which costs throughput. With one local
replica and 500,000 users (one run each): `join()` throughput fell from 42,841/s to 36,166/s; at
10,000 calls/s latency was unchanged; at 25,000 calls/s the p99 rose from 9.8 ms to 70 ms, and
131 ms for heartbeats.

Replication is asynchronous, so a failover can drop writes Redis already acknowledged. The main
risk is a primary cut off from its replicas and Sentinels while application servers can still
reach it. It keeps accepting joins, leaves, and admissions until it is demoted, and that work is
discarded when it rejoins. With the setting, it refuses writes (`NOREPLICAS`, surfaced as
`STORAGE_FAILURE`) once no replica has acknowledged within the lag. Short of that, writes are
still lost. Application servers on its side get errors until the partition heals and Sentinel
demotes it. With only one replica, losing that replica stops all writes, hence two.

Measured locally with the [fault-injection harness](https://github.com/izg0820/TurnWay/blob/main/chaos/README.md)
(one primary, two replicas, three Sentinels, 3 Turnway instances; one room of capacity 5,000,
200,000 users, about 22,000 calls/s; one run each):

| Fault | Result |
|---|---|
| Primary killed, or paused 8 s | No acknowledged write lost, and no more than capacity admitted or let through by `assertAdmitted()`. Calls failed for 4.7 s (killed) and 7.0 s (paused) |
| Primary killed, with 5-15 s holds | Same. Calls failed for 4.2 s |
| Primary partitioned 12 s, no `min-replicas` | The old primary took writes for 22 s, until Sentinel demoted it 10 s after the partition healed. Those writes were lost: 1,183 waiting users lost their place, 798 admitted users lost their session, and admission order broke. Capacity held. No call failed |
| Same, with the setting above | The old primary took writes for 1.6 s, and those were lost: 253 waiting users lost their place and 151 admitted users lost their session. Capacity and admission order held. The instance on its side failed calls for 20 s, the others for 3 s |
| Same, with `replicaAcks: 1` as well | No violation: no write reported as done was lost, and no waiting user lost their place. The instance on the old primary's side failed calls for 21 s; on the other two, failures spanned 4 s and 37 s |
| Primary killed, with both settings | No violation. Calls failed for 4.8 s |

Each fault was run once, on one machine with no network latency. The results show these paths
can work, not how often they fail. Not tested: latency and packet loss, partitions between
Sentinels, clock skew, and Redis Cluster.

The ioredis client in those runs used `sentinels`, `failoverDetector: true`,
`commandTimeout: 2000`, and `maxRetriesPerRequest: 1`, so an outage surfaces as an error
within seconds instead of a hung request.
