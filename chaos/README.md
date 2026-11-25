# Fault injection

Runs simulated users against a Redis primary, one replica, and three Sentinels, injects one
fault per scenario, and checks what the clients observed.

## Invariants

| Check | Violation |
|---|---|
| Capacity | More passes seen admitted at the same moment than the room capacity |
| Order | A pass with a lower join sequence was admitted later, or was still waiting well after the other got in |
| Sequence rollback | A fresh join that started after another finished got a sequence not above it: a failover dropped acknowledged writes |
| Eviction | An admitted pass ended without leaving while heartbeats were still landing (lost by Redis, or expired early) |

Lost waiting passes are reported separately: the user lost their place but was not admitted yet.

The join sequence is the order Redis processed joins, which is the promised admission order. A
join that times out on the client may still have run, so a retry can return that earlier pass;
such retries are excluded from the rollback check and counted as `ambiguousJoins`.

Every check uses what the clients saw, so the counts are a lower bound.

## Scenarios

| Name | Fault |
|---|---|
| `no-fault` | None. Checks the checker: everything must be 0 |
| `pause-under-detection` | Primary paused 1.5 s, shorter than Sentinel's 3 s down-after |
| `pause-past-detection` | Primary paused 8 s; Sentinel fails over while the old primary is frozen |
| `kill-primary` | Primary killed; Sentinel fails over; the old primary restarts 10 s later as a replica |

Workload: 120 users over 3 Turnway instances, capacity 20, 10 s TTLs, 1 s heartbeats, 45 s run,
fault at 15 s.

## Run

Requires Docker. Uses ports 6410-6411 and 26410-26412.

```sh
pnpm build
node chaos/run.mjs                    # every scenario
node chaos/run.mjs kill-primary       # one scenario
node --test chaos/invariants.test.mjs # checker unit tests
```

Each run writes its JSON to `docs/chaos/`, which is git-ignored.

Not covered yet: network latency and packet loss, partitions between Sentinels, and clock skew.
