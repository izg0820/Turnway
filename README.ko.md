# Turnway

[![CI](https://github.com/izg0820/TurnWay/actions/workflows/ci.yml/badge.svg)](https://github.com/izg0820/TurnWay/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/turnway)](https://www.npmjs.com/package/turnway)

[English](https://github.com/izg0820/Turnway/blob/main/README.md) | 한국어

Redis 기반 Node.js 대기열 라이브러리입니다.

티켓 예매나 수강 신청처럼 사람이 한꺼번에 몰릴 때, 들어온 순서대로 줄을 세우고 자리가 나는
만큼만 들여보냅니다. NestJS 모듈로 쓸 수도 있고, Express, Fastify, Hono 같은 다른 환경에서도
쓸 수 있습니다.

![정원 100명이 꽉 찬 방에 브라우저 세 개가 줄을 서고, 순번이 줄어들다가 줄 선 순서대로 입장하는 장면](https://raw.githubusercontent.com/izg0820/Turnway/main/assets/demo.gif)

> 핵심 기능은 구현했고 단위 테스트와 Redis 통합 테스트로 검증했습니다. Redis 장애 상황은 로컬에서만
> 시험했고 실서비스에서는 아직 검증하지 않았습니다.

- [요구 사항](#요구-사항)
- [빠른 시작](#빠른-시작)
- [동작 방식](#동작-방식)
- [방 설정](#방-설정)
- [NestJS](#nestjs)
- [API](#api)
- [하트비트와 만료](#하트비트와-만료)
- [입장 처리](#입장-처리)
- [애플리케이션에서 할 일](#애플리케이션에서-할-일)
- [운영](#운영)
- [성능](#성능)
- [한계](#한계)
- [데모](#데모)

## 요구 사항

- **Node.js**: `>= 20.11`
- **Redis**: `7.4` 또는 `8.x`, `maxmemory-policy noeviction` 설정
- **ioredis**: `^5.3`
- **NestJS** (선택): `10` 또는 `11`

## 빠른 시작

```bash
npm install turnway ioredis
# 또는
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
  replicaAcks: 0, // replica가 없는 Redis
});

const pass = await turnway.service.join('ticket-sale', userId);              // 줄 서기
await turnway.service.heartbeat('ticket-sale', userId, pass.passId);         // 아직 있다고 알리기
await turnway.service.assertAdmitted('ticket-sale', userId, pass.passId);    // 입장했는지 확인
await turnway.service.leave('ticket-sale', userId, pass.passId);             // 나가기

await turnway.close();
```

NestJS라면 [`TurnwayModule`](#nestjs)을 등록해서 씁니다.

## 동작 방식

```text
줄 서기 → 대기 → 입장 → 서비스 이용 → 퇴장 또는 만료
```

1. 사용자가 줄을 서면 대기표(pass)를 받습니다.
2. 기다리는 동안 클라이언트는 순번을 조회하고 heartbeat를 보냅니다.
3. 자리가 나면 다음 사람이 입장합니다.
4. 서버는 예매나 결제를 처리하기 전에 입장했는지 확인합니다.
5. 사용자가 나가거나 만료되면 그 자리로 다음 사람이 들어옵니다.

대기 순서와 입장한 세션은 Redis sorted set에 들어 있고, 모든 상태 변경은 Lua 스크립트로
원자적으로 처리합니다.

## 방 설정

방은 YAML 파일로 정의합니다.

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

| 필드 | 기본값 | 설명 |
|---|---|---|
| `capacity` | 필수 | 동시에 입장할 수 있는 인원 |
| `waiting` | `60s` | heartbeat가 끊긴 대기표가 살아 있는 시간 |
| `session` | `60s` | heartbeat가 끊긴 입장 세션이 살아 있는 시간 |
| `maxStay` | `10m` | 입장 후 최대 이용 시간 |
| `retention` | `60s` | 끝난 대기표를 지우기 전까지 남겨 두는 시간 |

시간은 `ms`, `s`, `m`, `h` 단위로 최대 7일까지 쓸 수 있습니다. 없는 필드를 쓰면 시작할 때
에러가 나서, 오타가 기본값으로 묻히지 않습니다. 방 ID에는 영문, 숫자, `.`, `_`, `-`만 씁니다.
`spec`에 파일 경로 대신 객체를 바로 넘겨도 됩니다.

### 설정 바꾸기

서버가 뜰 때 spec을 Redis에 올리고, 이후 모든 요청은 Redis에 있는 설정을 읽습니다. 파일을
고치면 `generation`을 올려 주세요.

- generation이 더 높으면 새 설정으로 바뀝니다. 예전 파일로 떠 있는 서버도 다음 요청부터 새
  설정을 따르기 때문에, 롤링 배포 중에 기존 파드를 재시작하지 않아도 됩니다.
- generation이 더 낮으면 경고만 남기고 무시합니다. 배포 도중 예전 파드가 재시작해도 설정이
  되돌아가지 않습니다.
- generation은 같은데 내용이 다르면 `GENERATION_CONFLICT`로 시작에 실패합니다. 비교할 때
  기본값까지 채워서 보기 때문에, 기본값이 바뀌는 버전으로 올릴 때는 generation도 같이
  올려야 합니다.

Redis 데이터가 날아가도 떠 있는 서버 중 가장 높은 generation이 다음 입장 처리 때 설정을
되살립니다.

`capacity`를 줄여도 이미 들어간 사람을 내보내지는 않습니다. 인원이 새 정원 밑으로 내려갈
때까지 새 입장만 멈춥니다. 바꾼 TTL은 다음 heartbeat부터 적용됩니다.

파일에서 지운 방은 바로 사라지지 않고 정리 단계(Draining)에 들어갑니다. 새로 줄을 서면
`ROOM_DRAINING` 에러가 나고, 기다리던 사람은 다음 입장 처리 때 만료되며, 이미 들어간 사람은
나가거나 만료될 때까지 그대로 둡니다. 다 빠지면 방의 키를 지웁니다. 나중에 같은 방을 다시
추가하면 다시 열립니다.

## NestJS

```ts
import { Module } from '@nestjs/common';
import { TurnwayModule } from 'turnway';

@Module({
  imports: [
    TurnwayModule.forRoot({
      redis: { url: process.env.REDIS_URL! },
      spec: './rooms.yaml',
      replicaAcks: 0, // replica가 없는 Redis
    }),
  ],
})
export class AppModule {}
```

등록한 뒤에는 `TurnwayService`를 주입받아 씁니다. NestJS로 쓸 때는 `@nestjs/common`,
`@nestjs/core`, `reflect-metadata`도 필요합니다. 옵션을 다른 모듈에서 받아야 하면
`forRootAsync({ imports, inject, useFactory })`를 쓰면 되고, `useClass` / `useExisting`도
지원합니다.

| 옵션 | 기본값 | 설명 |
|---|---|---|
| `keyPrefix` | `wr` | Redis 키 접두사. Redis 하나를 여러 서비스가 같이 쓰면 서비스마다 다르게 |
| `logger` | NestJS `Logger` (`createTurnway()`는 stderr) | `debug`, `warn`, `error` 메서드가 있는 객체 |
| `isGlobal` | `false` | 모듈을 전역으로 등록 (`forRoot` / `forRootAsync`) |

`spec` 상대 경로는 실행 위치 기준입니다. 이미 만든 Redis 클라이언트가 있으면
`redis: { client }`로 넘기면 되고, 이 경우 Turnway는 그 연결을 닫지 않습니다.

## API

| 메서드 | 하는 일 |
|---|---|
| `join(roomId, userId)` | 줄 서기. 이미 줄 서 있으면 그 대기표를 그대로 돌려줌 |
| `check(roomId, userId, passId)` | 상태, 순번, 만료 시각 조회 |
| `heartbeat(roomId, userId, passId)` | 만료 시간 연장. 이미 만료된 대기표는 못 살림 |
| `leave(roomId, userId, passId)` | 대기 취소 또는 퇴장 |
| `assertAdmitted(roomId, userId, passId)` | 입장한 상태가 아니면 `NotAdmittedError` |
| `status(roomId)` | 방 설정, 단계, generation, 대기·입장 인원 |
| `rooms()` | 등록된 방 목록 (정리 중인 방 포함) |
| `runAdmission(roomId)` | 입장 처리를 지금 한 번 실행 |

대기표 상태(`state`)는 `WAITING`, `ADMITTED`, `LEFT`, `EXPIRED` 넷 중 하나입니다.

### 요청 흐름

1. 로그인과 참여 조건을 먼저 확인하고, 로그인한 사용자 ID로 `join()`을 부릅니다.
2. 대기표를 클라이언트에 내려줍니다. 클라이언트는 기다리는 동안 `check()`로 순번을 보고
   `heartbeat()`를 보냅니다.
3. 예매나 결제 같은 요청이 오면 서버에서 먼저 `assertAdmitted()`로 확인합니다.
4. 이용하는 동안 heartbeat를 계속 보내고, 끝나면 `leave()`를 부릅니다. 안 부르면 만료될
   때까지 자리를 차지합니다.
5. `LEFT`나 `EXPIRED`가 되면 heartbeat를 멈춥니다. 대기표가 이미 지워졌으면
   `PASS_NOT_FOUND`가 나니, 이때는 `join()`부터 다시 합니다.

### 에러

대기 중이거나 만료된 건 에러가 아니라 상태로 알려 줍니다. 에러는 모두 `WaitingRoomError`를
상속하고 `code`를 가집니다.

`INVALID_ARGUMENT`, `ROOM_NOT_REGISTERED`, `ROOM_DRAINING`, `GENERATION_CONFLICT`,
`PASS_NOT_FOUND`, `PASS_OWNER_MISMATCH`, `NOT_ADMITTED`, `STORAGE_FAILURE`

spec이 잘못되면 시작할 때 `INVALID_ARGUMENT`가 납니다. YAML 문법 오류면 몇 번째 줄인지도
알려 줍니다. HTTP 상태 코드는 정해 두지 않았으니 애플리케이션에서 알맞게 바꿔 쓰면 됩니다.

## 하트비트와 만료

heartbeat는 클라이언트가 보내고, 서버가 받아서 `heartbeat()`를 부릅니다. Turnway가 알아서
보내지는 않습니다. heartbeat는 사용자가 아직 화면 앞에 있다는 신호라서, 탭을 닫으면 끊겨야
하기 때문입니다.

마지막 heartbeat 뒤로 `waiting`(기본 60초)이 지나면 대기표가 만료되고 순서를 잃습니다. 다시
줄을 서면 맨 뒤로 갑니다. `check()`는 조회만 하고 시간을 늘리지 않습니다. 입장한 뒤에는
heartbeat마다 `session`만큼 연장되지만 `maxStay`를 넘길 수는 없습니다.

heartbeat 간격은 네트워크 지연까지 생각해서 TTL보다 넉넉히 짧게 잡아 주세요. 만료된 세션은
Redis에서 지워지기 전이라도 바로 인원에서 빠집니다.

## 입장 처리

입장 처리는 Turnway가 앱 프로세스 안에서 타이머로 돌립니다. 기본 1초마다 모든 방을 돌면서 빈
자리만큼 다음 사람을 들여보냅니다. 설정은 `admission: { enabled, intervalMs, batchSize,
expiryScanLimit, maxBackoffMs }`입니다.

특정 서버에서는 입장 처리를 돌리지 않으려면 `enabled: false`로 끄면 됩니다. 직접 원하는 때에
돌리고 싶으면 `runAdmission(roomId)`를 부르세요.

## 애플리케이션에서 할 일

Turnway는 순서, 인원, 대기표 주인, 입장 여부, 만료까지만 관리합니다. 사용자 ID 하나당 방마다
대기표는 하나지만, 다른 ID 둘이 같은 사람인지는 알 수 없습니다.

그래서 로그인, 봇 차단, 다중 계정 막기, 접근 정책은 애플리케이션에서 처리해야 합니다.
`userId`는 클라이언트가 보낸 값을 믿지 말고 항상 로그인 정보에서 꺼내 쓰세요. `passId`를 안다고
본인인 건 아니니, 중요한 작업 전에는 서버에서 `assertAdmitted()`로 꼭 확인하세요.

## 운영

- Redis 7.4 또는 8.x를 `maxmemory-policy noeviction`으로 띄웁니다. 재시작해도 대기열이
  남아야 하면 AOF를 켭니다.
- Redis에 연결이 안 되거나 쓰기가 막히면 모든 호출이 `STORAGE_FAILURE`로 실패합니다.
  `assertAdmitted()`도 마찬가지라서, 상태를 모를 때 사람을 통과시키는 일은 없습니다.

### 고가용성 구성

Sentinel에 replica를 두 대 이상 붙이고, 모든 노드에 아래 설정을 넣습니다.

```
min-replicas-to-write 1
min-replicas-max-lag 1
```

`replicaAcks`는 기본값 1 그대로 두는 걸 권합니다. 쓰기마다 replica에 복제될 때까지 기다리기
때문에 느려지긴 합니다(초당 2.5만 건 기준 p99 9.8 → 70 ms). replica가 없는 Redis라면 0으로
둡니다. 두 설정을 모두 켜고 로컬에서 장애를 넣어 봤을 때, 처리됐다고 응답한 요청이 사라진 경우는
없었습니다([결과](https://github.com/izg0820/Turnway/blob/main/chaos/README.md#results), 영어).

## 성능

로컬 Redis 한 대에 50만 명을 줄 세우고 HTTP 없이 돌렸을 때, 초당 2.5만 건의 조회·heartbeat를
p99 9.5 ms로 처리했고 초당 5만 건 근처에서 한계에 닿았습니다.
[benchmarks](https://github.com/izg0820/Turnway/blob/main/benchmarks/README.md)에 자세히  
있습니다.

## 한계

- 인원은 동시에 입장한 세션 수로 셉니다. 초당 요청 수를 제한하는 기능이 아닙니다.
- 연결이 끊긴 사용자도 만료될 때까지는 자리를 차지합니다.
- 순서는 Redis가 `join()`을 처리한 순서입니다.
- Redis primary 한 대(Sentinel 선택)만 지원합니다. Redis Cluster는 지원하지 않습니다.
- 순번(`position`)은 실제보다 클 수 있습니다. 만료됐지만 아직 안 지워진 사람이 앞에 끼어
  있을 수 있어서입니다.
- 성능과 Redis 장애 상황은 로컬에서만 측정했습니다. 기본 시간 값은 상황에 맞게 조정하세요.
- 아직 0.x 버전이라 마이너 버전에서도 API가 바뀔 수 있습니다. 버전을 고정해 두고, 올리기 전에
  [변경 내역](https://github.com/izg0820/TurnWay/blob/main/CHANGELOG.md)을 확인하세요.

## 데모

`apps/demo`는 브라우저 화면이 있는 NestJS 예제입니다. 정원은 100명이고, 가상 사용자 400명이 계속
드나들어서 방은 늘 차 있고 줄도 수백 명 서 있습니다. 가상 사용자를 끄려면 `DEMO_BOTS=0`으로
실행하세요. 브라우저마다 쿠키로 사용자를 구분하니, 여러 명을 흉내 내려면 다른 브라우저나
프로필을 쓰세요. 실서비스에서는 로그인 정보에서 `userId`를 가져와야 합니다.

```sh
pnpm install
pnpm redis:up
pnpm demo              # http://localhost:3000
```

`pnpm demo:record`는 Playwright로 위 GIF 시나리오와 Redis 장애 상황을 돌려 보고, 전부 통과하면
`assets/demo.gif`를 다시 만듭니다. 재시작해도 사용자를 유지하려면 `DEMO_COOKIE_SECRET`(32자
이상)을 지정하세요.
