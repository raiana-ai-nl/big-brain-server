import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import {
  DeviceList,
  DeviceParams,
  ListDevicesQuery,
  PushTokenBody,
  RegisterDeviceBody,
  UpdateDeviceBody,
} from '../schemas/devices.js';
import type { DeviceService } from '../services/devices.js';

const deviceRef = Type.Ref('Device');

export const deviceRoutes: FastifyPluginAsyncTypebox<{ devices: DeviceService }> = async (app, { devices }) => {
  app.post(
    '/devices/register',
    {
      schema: {
        tags: ['devices'],
        summary: 'Register (or re-register/reactivate) a device for the authenticated user',
        security,
        body: RegisterDeviceBody,
        response: { 200: deviceRef, 201: deviceRef, ...authErrors },
      },
    },
    async (request, reply) => {
      const { device, created } = await devices.register(identityOf(request), request.body);
      request.log.info({ deviceId: device.id }, created ? 'Device created' : 'Device re-registered');
      reply.code(created ? 201 : 200);
      return device;
    },
  );

  app.get(
    '/devices',
    {
      schema: {
        tags: ['devices'],
        summary: "List the authenticated user's devices",
        security,
        querystring: ListDevicesQuery,
        response: { 200: DeviceList, ...authErrors },
      },
    },
    async (request) => ({ devices: await devices.list(identityOf(request).uid, request.query.includeInactive ?? false) }),
  );

  app.get(
    '/devices/:id',
    {
      schema: {
        tags: ['devices'],
        summary: 'Get one of your devices',
        security,
        params: DeviceParams,
        response: { 200: deviceRef, ...authErrors },
      },
    },
    async (request) => devices.get(identityOf(request).uid, request.params.id),
  );

  app.patch(
    '/devices/:id',
    {
      schema: {
        tags: ['devices'],
        summary: 'Update device metadata',
        security,
        params: DeviceParams,
        body: UpdateDeviceBody,
        response: { 200: deviceRef, ...authErrors },
      },
    },
    async (request) => devices.update(identityOf(request).uid, request.params.id, request.body),
  );

  app.put(
    '/devices/:id/push-token',
    {
      schema: {
        tags: ['devices'],
        summary: 'Register or replace the Firebase Cloud Messaging registration token',
        security,
        params: DeviceParams,
        body: PushTokenBody,
        response: { 200: deviceRef, ...authErrors },
      },
    },
    async (request) => devices.setPushToken(identityOf(request).uid, request.params.id, request.body.pushToken),
  );

  app.delete(
    '/devices/:id',
    {
      schema: {
        tags: ['devices'],
        summary: 'Deactivate a device (stops sync and push; history is kept)',
        security,
        params: DeviceParams,
        response: { 200: deviceRef, ...authErrors },
      },
    },
    async (request) => devices.deactivate(identityOf(request).uid, request.params.id),
  );
};
