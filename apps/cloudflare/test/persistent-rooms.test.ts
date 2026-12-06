import type { AccountDurableObject } from '../src/auth/account';
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { harness } from './harness';
import { callApi, logIn } from './shared/auth-helpers';
import { accessTokenFor, freshIp, ORIGIN } from './shared/helpers';
import { LOBBY_NAME } from '../src/rooms/lobby';
import type { RoomDurableObject } from '../src/rooms/room';
import type { CreateRoomResponse, RoomListResponse } from '../contracts/protocol';

const make = (token: string, body: unknown = { name: 'saved', persistent: true }, limit: string | undefined = '100') =>
  harness.fetchWith(
    new Request('https://backend.example/v1/rooms', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': freshIp(),
      },
      body: JSON.stringify(body),
    }),
    { ROOM_STORAGE_LIMIT_MB: limit }
  );

let id = 9000;
const login = () => logIn({ id: String(++id), username: 'owner' });

describe('persistent owned rooms', () => {
  it('cleans up failed creation and lets an owner remove a reservation left by an interrupted request', async () => {
    const session = await login();
    const account = (await (await callApi('/v1/account', { token: session.accessToken })).json()) as { userId: string };
    const init = {
      roomKey: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa01',
      roomId: 'abc',
      name: 'interrupted',
      password: '',
      creatorUserId: account.userId,
      host: 'backend.example',
      persistent: true,
    };
    const lobby = env.LOBBY.getByName(LOBBY_NAME);
    await lobby.reserve(init);
    expect(
      (await callApi(`/v1/rooms/${init.roomKey}`, { method: 'DELETE', token: accessTokenFor('outsider') })).status
    ).toBe(404);
    expect((await callApi(`/v1/rooms/${init.roomKey}`, { method: 'DELETE', token: session.accessToken })).status).toBe(
      204
    );
    expect(await lobby.hasRooms(account.userId)).toBe(false);
    const stub = env.ACCOUNTS.getByName(`discord:${id}`);
    expect(await stub.createOwnedRoom({ ...init, creatorUserId: 'old-account' })).toBe(false);
    await runInDurableObject(env.ROOMS.getByName(init.roomKey), (_instance, state) => {
      state.storage.sql.exec('CREATE TABLE ownership (user_id TEXT NOT NULL)');
    });
    await runInDurableObject(stub, async (instance: AccountDurableObject) => {
      await expect(instance.createOwnedRoom(init)).rejects.toThrow();
    });
    expect(await lobby.hasRooms(account.userId)).toBe(false);
  });

  it('guards account erasure inside the account object too', async () => {
    const session = await login();
    await make(session.accessToken);
    const stub = env.ACCOUNTS.getByName(`discord:${id}`);
    const account = await stub.account();
    expect(await stub.erase(account?.userId as string)).toBe(false);
  });

  it('lists a saved room only for its owner, retains it after an old alarm and hibernation, and allows invite lookup', async () => {
    const session = await login();
    const response = await make(session.accessToken);
    expect(response.status).toBe(201);
    const { roomKey } = (await response.json()) as CreateRoomResponse;
    const stub = env.ROOMS.getByName(roomKey);
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(Date.now() + 1));
    await runDurableObjectAlarm(stub);
    await evictDurableObject(stub);
    const publicRooms = (await (await callApi('/v1/rooms')).json()) as RoomListResponse;
    expect(publicRooms.rooms.some((room) => room.roomKey === roomKey)).toBe(false);
    const ownRooms = (await (await callApi('/v1/rooms', { token: session.accessToken })).json()) as RoomListResponse;
    expect(ownRooms.rooms.find((room) => room.roomKey === roomKey)).toMatchObject({
      persistent: true,
      owned: true,
      deletable: true,
    });
    const found = (await (await callApi(`/v1/rooms/${roomKey}`)).json()) as { room: object };
    expect(found.room).toMatchObject({ persistent: true });
    expect(found.room).not.toHaveProperty('owned');
    expect(found.room).not.toHaveProperty('deletable');
    await runInDurableObject(stub, (instance: RoomDurableObject) => instance.emptied());
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
  });

  it('keeps deletion with the owner even when another participant is a GM', async () => {
    const session = await login();
    const { roomKey } = (await (await make(session.accessToken)).json()) as CreateRoomResponse;
    await runInDurableObject(env.ROOMS.getByName(roomKey), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO seats (user_id, role) VALUES ('other-gm', 'gm')");
    });
    const denied = await callApi(`/v1/rooms/${roomKey}`, { method: 'DELETE', token: accessTokenFor('other-gm') });
    expect(denied.status).toBe(403);
    expect((await callApi('/v1/account', { method: 'DELETE', token: session.accessToken })).status).toBe(409);
    expect((await callApi(`/v1/rooms/${roomKey}`, { method: 'DELETE', token: session.accessToken })).status).toBe(204);
    expect((await callApi('/v1/account', { method: 'DELETE', token: session.accessToken })).status).toBe(204);
  });

  it('enforces the quota under concurrent creation and releases a deleted slot', async () => {
    const session = await login();
    const responses = await Promise.all(Array.from({ length: 11 }, () => make(session.accessToken)));
    expect(responses.filter((res) => res.status === 201)).toHaveLength(10);
    const refusal = responses.find((res) => res.status === 409) as Response;
    expect(await refusal.json()).toEqual({ error: 'owned-room-limit' });
    const { roomKey } = (await (responses.find((res) => res.status === 201) as Response).json()) as CreateRoomResponse;
    await callApi(`/v1/rooms/${roomKey}`, { method: 'DELETE', token: session.accessToken });
    expect((await make(session.accessToken)).status).toBe(201);
  });

  it('requires a current account and a finite storage limit', async () => {
    expect((await make(accessTokenFor('missing-account'))).status).toBe(401);
    const session = await login();
    expect((await make(session.accessToken, { name: 'saved', persistent: true }, undefined)).status).toBe(201);
    const disabled = await harness.fetchWith(
      new Request('https://backend.example/v1/rooms', {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          Authorization: `Bearer ${session.accessToken}`,
          'Content-Type': 'application/json',
          'CF-Connecting-IP': freshIp(),
        },
        body: JSON.stringify({ name: 'saved', persistent: true }),
      }),
      { ROOM_STORAGE_LIMIT_MB: '' }
    );
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toEqual({ error: 'persistent-unavailable' });
    expect(await env.LOBBY.getByName(LOBBY_NAME).hasRooms('unknown')).toBe(false);
  });
});
