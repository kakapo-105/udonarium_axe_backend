import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import http from '../../contracts/fixtures/http.json' with { type: 'json' };
import type { BackupError, ServerBackend, ServerConfig, ServerEnv } from '../../src/core/http/backend.js';
import { roomRoutes } from '../../src/core/http/routes/rooms.js';
import { BanList } from '../../src/core/moderation/bans.js';
import { noModeration } from '../../src/core/moderation/activity.js';
import { accessTokenFor, ROOM_KEY, SESSION_SECRET } from './helpers.js';

const path = `/${ROOM_KEY}/backups`;
const entry = `${path}/${http.manualBackup.id}`;
const userId = 'user-backup-owner';

function setup() {
  const config: ServerConfig = {
    allowedOrigins: [],
    login: { discordClientId: 'id', discordClientSecret: 'secret', sessionSecret: SESSION_SECRET },
    admin: null,
    adminWebhook: null,
    storageAlertBytes: null,
    roomStorageLimitBytes: 1000,
    contactUrl: null,
    roomRetentionSeconds: 3600,
  };
  const backups = vi.fn(async (): Promise<typeof http.roomBackups | BackupError> => http.roomBackups);
  const takeBackup = vi.fn(async (): Promise<typeof http.manualBackup | BackupError> => http.manualBackup);
  const deleteBackup = vi.fn(async (): Promise<'deleted' | BackupError> => 'deleted');
  const restoreBackup = vi.fn(async (): Promise<'created' | BackupError> => 'created');
  const backend = {
    addressOf: () => '192.0.2.1',
    limit: vi.fn(async () => true),
    moderation: { ...noModeration, fresh: vi.fn(noModeration.fresh) },
    account: () => ({ account: vi.fn(async () => ({ userId })) }),
    rooms: { remove: vi.fn(async () => 'backup-in-use') },
    persistent: { backups, takeBackup, deleteBackup, restoreBackup },
  };
  const app = new Hono<ServerEnv>();
  app.use('*', async (c, next) => {
    c.set('config', config);
    c.set('backend', backend as unknown as ServerBackend);
    await next();
  });
  app.route('/', roomRoutes);
  const call = (url = path, method = 'GET', body?: unknown, token: string | null = accessTokenFor(userId)) =>
    app.request(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { config, backend, call, backups, takeBackup, deleteBackup, restoreBackup };
}

describe('backup HTTP contract', () => {
  it('checks platform support, identifiers, login and rate limits before reading backups', async () => {
    const { config, backend, call, backups } = setup();
    expect(await (await call('/wrong/backups')).json()).toEqual({ error: 'invalid-id' });
    expect(await (await call(`${path}/wrong`, 'DELETE')).json()).toEqual({ error: 'invalid-id' });
    expect((await call(path, 'GET', undefined, null)).status).toBe(401);
    backend.limit.mockResolvedValueOnce(false);
    expect((await call()).status).toBe(429);
    config.login = null;
    expect((await call()).status).toBe(503);
    Reflect.deleteProperty(backend, 'persistent');
    expect(await (await call()).json()).toEqual({ error: 'persistent-unavailable' });
    expect(backups).not.toHaveBeenCalled();
  });

  it('lists, creates and removes backups and reports the reasons for refusing them', async () => {
    const { call, backups, takeBackup, deleteBackup } = setup();
    expect(await (await call()).json()).toEqual(http.roomBackups);
    backups.mockResolvedValueOnce('forbidden');
    expect((await call()).status).toBe(403);
    const created = await call(path, 'POST');
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(http.manualBackup);
    takeBackup.mockResolvedValueOnce('backup-manual-limit');
    expect((await call(path, 'POST')).status).toBe(409);
    deleteBackup.mockResolvedValueOnce('backup-not-found');
    expect((await call(entry, 'DELETE')).status).toBe(404);
    expect((await call(entry, 'DELETE')).status).toBe(204);
    expect(await (await call(`/${ROOM_KEY}`, 'DELETE')).json()).toEqual({ error: 'backup-in-use' });
  });

  it('applies room creation policy to restoration and returns a new room', async () => {
    const { config, backend, call, restoreBackup } = setup();
    const restore = (body: unknown = http.restoreRoomRequest, token?: string) =>
      call(`${entry}/restore`, 'POST', body, token);
    config.roomStorageLimitBytes = null;
    expect((await restore()).status).toBe(409);
    config.roomStorageLimitBytes = 1000;
    const normal = await noModeration.fresh();
    backend.moderation.fresh.mockResolvedValueOnce(
      new BanList([{ kind: 'ip', value: '192.0.2.1', reason: 'test', createdAt: 0, expiresAt: null }])
    );
    expect((await restore()).status).toBe(403);
    backend.moderation.fresh.mockResolvedValueOnce(new BanList([], { ...normal.pause, rooms: true }));
    expect((await restore()).status).toBe(503);
    expect((await restore({ name: '' })).status).toBe(400);
    expect((await call(`${entry}/restore`, 'POST')).status).toBe(400);
    expect((await restore(undefined, accessTokenFor('other-account'))).status).toBe(401);
    restoreBackup.mockResolvedValueOnce('owned-room-limit');
    expect((await restore()).status).toBe(409);
    const created = await restore();
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({
      roomKey: expect.stringMatching(/^[0-9a-f]{32}$/),
      roomId: expect.stringMatching(/^[0-9a-zA-Z]{3}$/),
    });
    expect(restoreBackup).toHaveBeenLastCalledWith(
      ROOM_KEY,
      http.manualBackup.id,
      expect.objectContaining({
        name: http.restoreRoomRequest.name,
        persistent: true,
        creatorUserId: userId,
      })
    );
  });
});
