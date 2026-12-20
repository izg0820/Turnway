# Fault injection

Runs simulated users against a Redis primary, two replicas, and three Sentinels, injects one
fault per scenario, and checks what the clients observed.

## Invariants

| Check | Violation |
|---|---|
| Capacity | More passes seen admitted, or let through by `assertAdmitted()`, at the same moment than the room capacity |
| Order | A pass with a lower join sequence was admitted later, or was still waiting well after the other got in |
| Sequence rollback | A fresh join that started after another finished got a sequence not above it: a failover dropped acknowledged writes |
| Eviction | An admitted pass ended without leaving while heartbeats were still landing (lost by Redis, or expired early) |

Lost waiting passes are reported separately: the user lost their place but was not admitted yet.

The join sequence is the order Redis processed joins, which is the promised admission order. A
join that times out on the client may still have run, so a retry can return that earlier pass;
such retries are excluded from the rollback check and counted as `ambiguousJoins`.

Every check uses what the clients saw, so the counts are a lower bound.

## Protected calls

The order and rollback checks count violating pairs with a sort and a sweep, not by comparing
every pair, so a run with hundreds of thousands of passes checks in about a second. Reports keep
the count and up to five sample pairs.

While a pass is admitted, its user also calls `assertAdmitted()` every heartbeat interval, as
the application would before protected work. A call that passes extends the pass's admitted
interval, so the capacity check also catches a stale or cut-off primary letting someone through.
`protectedCalls` counts passes and failures.

These extra calls add load (`calls.protectedPerSecond`), so call counts are not comparable with
runs from before they were added. `instances` breaks failures down per Turnway instance.

## Scenarios

| Name | Fault |
|---|---|
| `no-fault` | None. Checks the checker: everything must be 0 |
| `pause-under-detection` | Primary paused 1.5 s, shorter than Sentinel's 3 s down-after |
| `pause-past-detection` | Primary paused 8 s; Sentinel fails over while the old primary is frozen |
| `kill-primary` | Primary killed; Sentinel fails over; the old primary restarts 10 s later as a replica |
| `kill-primary-heavy` | `kill-primary` with 5-15 s holds, several times the admission and leave rate |
| `partition-primary` | Primary cut off from the replicas and Sentinels for 12 s by iptables. Every Turnway instance can still reach it; the last one also loses its Sentinel connections, so it stays on the old primary until Sentinel demotes it |
| `partition-primary-min-replicas` | Same, with `min-replicas-to-write 1` and `min-replicas-max-lag 1` on every node |
| `partition-primary-replica-acks` | Same, with Turnway's `replicaAcks: 1` as well |
| `kill-primary-replica-acks` | `kill-primary` with both settings |

Workload: one room, 200,000 users over 3 Turnway instances, capacity 5,000. Users arrive over
the first 10 s, poll every 10 s while waiting, and heartbeat every 2 s once admitted, holding
30-60 s. Waiting and session TTLs are 30 s; the session TTL counts from admission, so it has to
outlast the waiting poll that reports it. 240 s run, fault at 60 s.

## Results

One run per scenario on one machine with no network latency (one primary, two replicas, three
Sentinels, 3 Turnway instances; about 22,000 calls/s):

| Fault | Result |
|---|---|
| Primary killed, or paused 8 s | No acknowledged write lost, and no more than capacity admitted or let through by `assertAdmitted()`. Calls failed for 4.7 s (killed) and 7.0 s (paused) |
| Primary killed, with 5-15 s holds | Same. Calls failed for 4.2 s |
| Primary partitioned 12 s, no `min-replicas` | The old primary took writes for 22 s, until Sentinel demoted it 10 s after the partition healed. Those writes were lost: 1,183 waiting users lost their place, 798 admitted users lost their session, and admission order broke. Capacity held. No call failed |
| Same, with `min-replicas-to-write 1` | The old primary took writes for 1.6 s, and those were lost: 253 waiting users lost their place and 151 admitted users lost their session. Capacity and admission order held. The instance on its side failed calls for 20 s, the others for 3 s |
| Same, with `replicaAcks: 1` as well | No violation: no write reported as done was lost, and no waiting user lost their place. The instance on the old primary's side failed calls for 21 s; on the other two, failures spanned 4 s and 37 s |
| Primary killed, with both settings | No violation. Calls failed for 4.8 s |

The results show these paths can work, not how often they fail.

The ioredis client in those runs used `sentinels`, `failoverDetector: true`,
`commandTimeout: 2000`, and `maxRetriesPerRequest: 1`, so an outage surfaces as an error
within seconds instead of a hung request.

## Run

Requires Docker. Uses ports 6410-6412 and 26410-26412. The partition scenarios start a sidecar
that installs iptables with `apk`, so they need network access.

```sh
pnpm build
node chaos/run.mjs                    # every scenario
node chaos/run.mjs kill-primary       # one scenario
node --test chaos/invariants.test.mjs # checker unit tests
```

Each run writes its JSON to `docs/chaos/`, which is git-ignored.

Not covered yet: network latency and packet loss, partitions between Sentinels, and clock skew.
