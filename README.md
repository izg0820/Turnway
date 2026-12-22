# Turnway

[![CI](https://github.com/izg0820/Turnway/actions/workflows/ci.yml/badge.svg)](https://github.com/izg0820/Turnway/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/turnway)](https://www.npmjs.com/package/turnway)

English | [한국어](https://github.com/izg0820/Turnway/blob/main/README.ko.md)

A Redis-backed waiting room for Node.js. Users join a queue, Turnway admits them in arrival order
up to a capacity you set, and your application checks admission before protected work. Built for
ticket sales, course registration, limited drops, and other traffic spikes. Ships a NestJS module
and a framework-free entry point for Express, Fastify, Hono, or a plain script.

![Three browsers join a full room of 100 behind simulated users, watch their place in line drop, and get in in the order they joined](https://raw.githubusercontent.com/izg0820/Turnway/main/assets/demo.gif)

> **Status:** the library core is implemented and covered by unit and real-Redis integration
> tests. Redis failures have been tested only locally, not in production.

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Rooms](#rooms)
- [NestJS](#nestjs)
- [API](#api)
- [Heartbeats and expiry](#heartbeats-and-expiry)
- [Admission](#admission)
- [Your application's responsibilities](#your-applications-responsibilities)
- [Production](#production)
- [Performance](#performance)
- [Current boundaries](#current-boundaries)
- [Demo](#demo)

## Requirements

- **Node.js**: `>= 20.11`
- **Redis**: `7.4` or `8.x`, with `maxmemory-policy noeviction`
- **ioredis**: `^5.3`
- **NestJS** (optional): `10` or `11`

## Quick start

```bash
npm install turnway ioredis
# or
pnpm add turnway ioredis
yarn add turnway ioredis
```

```yaml
# rooms.yaml
generation: 1
rooms:
  ticket-sale:
    capacity: 500
```

```ts
import { createTurnway } from 'turnway/standalone';

const turnway = await createTurnway({
  redis: { url: process.env.REDIS_URL! },
  spec: './rooms.yaml',
  replicaAcks: 0, // a Redis without replicas (see Production)
});

const pass = await turnway.service.join('ticket-sale', userId);              // join the queue
await turnway.service.heartbeat('ticket-sale', userId, pass.passId);         // keep the pass alive
await turnway.service.assertAdmitted('ticket-sale', userId, pass.passId);    // before protected work
await turnway.service.leave('ticket-sale', userId, pass.passId);             // free the slot

await turnway.close();
```

On NestJS, register `TurnwayModule` instead (see [NestJS](#nestjs)).

## How it works

```text
Join → Wait → Get admitted → Access the service → Leave or expire
```

1. A user joins and receives a waiting pass.
2. While waiting, the client checks its status and sends heartbeats to keep the pass valid.
3. When a slot frees up, the next user in line is admitted.
4. The service verifies admission before protected work.
5. Leaving or expiring frees the slot for the next user.

Redis keeps queue order and active sessions in sorted sets, and Lua scripts update them
atomically.

## Rooms

Rooms live in a YAML file:

```yaml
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
`spec` also takes the same structure as an object instead of a file path.

### Changing rooms

Each instance applies its spec to Redis on startup, and every operation reads room settings from
there. Raise `generation` whenever you change the file:

- A higher generation replaces the applied spec. Instances still running the old file follow it on
  their next call, so a rolling deploy needs no restart of the old pods.
- A lower generation is ignored with a warning, so an old pod restarting mid-rollout cannot roll
  the change back.
- The same generation with different rooms fails startup with `GENERATION_CONFLICT`. Defaults are
  filled in before the comparison, so an upgrade that changes a default also needs a new
  generation for files that omit that field.

If Redis loses data, the highest generation still running restores it within one admission
interval.

Lowering `capacity` evicts no one: admitted users keep their sessions, and new admissions wait
until the count drops below the new limit. New TTLs apply from the next heartbeat.

A room removed from the file is drained: `join()` fails with `ROOM_DRAINING`, waiting passes
expire on the next admission run, admitted sessions continue until they leave or expire, and then
the room's keys are deleted. Adding the room back in a later generation makes it active again.

## NestJS

```ts
import { Module } from '@nestjs/common';
import { TurnwayModule } from 'turnway';

@Module({
  imports: [
    TurnwayModule.forRoot({
      redis: { url: process.env.REDIS_URL! },
      spec: './rooms.yaml',
      replicaAcks: 0, // a Redis without replicas (see Production)
    }),
  ],
})
export class AppModule {}
```

Then inject `TurnwayService`. `@nestjs/common`, `@nestjs/core`, and `reflect-metadata` are needed
only for this entry point. `forRootAsync({ imports, inject, useFactory })` reads options from
another module; `useClass` / `useExisting` accept a `TurnwayOptionsFactory`.

| Option | Default | Meaning |
|---|---|---|
| `keyPrefix` | `wr` | Prefix of every Redis key. Give each deployment sharing one Redis its own |
| `logger` | NestJS `Logger`; stderr in `createTurnway()` | Object with `debug`, `warn`, and `error` |
| `isGlobal` | `false` | `forRoot` / `forRootAsync` only. Registers the module globally |

A relative `spec` path resolves against the working directory. Pass `redis: { client }` to reuse
an existing client; Turnway closes only the connections it created.

## API

| Method | Returns |
|---|---|
| `join(roomId, userId)` | A new pass, or the caller's existing valid pass |
| `check(roomId, userId, passId)` | Current state, queue position, expiry |
| `heartbeat(roomId, userId, passId)` | Extends a valid pass, never revives an expired one |
| `leave(roomId, userId, passId)` | Cancels a wait or ends a session |
| `assertAdmitted(roomId, userId, passId)` | The active session, or throws `NotAdmittedError` |
| `status(roomId)` | Applied settings, `phase`, `generation`, `observedGeneration`, waiting and admitted counts |
| `rooms()` | Room ids in the applied spec, draining rooms included |
| `runAdmission(roomId)` | Runs one admission pass now |

Pass state is a discriminated union on `state`: `WAITING`, `ADMITTED`, `LEFT`, `EXPIRED`.

### Request flow

1. Authenticate the request and apply participation rules, then call `join()` with the
   authenticated user's ID.
2. Return the pass to the client. While waiting, the client polls `check()` and sends
   `heartbeat()`.
3. On each protected request, call `assertAdmitted()` on the server first.
4. Keep heartbeats going while the session must stay active, and call `leave()` when the user
   finishes; otherwise the slot is held until expiry.
5. Stop heartbeats once the pass is `LEFT` or `EXPIRED`, and handle `PASS_NOT_FOUND` for a
   deleted pass. A new attempt starts with `join()`.

### Errors

Waiting and expiry are pass states, not errors. Every library error extends `WaitingRoomError`
and carries a `code`:

`INVALID_ARGUMENT`, `ROOM_NOT_REGISTERED`, `ROOM_DRAINING`, `GENERATION_CONFLICT`,
`PASS_NOT_FOUND`, `PASS_OWNER_MISMATCH`, `NOT_ADMITTED`, `STORAGE_FAILURE`.

An invalid spec, including a YAML syntax error with its line, fails startup with
`INVALID_ARGUMENT`. HTTP status codes are not part of the contract; map errors to responses in
your application.

## Heartbeats and expiry

Your client sends heartbeats, through your server calling `heartbeat()`. Turnway does not send
them for you: a heartbeat means the user is still there, so a closed tab should stop them.

A waiting pass expires `waiting` (60 s) after the last heartbeat; `check()` reads status without
extending it. An expired user loses their place, and rejoining puts them at the back. After
admission, heartbeats extend the session by `session`, never past `maxStay` from first admission.
Use `leave()` to give up a place or a slot early.

Pick a heartbeat interval well under the TTL, allowing for network delays. Expired sessions stop
counting toward capacity immediately, even before their data is cleaned up.

## Admission

Turnway runs admission on a timer inside your app process, every second by default
(`admission: { enabled, intervalMs, batchSize, expiryScanLimit, maxBackoffMs }`). Each run covers
every room in the spec applied to Redis. Set `enabled: false` on instances that should not admit,
and call `runAdmission(roomId)` to run it yourself.

## Your application's responsibilities

Turnway maintains queue order, capacity, pass ownership, admission state, and expiry. Each user ID
holds at most one live pass per room; it cannot tell whether two user IDs are the same person.

Authentication, bot protection, multi-account abuse, and access policy are up to your
application. Derive `userId` from the authenticated request on every call, never from the client.
A `passId` identifies a pass but does not authenticate the caller, so always verify with
`assertAdmitted()` on the server.

## Production

- Redis 7.4 or 8.x with `maxmemory-policy noeviction`. Enable AOF if state must survive a restart.
- Turnway fails closed: when Redis is unreachable or refuses writes, every call throws
  `STORAGE_FAILURE`, `assertAdmitted()` included.

### High availability

Run Sentinel with at least two replicas, and set this on every node:

```
min-replicas-to-write 1
min-replicas-max-lag 1
```

Keep `replicaAcks` at its default 1, so each write waits for a replica. It costs latency (p99 9.8
→ 70 ms at 25,000 calls/s). Use `replicaAcks: 0` for a Redis without replicas. With both settings,
local fault-injection runs lost no acknowledged write
([results](https://github.com/izg0820/Turnway/blob/main/chaos/README.md#results)).

## Performance

One local Redis with 500,000 users queued, no HTTP: 25,000 check/heartbeat
calls per second at p99 9.5 ms, saturating near 50,000. See
[benchmarks](https://github.com/izg0820/Turnway/blob/main/benchmarks/README.md).

## Current boundaries

- Capacity counts active sessions, not requests per second.
- A disconnected user holds a slot until the session expires.
- Admission follows the order Redis processed the joins.
- One Redis primary, optionally with Sentinel. Redis Cluster is not supported.
- `position` is an upper bound: expired waiters not yet cleaned up can still count ahead of you.
- Performance and Redis failures were measured only locally. Treat the default timings as starting
  points.
- Turnway is at 0.x, so a minor release may change the API. Pin the version and check the
  [changelog](https://github.com/izg0820/Turnway/blob/main/CHANGELOG.md) before upgrading.

## Demo

`apps/demo` is a NestJS app with a browser page. Its room holds 100 people, and 400 simulated users
keep it full with a line of a few hundred; set `DEMO_BOTS=0` to turn them off. Each browser gets a
signed cookie as its user ID, so use different browsers or profiles to act as different users. In
production, take `userId` from your authenticated session instead.

```sh
pnpm install
pnpm redis:up
pnpm demo              # http://localhost:3000
```

`pnpm demo:record` replays the GIF scenario with Playwright, then a simulated Redis outage, and
rewrites `assets/demo.gif` only when every check passes. Set `DEMO_COOKIE_SECRET` (32+
characters) to keep users across restarts.
