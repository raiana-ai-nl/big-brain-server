import { Type, type Static } from 'typebox';
import { Identifier } from './common.js';
import { NodeId } from './sync.js';

export const Platform = Type.Union([
  Type.Literal('ios'),
  Type.Literal('android'),
  Type.Literal('web'),
  Type.Literal('other'),
]);
export type Platform = Static<typeof Platform>;

const DeviceName = Type.String({ minLength: 1, maxLength: 100 });
const AppVersion = Type.String({ minLength: 1, maxLength: 50 });
/** FCM registration tokens are ~150-200 chars today; allow headroom. */
const PushToken = Type.String({ minLength: 20, maxLength: 4096, pattern: '^[A-Za-z0-9_:\\-.]+$' });

export const RegisterDeviceBody = Type.Object(
  {
    deviceId: Identifier,
    name: DeviceName,
    platform: Platform,
    appVersion: Type.Optional(AppVersion),
    pushToken: Type.Optional(PushToken),
    /** Id of this user's Person node in their graph; their devices hang off it with REGISTERED. */
    personId: Type.Optional(NodeId),
  },
  { additionalProperties: false },
);
export type RegisterDeviceBody = Static<typeof RegisterDeviceBody>;

export const UpdateDeviceBody = Type.Object(
  {
    name: Type.Optional(DeviceName),
    appVersion: Type.Optional(AppVersion),
  },
  { additionalProperties: false, minProperties: 1 },
);
export type UpdateDeviceBody = Static<typeof UpdateDeviceBody>;

export const PushTokenBody = Type.Object({ pushToken: PushToken }, { additionalProperties: false });
export type PushTokenBody = Static<typeof PushTokenBody>;

export const DeviceParams = Type.Object({ id: Identifier });
export type DeviceParams = Static<typeof DeviceParams>;

const NullableString = Type.Union([Type.String(), Type.Null()]);
const NullableInt = Type.Union([Type.Integer(), Type.Null()]);

/** A device as returned to its owner. The push token itself is never returned. */
export const Device = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    platform: Platform,
    appVersion: NullableString,
    active: Type.Boolean(),
    registeredAt: Type.String({ format: 'date-time' }),
    lastSeenAt: Type.String({ format: 'date-time' }),
    deactivatedAt: NullableString,
    hasPushToken: Type.Boolean(),
    pushTokenUpdatedAt: NullableString,
    lastSequence: NullableInt,
    lastPushedVersion: NullableInt,
    lastPulledVersion: NullableInt,
  },
  { $id: 'Device' },
);
export type Device = Static<typeof Device>;

export const DeviceList = Type.Object({ devices: Type.Array(Type.Ref('Device')) });
export const ListDevicesQuery = Type.Object({ includeInactive: Type.Optional(Type.Boolean({ default: false })) });
export type ListDevicesQuery = Static<typeof ListDevicesQuery>;
