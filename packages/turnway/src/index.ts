export { TurnwayModule } from './turnway.module';
export type {
  TurnwayModuleAsyncOptions,
  TurnwayOptionsFactory,
} from './turnway.module';
export { TurnwayService } from './turnway.service';

export {
  TURNWAY_LOGGER,
  TURNWAY_OPTIONS,
  TURNWAY_RESOLVED_OPTIONS,
} from './constants';

export type {
  AdmissionOptions,
  Duration,
  RedisConnectionOptions,
  ResolvedRoom,
  ResolvedSpec,
  ResolvedTurnwayOptions,
  RoomSpec,
  TurnwaySpec,
  WaitingRoomLogger,
  TurnwayModuleOptions,
} from './types/options';

export type {
  AdmissionRunResult,
  AdmittedStatus,
  ApplyResult,
  ExpiredStatus,
  LeftStatus,
  RoomPhase,
  RoomStatus,
  WaitingPassIdentity,
  WaitingRoomState,
  WaitingRoomStatus,
  WaitingStatus,
} from './types/status';
export { isTerminal } from './types/status';

export {
  GenerationConflictError,
  InvalidArgumentError,
  NotAdmittedError,
  PassNotFoundError,
  PassOwnerMismatchError,
  RoomDrainingError,
  RoomNotRegisteredError,
  StorageFailureError,
  WaitingRoomError,
  isWaitingRoomError,
} from './errors';
export type { WaitingRoomErrorCode } from './errors';
