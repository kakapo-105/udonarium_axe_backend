import { encode } from '@msgpack/msgpack';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

import type { Account, CreateRoomResponse, RoomBackup, RoomBackupsResponse, RoomResponse } from '../contracts/protocol';
import { roomAssetKey } from '../src/core/assets/keys';
import { LOBBY_NAME } from '../src/rooms/lobby';
import { backupKey } from '../src/rooms/backups';
import { harness } from './harness';
import { writeLegacyRoom } from './rows/legacy';
import { callApi, logIn } from './shared/auth-helpers';
import { accessTokenFor, assetTokenFor, freshFile, freshIp, jsonOf, ORIGIN, shapeOf } from './shared/helpers';
import { contextOf, join } from './shared/room-helpers';
import http from '../contracts/fixtures/http.json' with { type: 'json' };

let discordId = 12000;

async function setup(password = 'snapshot-password') {
  const { accessToken: token } = await logIn({ id: String(++discordId), username: 'backup-owner' });
  const { userId } = await jsonOf<Account>(await callApi('/v1/account', { token }));
  const call = (path: string, method = 'GET', body?: unknown, accessToken = token) =>
    harness.fetchWith(
      new Request(`https://backend.example/v1/rooms${path}`, {
        method,
        headers: {
          Origin: ORIGIN,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'CF-Connecting-IP': freshIp(),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { ROOM_STORAGE_LIMIT_MB: '100' }
    );
  const made = await call('', 'POST', { name: 'source', password, persistent: true });
  expect(made.status).toBe(201);
  const { roomKey } = await jsonOf<CreateRoomResponse>(made);
  const room = env.ROOMS.getByName(roomKey);
  const list = () => room.listBackups(userId) as Promise<RoomBackupsResponse>;
  const take = async () => {
    const res = await call(`/${roomKey}/backups`, 'POST');
    expect(res.status).toBe(201);
    return jsonOf<RoomBackup>(res);
  };
  const restore = async (backup: RoomBackup) =>
    call(`/${roomKey}/backups/${backup.id}/restore`, 'POST', { name: 'restored' });
  const readAsset = (id: string, method = 'GET') =>
    callApi(`/v1/rooms/${roomKey}/assets/${id}`, {
      method,
      token: assetTokenFor('gm', roomKey, undefined, userId),
    });
  return { token, userId, roomKey, room, call, take, list, restore, readAsset };
}

describe('persistent room backups', () => {
  it('backs up the flushed table, password and seats, retains discarded assets, and restores in batches', async () => {
    const s = await setup();
    await runInDurableObject(s.room, (instance) => {
      instance.store().put(contextOf('from-snapshot', 1, 0.5), null);
      instance.roles.add('second-gm', 'gm');
    });
    const player = await join(s.roomKey, 'owner-peer', {
      accessToken: s.token,
      userId: s.userId,
      password: 'snapshot-password',
    });
    const { file, id } = await freshFile();
    const uploaded = await harness.fetchWith(
      new Request(`https://backend.example/v1/rooms/${s.roomKey}/assets/${id}`, {
        method: 'PUT',
        headers: {
          Origin: ORIGIN,
          Authorization: `Bearer ${assetTokenFor('gm', s.roomKey, undefined, s.userId)}`,
          'CF-Connecting-IP': freshIp(),
          'Content-Length': String(file.byteLength),
          'X-Asset-Name': 'picture.png',
        },
        body: file,
      }),
      { ROOM_STORAGE_LIMIT_MB: '100' }
    );
    expect(uploaded.status).toBe(201);
    const assets = [{ id, size: file.byteLength }];
    for (let i = 0; i < 16; i++) {
      const next = await freshFile();
      assets.push({ id: next.id, size: next.file.byteLength });
      await env.ASSETS.put(roomAssetKey(s.roomKey, next.id), next.file);
      await s.room.keepAsset(next.id, next.file.byteLength);
    }

    const backup = await s.take();
    expect(shapeOf(backup)).toEqual(shapeOf(http.manualBackup));
    expect(await env.ASSETS.head(backupKey({ roomKey: s.roomKey, id: backup.id }))).toMatchObject({
      size: backup.bytes,
    });
    expect((await s.readAsset(id, 'DELETE')).status).toBe(204);
    expect(await s.room.assetBytes()).toBe(file.byteLength * 16);
    expect(await env.ASSETS.head(roomAssetKey(s.roomKey, id))).not.toBeNull();
    expect(await s.list()).toEqual({
      backups: [backup],
      bytes: backup.bytes + file.byteLength,
      retiredBytes: file.byteLength,
    });
    expect((await s.readAsset(id, 'GET')).status).toBe(404);
    expect((await s.readAsset(id, 'HEAD')).status).toBe(404);

    await runInDurableObject(s.room, (instance) => {
      instance.store().delete('from-snapshot', false);
      instance.roles.set('second-gm', 'pl');
    });
    const response = await s.restore(backup);
    expect(response.status).toBe(201);
    const created = await jsonOf<CreateRoomResponse>(response);
    expect(created.roomKey).not.toBe(s.roomKey);
    const target = env.ROOMS.getByName(created.roomKey);
    const summary = async () => (await jsonOf<RoomResponse>(await s.call(`/${created.roomKey}`))).room;
    expect(await summary()).toMatchObject({ name: 'restored', owned: true, restoreStatus: 'restoring' });
    expect(await target.listBackups(s.userId)).toBe('room-restoring');
    const socket = await target.fetch(new Request('https://backend.example/ws', { headers: { Upgrade: 'websocket' } }));
    expect(socket.status).toBe(409);
    expect((await s.call(`/${s.roomKey}/backups/${backup.id}`, 'DELETE')).status).toBe(409);
    expect((await s.call(`/${s.roomKey}`, 'DELETE')).status).toBe(409);
    await runDurableObjectAlarm(target);
    expect(await summary()).toHaveProperty('restoreStatus', 'restoring');
    await runInDurableObject(target, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM restore_assets').one().count).toBe(1);
    });
    await runDurableObjectAlarm(target);
    expect(await summary()).toMatchObject({ hasPassword: true, owned: true });
    expect(await summary()).not.toHaveProperty('restoreStatus');
    expect(await target.assetBytes()).toBe(file.byteLength * assets.length);
    expect(await env.ASSETS.head(roomAssetKey(created.roomKey, id))).toMatchObject({
      size: file.byteLength,
      customMetadata: { name: 'picture.png' },
    });
    await runInDurableObject(target, (instance) => {
      expect(instance.store().lookup('from-snapshot')).not.toBeNull();
      expect(instance.roles.roleOf('second-gm')).toBe('gm');
    });
    expect(await s.room.assetBytes()).toBe(file.byteLength * 16);
    expect((await s.call(`/${s.roomKey}/backups/${backup.id}`, 'DELETE')).status).toBe(204);
    expect(await env.ASSETS.head(roomAssetKey(s.roomKey, id))).toBeNull();
    expect(await env.ASSETS.head(roomAssetKey(created.roomKey, id))).not.toBeNull();
    player.client.close();
  });

  it('allows only the owner, enforces manual retention, and wipes snapshots with the room', async () => {
    const s = await setup();
    const outsider = accessTokenFor('outsider');
    const path = `/${s.roomKey}/backups`;
    expect((await s.call(path, 'GET', undefined, outsider)).status).toBe(403);
    expect((await s.call(path, 'POST', undefined, outsider)).status).toBe(403);
    expect(await s.room.deleteBackup(s.userId, '0'.repeat(32))).toBe('backup-not-found');
    const snapshots = [];
    for (let i = 0; i < 5; i++) snapshots.push(await s.take());
    expect(await (await s.call(path, 'POST')).json()).toEqual({ error: 'backup-manual-limit' });
    expect(await s.room.deleteBackup('outsider', snapshots[0].id)).toBe('forbidden');
    expect((await s.call(`/${s.roomKey}`, 'DELETE')).status).toBe(204);
    for (const { id } of snapshots) expect(await env.ASSETS.head(backupKey({ roomKey: s.roomKey, id }))).toBeNull();
    expect((await s.call(path)).status).toBe(404);
  });

  it('backs up only changed state on emptying, and prunes old automatic backups', async () => {
    const s = await setup();
    async function empty(update?: number) {
      await runInDurableObject(s.room, (instance, state) => {
        Object.assign((instance as unknown as { env: Env }).env, { BACKUP_AUTO_KEEP: '1' });
        if (update !== undefined) instance.store().put(contextOf('version', update, 0.5), null);
        instance.occupied(Date.now() + 60_000);
        instance.emptied();
        return state.storage.getAlarm();
      });
      await runDurableObjectAlarm(s.room);
      return (await s.list()).backups;
    }

    const first = await empty(1);
    expect(first).toHaveLength(1);
    expect(first[0].kind).toBe('auto');
    expect(await empty()).toEqual(first);
    const [second] = await empty(2);
    expect(second.id).not.toBe(first[0].id);
    expect(await env.ASSETS.head(backupKey({ roomKey: s.roomKey, id: first[0].id }))).toBeNull();
  });

  it('copies legacy rows including tombstones', async () => {
    const s = await setup();
    await runInDurableObject(s.room, (_instance, state) => {
      writeLegacyRoom(state.storage.sql, [{ context: contextOf('legacy-piece', 1, 0.5) }], ['obsolete']);
    });
    const res = await s.restore(await s.take());
    const { roomKey } = await jsonOf<CreateRoomResponse>(res);
    const target = env.ROOMS.getByName(roomKey);
    await runDurableObjectAlarm(target);
    await runInDurableObject(target, (instance, state) => {
      expect(instance.store().lookup('legacy-piece')).not.toBeNull();
      expect(state.storage.sql.exec('SELECT identifier FROM tombstones').one().identifier).toBe('obsolete');
    });
  });

  it('reactivates a retired upload and physically deletes an asset that has no snapshot reference', async () => {
    const s = await setup('');
    const { file, id } = await freshFile();
    const store = (key: string) =>
      s.room.storeOwnedAsset(s.roomKey, key, new Blob([file]).stream(), file.byteLength, 'image/png', '');
    expect(await store('0'.repeat(64))).toBe('hash-mismatch');
    expect(await store(id)).toBe('stored');
    await s.take();
    await s.room.discardOwnedAsset(s.roomKey, id);
    expect(await s.room.retiredAssets()).toEqual([id]);
    expect(await store(id)).toBe('stored');
    expect(await s.room.retiredAssets()).toEqual([]);
    expect(await s.room.assetBytes()).toBe(file.byteLength);
    const other = await freshFile();
    await env.ASSETS.put(roomAssetKey(s.roomKey, other.id), other.file);
    await s.room.keepAsset(other.id, other.file.byteLength);
    await s.room.discardOwnedAsset(s.roomKey, other.id);
    expect(await env.ASSETS.head(roomAssetKey(s.roomKey, other.id))).toBeNull();
    await s.room.deleteRoom(s.userId);
    await s.room.discardOwnedAsset(s.roomKey, id);
    expect(await env.ASSETS.head(roomAssetKey(s.roomKey, id))).toBeNull();
  });

  it('checks quota and backup existence before starting a restore', async () => {
    const s = await setup();
    const backup = await s.take();
    const source = { roomKey: s.roomKey, id: backup.id };
    const owner = { accountKey: `discord:${discordId}`, address: '192.0.2.1' };
    const init = {
      roomKey: crypto.randomUUID().replaceAll('-', ''),
      roomId: 'new',
      name: 'restore',
      password: '',
      persistent: true,
      creatorUserId: s.userId,
      host: 'backend.example',
      creator: owner,
    };
    expect(await s.room.restoreBackup(backup.id, { ...init, creatorUserId: 'outsider' })).toBe('forbidden');
    expect(await s.room.restoreBackup('0'.repeat(32), init)).toBe('backup-not-found');
    const lobby = env.LOBBY.getByName(LOBBY_NAME);
    for (let index = 0; index < 9; index++) {
      await lobby.reserve({ ...init, roomKey: crypto.randomUUID().replaceAll('-', '') });
    }
    expect(await s.room.restoreBackup(backup.id, init)).toBe('owned-room-limit');
    await env.ASSETS.delete(backupKey(source));
    expect(await s.room.restoreBackup(backup.id, init)).toBe('backup-not-found');
  });

  it('starts backups for an already occupied room and backs up when its deadline comes', async () => {
    const s = await setup('');
    const { client } = await join(s.roomKey, 'keeper', { accessToken: s.token, userId: s.userId });
    await runInDurableObject(s.room, (_instance, state) => state.storage.sql.exec('DROP TABLE backup_schedule'));
    await runDurableObjectAlarm(s.room);
    expect((await s.list()).backups).toHaveLength(0);
    await runInDurableObject(s.room, (instance, state) => {
      instance.store().put(contextOf('during-session', 1, 0.5), null);
      state.storage.sql.exec("UPDATE backup_schedule SET due = 0 WHERE task = 'auto'");
    });
    await runDurableObjectAlarm(s.room);
    expect((await s.list()).backups).toHaveLength(1);
    await runInDurableObject(s.room, (_instance, state) => {
      const { due } = state.storage.sql
        .exec<{ due: number }>("SELECT due FROM backup_schedule WHERE task = 'auto'")
        .one();
      expect(due).toBeGreaterThan(Date.now());
    });
    client.close();
  });

  it('refuses overlarge state and retries ordinary backup failures on an alarm', async () => {
    const s = await setup();
    await runInDurableObject(s.room, (_instance, state) => {
      for (let index = 0; index < 13; index++) {
        state.storage.sql.exec('INSERT INTO blobs VALUES (?, zeroblob(1048576))', index);
      }
    });
    expect(await s.room.takeBackup(s.userId)).toBe('backup-too-large');
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    async function requestAutomatic() {
      await runInDurableObject(s.room, (instance) => {
        instance.occupied(Date.now() + 30_000);
        instance.emptied();
      });
      await runDurableObjectAlarm(s.room);
    }
    await requestAutomatic();
    expect(report).toHaveBeenCalledWith('Automatic room backup failed:', expect.any(Error));
    expect((await s.list()).autoFailure).toEqual({ at: expect.any(Number), reason: 'too-large' });
    await runInDurableObject(s.room, (_instance, state) => state.storage.sql.exec('DELETE FROM blobs'));
    const put = vi.spyOn(env.ASSETS, 'put').mockRejectedValueOnce(new Error('R2 temporarily unavailable'));
    await requestAutomatic();
    expect(report).toHaveBeenCalledWith(
      'Automatic room backup failed:',
      expect.objectContaining({
        message: 'R2 temporarily unavailable',
      })
    );
    expect((await s.list()).autoFailure).toMatchObject({ reason: 'error' });
    put.mockRejectedValueOnce(new Error('manual failure'));
    await runInDurableObject(s.room, async (instance) => {
      await expect(instance.takeBackup(s.userId)).rejects.toThrow('manual failure');
    });
    expect(await s.room.takeBackup(s.userId)).toMatchObject({ kind: 'manual' });
    await requestAutomatic();
    expect(await s.list()).not.toHaveProperty('autoFailure');
  });

  it('retains pinned automatic snapshots past the cap, then collects skipped snapshots and batched retired assets', async () => {
    const s = await setup();
    const { file, id } = await freshFile();
    await env.ASSETS.put(roomAssetKey(s.roomKey, id), file);
    async function automatic(version: number) {
      await runInDurableObject(s.room, (instance) => {
        Object.assign((instance as unknown as { env: Env }).env, { BACKUP_AUTO_KEEP: '1' });
        instance.store().put(contextOf('version', version, 0.5), null);
        instance.occupied(Date.now() + 60_000);
        instance.emptied();
      });
      await runDurableObjectAlarm(s.room);
      return (await s.list()).backups;
    }
    const [old] = await automatic(1);
    const { roomKey } = await jsonOf<CreateRoomResponse>(await s.restore(old));
    expect(await automatic(2)).toHaveLength(2);
    await s.call(`/${roomKey}`, 'DELETE');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runInDurableObject(s.room, (_instance, state) => {
      state.storage.sql.exec("UPDATE backup_schedule SET due = 0 WHERE task = 'cleanup'");
      state.storage.sql.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 1001)
        INSERT INTO retired_assets SELECT printf('%064x', n), 1 FROM ids`);
    });
    vi.spyOn(env.ASSETS, 'delete').mockRejectedValueOnce(new Error('cleanup interrupted'));
    await runDurableObjectAlarm(s.room);
    expect(log).toHaveBeenCalledWith('Room backup cleanup failed:', expect.any(Error));
    for (let index = 0; index < 2; index++) {
      await runInDurableObject(s.room, (_instance, state) =>
        state.storage.sql.exec("UPDATE backup_schedule SET due = 0 WHERE task = 'cleanup'")
      );
      await runDurableObjectAlarm(s.room);
    }
    expect((await s.list()).retiredBytes).toBe(0);
    expect((await s.list()).backups).toHaveLength(1);
  });

  it('preserves an off-site source even after the original room was lost, and retries if a snapshot or asset is unusable', async () => {
    const s = await setup();
    const { id, file } = await freshFile();
    await env.ASSETS.put(roomAssetKey(s.roomKey, id), file);
    const backup = await s.take();
    const source = { roomKey: s.roomKey, id: backup.id };
    const key = backupKey(source);
    const original = await env.ASSETS.get(key);
    const bytes = await original?.arrayBuffer();
    if (!bytes) throw new Error('Expected archive');
    const restored = await s.restore(backup);
    const { roomKey } = await jsonOf<CreateRoomResponse>(restored);
    const target = env.ROOMS.getByName(roomKey);
    const lobby = env.LOBBY.getByName(LOBBY_NAME);
    // Simulates a restored bucket whose original room is no longer listed.
    await lobby.remove(s.roomKey);
    expect(await lobby.known([s.roomKey])).toEqual([s.roomKey]);
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await env.ASSETS.put(key, encode({ format: 2 }));
    await runDurableObjectAlarm(target);
    expect(report).toHaveBeenCalledWith(
      'Room restore failed:',
      expect.objectContaining({ message: 'Unsupported room snapshot format' })
    );
    await env.ASSETS.put(key, bytes);
    await env.ASSETS.delete(roomAssetKey(s.roomKey, id));
    await runDurableObjectAlarm(target);
    expect(report).toHaveBeenCalledWith(
      'Room restore failed:',
      expect.objectContaining({ message: expect.stringContaining(id) })
    );
    await env.ASSETS.put(roomAssetKey(s.roomKey, id), file);
    await runDurableObjectAlarm(target);
    expect(await lobby.known([s.roomKey])).toEqual([]);
  });

  it('handles an alarm queued just as its room disappeared, and catches a missed departure', async () => {
    const s = await setup();
    await runInDurableObject(s.room, (_instance, state) => {
      state.storage.sql.exec('UPDATE room SET emptied_at = NULL');
      return state.storage.setAlarm(Date.now() + 30_000);
    });
    await runDurableObjectAlarm(s.room);
    expect((await s.list()).backups).toHaveLength(1);
    await s.room.deleteRoom(s.userId);
    await runInDurableObject(s.room, async (instance) => {
      const queued = instance as unknown as { resumeRestore(): Promise<void>; backupAlarm(): Promise<void> };
      await queued.resumeRestore();
      await queued.backupAlarm();
    });
  });

  it('reports a failed restore after retrying and unpins it when the destination is deleted', async () => {
    const s = await setup();
    const backup = await s.take();
    const response = await s.restore(backup);
    const { roomKey } = await jsonOf<CreateRoomResponse>(response);
    const target = env.ROOMS.getByName(roomKey);
    await env.ASSETS.delete(backupKey({ roomKey: s.roomKey, id: backup.id }));
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (let i = 0; i < 6; i++) await runDurableObjectAlarm(target);
    expect(report).toHaveBeenCalled();
    expect((await jsonOf<RoomResponse>(await s.call(`/${roomKey}`))).room.restoreStatus).toBe('failed');
    expect((await s.call(`/${roomKey}`, 'DELETE')).status).toBe(204);
    expect(await s.room.deleteBackup(s.userId, backup.id)).toBe('deleted');
  });
});
