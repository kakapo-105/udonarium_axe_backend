import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import messages from '../../contracts/fixtures/messages.json' with { type: 'json' };
import {
  AUTHORITY_PEER_ID,
  AuthorityEvent,
  CATALOG_BATCH,
  CLOSE_CODE,
  MAX_MEMBERS,
  PROTOCOL_VERSION,
  SyncEvent,
} from '../../contracts/protocol.js';
import { HELLO_TIMEOUT_MS, MAX_FRAMES_PER_WINDOW, MAX_SOCKETS, RATE_WINDOW_MS } from '../../src/core/rooms/limits.js';
import { harness } from '../harness.js';
import { ORIGIN, jsonOf, withinOneWindow } from './helpers.js';
import {
  ROOMS,
  connect,
  contextOf,
  createRoom,
  eventually,
  join,
  listRooms,
  postRoom,
  upgrade,
  refusalOf,
} from './room-helpers.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const keysOf = (value: object) => Object.keys(value).sort();

/** How many objects the room holds. */
const heldIn = (roomKey: string) => harness.inside(roomKey, ({ host }) => host.store().size);

it('reports the room’s storage status without interrupting the version 7 welcome and catalog', async () => {
  const roomKey = await createRoom();
  const { client, welcome } = await join(roomKey, 'writer');
  expect(welcome.storage).toEqual({ state: 'saved', savedAt: null });
  client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('piece', 1, 0.5) }]);
  expect(await client.next('storage')).toEqual(messages.server.storagePending);
  expect(await client.next('storage')).toEqual({ type: 'storage', state: 'saved', savedAt: expect.any(Number) });
  client.close();
});

describe('POST /v1/rooms', () => {
  it('opens a room and lists it in the lobby', async () => {
    const res = await postRoom({ name: 'ロビー' });

    expect(res.status).toBe(201);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    const body = await jsonOf<{ roomKey: string; roomId: string }>(res);
    expect(body.roomKey).toMatch(/^[0-9a-f]{32}$/);
    expect(body.roomId).toMatch(/^[0-9a-zA-Z]{3}$/);
    expect((await listRooms()).find((room) => room.roomKey === body.roomKey)).toEqual({
      roomKey: body.roomKey,
      roomId: body.roomId,
      name: 'ロビー',
      hasPassword: false,
      members: 0,
    });
  });

  it('keeps a password only as a hash, and says the room has one', async () => {
    const roomKey = await createRoom({ password: 'secret' });

    const listed = (await listRooms()).find((room) => room.roomKey === roomKey);
    expect(listed?.hasPassword).toBe(true);
    const password = await harness.inside(roomKey, ({ host }) => host.room()?.password);
    expect(password).toBeTruthy();
    expect(new TextDecoder().decode(password?.hash)).not.toContain('secret');
  });

  it.each([
    ['no name', {}],
    ['an empty name', { name: '' }],
    ['a name that is too long', { name: 'x'.repeat(256) }],
    ['a password that is too long', { name: 'room', password: 'x'.repeat(65) }],
    ['a body that is not JSON', 'name=room'],
  ])('turns away %s', async (_name, body) => {
    const res = await postRoom(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid-request' });
  });

  it('turns away a page that is not listed, preflight included', async () => {
    const elsewhere = { Origin: 'https://elsewhere.example' };
    const post = await postRoom({ name: 'room' }, elsewhere);
    const list = await harness.fetch(new Request(ROOMS, { headers: elsewhere }));
    const preflight = await harness.fetch(
      new Request(ROOMS, {
        method: 'OPTIONS',
        headers: { ...elsewhere, 'Access-Control-Request-Method': 'POST' },
      })
    );

    for (const res of [post, list, preflight]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'origin-not-allowed' });
    }
  });

  it('lets a listed page send JSON', async () => {
    const res = await harness.fetch(
      new Request(ROOMS, {
        method: 'OPTIONS',
        headers: {
          Origin: ORIGIN,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      })
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET,HEAD,POST,PUT,DELETE');
    expect(res.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type,Authorization,X-Asset-Name');
  });

  it('stops one address once it has opened its share of rooms', async () => {
    const statuses = await withinOneWindow(async (ip) => {
      const seen: number[] = [];
      for (let i = 0; i < 6; i++) seen.push((await postRoom({ name: 'room' }, { 'CF-Connecting-IP': ip })).status);
      return seen;
    });
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });
});

describe('GET /v1/rooms/:roomKey/ws', () => {
  it.each([
    ['a key in the wrong form', 'abc', {}, 400, 'invalid-id'],
    ['a request that is not a WebSocket', '0'.repeat(32), { Upgrade: '' }, 426, 'upgrade-required'],
    ['a page that is not listed', '0'.repeat(32), { Origin: 'https://x.example' }, 403, 'origin-not-allowed'],
  ])('turns away %s', async (_name, roomKey, headers, status, error) => {
    const res = await upgrade(roomKey, headers);
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
  });

  it('tells a socket to a room that was never opened that there is no such room', async () => {
    expect(await refusalOf('0'.repeat(32))).toBe('room-not-found');
  });

  it('stops one address once it has connected its share of times', async () => {
    const roomKey = await createRoom();
    const statuses = await withinOneWindow(async (ip) => {
      const seen: number[] = [];
      for (let i = 0; i < 6; i++) seen.push((await upgrade(roomKey, { 'CF-Connecting-IP': ip })).status);
      return seen;
    });
    expect(statuses).toEqual([101, 101, 101, 101, 101, 429]);
  });

  it('turns away a socket past the limit, counting ones that have not said hello', async () => {
    const filled = async () => {
      const roomKey = await createRoom();
      const started = Date.now();
      await Promise.all(Array.from({ length: MAX_SOCKETS }, () => connect(roomKey)));
      return { roomKey, inTime: Date.now() - started < HELLO_TIMEOUT_MS / 2 };
    };
    const first = await filled();
    const { roomKey } = first.inTime ? first : await filled();

    expect(await refusalOf(roomKey)).toBe('room-full');
  });
});

describe('joining a room', () => {
  it('welcomes the first one in with the server as a peer and its catalog', async () => {
    const roomKey = await createRoom();

    const { welcome, catalog } = await join(roomKey, 'alice-room-1');

    expect(welcome).toEqual({
      type: 'welcome',
      protocolVersion: PROTOCOL_VERSION,
      peerId: 'alice-room-1',
      authorityPeerId: AUTHORITY_PEER_ID,
      role: 'pl',
      keptRole: 'pl',
      members: [],
      serverTime: expect.any(Number),
      assetToken: expect.any(String),
      assetTokenExpiresAt: expect.any(Number),
      ...(harness.assetUpload ? { assetUpload: harness.assetUpload } : {}),
      storage: messages.server.welcome.storage,
    });
    expect(keysOf(welcome)).toEqual(
      keysOf(harness.assetUpload ? messages.server.welcomeWithUpload : messages.server.welcome)
    );
    expect(catalog).toEqual([{ eventName: SyncEvent.CATALOG, data: [], sendFrom: AUTHORITY_PEER_ID }]);
  });

  it('tells those inside who came in, and the newcomer who is inside', async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');

    const bob = await join(roomKey, 'bob');

    expect(bob.welcome.members).toEqual([{ peerId: 'alice', userId: 'user-alice', role: 'pl' }]);
    const joined = await alice.client.next('join');
    expect(joined).toEqual({
      type: 'join',
      member: { peerId: 'bob', userId: 'user-bob', role: 'pl' },
    });
    expect(keysOf(joined)).toEqual(keysOf(messages.server.join));
    expect(
      (await eventually(listRooms, (rooms) => rooms.some((r) => r.roomKey === roomKey && r.members === 2))).find(
        (room) => room.roomKey === roomKey
      )?.members
    ).toBe(2);
  });

  it('tells those inside who went out', async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');
    await alice.client.next('join');

    bob.client.close();

    const left = await alice.client.next('leave');
    expect(left).toEqual({ type: 'leave', peerId: 'bob' });
    // The room closes back to someone who closed.
    expect(await bob.client.closed).toEqual({ code: 1000, reason: 'bye' });
    expect(keysOf(left)).toEqual(keysOf(messages.server.leave));
    const rooms = await eventually(listRooms, (all) => all.some((r) => r.roomKey === roomKey && r.members === 1));
    expect(rooms.find((room) => room.roomKey === roomKey)?.members).toBe(1);
  });

  it('lets in only those who know the password', async () => {
    const roomKey = await createRoom({ password: 'secret' });

    const { welcome } = await join(roomKey, 'alice', { password: 'secret' });
    const intruder = await connect(roomKey);
    intruder.hello('mallory', { password: 'guess' });
    const nobody = await connect(roomKey);
    nobody.hello('nobody');

    expect(welcome.peerId).toBe('alice');
    for (const client of [intruder, nobody]) {
      expect(await client.next('error')).toEqual({
        type: 'error',
        code: 'wrong-password',
        protocolVersion: PROTOCOL_VERSION,
      });
      expect(await client.closed).toEqual({ code: CLOSE_CODE, reason: 'wrong-password' });
    }
  });

  it('handles what a client sends straight after hello, once it is in', async () => {
    const roomKey = await createRoom({ password: 'secret' });
    const client = await connect(roomKey);

    client.hello('hasty', { password: 'secret' });
    client.send({ type: 'time' });

    expect((await client.next('welcome')).peerId).toBe('hasty');
    await client.events();
    await client.next('time');
  });

  it('turns away a client of another protocol version, telling it the version spoken here', async () => {
    const roomKey = await createRoom();
    const client = await connect(roomKey);

    client.hello('alice', { protocolVersion: PROTOCOL_VERSION + 1, extra: 'field' });

    const error = await client.next('error');
    expect(error).toEqual(messages.server.error);
    expect(await client.closed).toEqual({ code: CLOSE_CODE, reason: 'protocol-mismatch' });
  });

  it.each([
    ['a first message that is not hello', { type: 'time' }, 'hello-required'],
    ['a hello with the server peer id', { peerId: AUTHORITY_PEER_ID }, 'bad-message'],
    ['a hello without a user id', { userId: 1 }, 'bad-message'],
  ])('turns away %s', async (_name, message, code) => {
    const roomKey = await createRoom();
    const client = await connect(roomKey);

    if ('type' in message) client.send(message);
    else client.hello('alice', message);

    expect((await client.next('error')).code).toBe(code);
    expect(await client.closed).toEqual({ code: CLOSE_CODE, reason: code });
  });

  it('turns away bytes that are not MessagePack, and gzip that swells too far', async () => {
    const roomKey = await createRoom();
    const garbled = await connect(roomKey);
    const bomb = await connect(roomKey);

    garbled.socket.send(new Uint8Array([0xc1]));
    bomb.socket.send(gzipSync(new Uint8Array(33 * 1024 * 1024)));

    for (const client of [garbled, bomb]) {
      expect((await client.next('error')).code).toBe('bad-message');
    }
  });

  it('reads a gzipped frame', async () => {
    const roomKey = await createRoom();
    const client = await connect(roomKey);

    client.send({ type: 'hello', protocolVersion: PROTOCOL_VERSION, peerId: 'alice', userId: 'u' }, { gzip: true });

    expect((await client.next('welcome')).peerId).toBe('alice');
  });

  it('turns away the one past the limit', async () => {
    const roomKey = await createRoom();
    for (let i = 0; i < MAX_MEMBERS; i++) await join(roomKey, `member-${i}`);

    const late = await connect(roomKey);
    late.hello('late');

    expect((await late.next('error')).code).toBe('room-full');
  });

  it('closes the older socket of a peer that connects again, without telling the others it left', async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');
    await alice.client.next('join');

    const again = await join(roomKey, 'bob');

    expect(again.welcome.members).toEqual([{ peerId: 'alice', userId: 'user-alice', role: 'pl' }]);
    expect((await bob.client.next('error')).code).toBe('replaced');
    expect(await bob.client.closed).toEqual({ code: CLOSE_CODE, reason: 'replaced' });
    await alice.client.expectQuiet();
    again.client.emit([{ eventName: 'CHAT', data: 'still here' }]);
    expect(await alice.client.events()).toEqual([{ eventName: 'CHAT', data: 'still here', sendFrom: 'bob' }]);
  });

  it('answers ping with pong without a frame of its own, and closes on other text', async () => {
    const roomKey = await createRoom();
    const { client } = await join(roomKey, 'alice');

    client.socket.send('ping');
    expect((await client.nextRaw()).message).toBe('pong');
    await client.expectQuiet();

    client.socket.send('hello?');
    expect((await client.next('error')).code).toBe('bad-message');
  });

  it('tells when it last heard from each of the others, by a ping or by coming in, leaving out the one who asks', async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');
    await alice.client.next('join');
    const carol = await join(roomKey, 'carol');
    await alice.client.next('join');
    await bob.client.next('join');
    const before = Date.now();
    bob.client.socket.send('ping');
    expect((await bob.client.nextRaw()).message).toBe('pong');

    alice.client.send({ type: 'seen' });

    const seen = await alice.client.next('seen');
    expect(keysOf(seen)).toEqual(keysOf(messages.server.seen));
    const heard = new Map(seen.members.map((member) => [member.peerId, member.heardAt]));
    expect([...heard.keys()].sort()).toEqual(['bob', 'carol']);
    expect(heard.get('bob')).toBeGreaterThanOrEqual(before);
    expect(heard.get('carol')).toBeLessThanOrEqual(seen.serverTime);
    expect(heard.get('bob')).toBeLessThanOrEqual(seen.serverTime);
    await carol.client.expectQuiet();
  });

  it('tells the time, and ignores a second hello', async () => {
    const roomKey = await createRoom();
    const { client } = await join(roomKey, 'alice');

    client.hello('someone-else');
    client.send({ type: 'time' });

    const time = await client.next('time');
    expect(time.serverTime).toEqual(expect.any(Number));
    expect(keysOf(time)).toEqual(keysOf(messages.server.time));
  });

  it('turns away a message it cannot read once inside', async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');
    await alice.client.next('join');

    bob.client.send({ type: 'send', events: {} });
    bob.client.emit([{ eventName: 'CHAT', data: 'too late' }]);

    expect((await bob.client.next('error')).code).toBe('bad-message');
    expect(await alice.client.next('leave')).toEqual({ type: 'leave', peerId: 'bob' });
    await alice.client.expectQuiet();
  });

  it('closes back with the code it was closed with, or 1000 for a code it cannot send', async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');

    alice.client.socket.close(4000, 'later');
    bob.client.socket.close();

    expect(await alice.client.closed).toEqual({ code: 4000, reason: 'later' });
    expect((await bob.client.closed).code).toBe(1000);
  });

  it('cuts off a socket that sends too much, and counts afresh in the next window', async () => {
    const roomKey = await createRoom();
    const steady = await join(roomKey, 'steady');
    const noisy = await join(roomKey, 'noisy');
    await steady.client.next('join');

    /** Changes the window that person's frames are counted in. */
    const changeWindow = (peerId: string, change: (rate: { start: number; count: number }) => void) =>
      harness.inside(roomKey, ({ engine, host }) => {
        const { rates } = engine as unknown as { rates: WeakMap<object, { start: number; count: number }> };
        const conn = host.connections().find((other) => host.seatOf(other)?.peerId === peerId);
        change(rates.get(conn as object) as { start: number; count: number });
      });
    // All but the last frames of a window are counted as sent, rather than sent one by one, which
    // took seconds. The frames that are sent take the count to the limit, and past it.
    await changeWindow('steady', (rate) => {
      rate.count = MAX_FRAMES_PER_WINDOW - 3;
    });
    steady.client.emit([]);
    steady.client.emit([]);
    // The time it asks for is the last frame the window takes.
    await steady.client.expectQuiet();
    await changeWindow('steady', (rate) => {
      rate.start -= RATE_WINDOW_MS;
    });
    await steady.client.expectQuiet();
    await changeWindow('noisy', (rate) => {
      rate.count = MAX_FRAMES_PER_WINDOW - 1;
    });
    noisy.client.emit([]);
    noisy.client.emit([]);

    expect((await noisy.client.next('error')).code).toBe('too-many-messages');
    expect(await steady.client.next('leave')).toEqual({ type: 'leave', peerId: 'noisy' });
  });
});

describe('relaying', () => {
  const room = async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');
    const carol = await join(roomKey, 'carol');
    await alice.client.next('join');
    await alice.client.next('join');
    await bob.client.next('join');
    return { roomKey, alice: alice.client, bob: bob.client, carol: carol.client };
  };

  it('hands a broadcast to everyone else under the true sender, and not back to it', async () => {
    const { alice, bob, carol } = await room();

    alice.send({
      type: 'send',
      events: [{ eventName: 'CURSOR_MOVE', data: [1, 2], sendFrom: 'carol' }],
    });

    const expected = [{ eventName: 'CURSOR_MOVE', data: [1, 2], sendFrom: 'alice' }];
    const delivered = await bob.next('data');
    expect(delivered).toEqual({ type: 'data', from: 'alice', events: expected });
    expect(keysOf(delivered)).toEqual(keysOf(messages.server.data));
    expect(await carol.events()).toEqual(expected);
    await alice.expectQuiet();
  });

  it('hands an addressed message to that peer only', async () => {
    const { alice, bob, carol } = await room();

    alice.emit([{ eventName: 'WHISPER', data: 'psst' }], 'bob');

    expect(await bob.events()).toEqual([{ eventName: 'WHISPER', data: 'psst', sendFrom: 'alice' }]);
    await carol.expectQuiet();
  });

  it('drops a message for a peer that is not here, or for the server', async () => {
    const { alice, bob } = await room();

    alice.emit([{ eventName: 'WHISPER', data: 'psst' }], 'nobody');
    alice.emit([{ eventName: 'WHISPER', data: 'psst' }], AUTHORITY_PEER_ID);
    alice.emit([{ eventName: 'WHISPER', data: 'psst' }], 'alice');

    await bob.expectQuiet();
  });

  it('spreads a change to everyone even inside an addressed batch, keeping the order', async () => {
    const { alice, bob, carol } = await room();

    alice.emit(
      [
        { eventName: 'WHISPER', data: 'before' },
        { eventName: SyncEvent.UPDATE, data: contextOf('piece', 1, 0.5) },
        { eventName: 'WHISPER', data: 'after' },
      ],
      'bob'
    );

    expect((await bob.events()).map((event) => event.eventName)).toEqual(['WHISPER', SyncEvent.UPDATE, 'WHISPER']);
    expect((await carol.events()).map((event) => event.eventName)).toEqual([SyncEvent.UPDATE]);
  });

  it('sends a large frame that gzip does not shrink as it is', async () => {
    const { alice, bob } = await room();
    const noise = crypto.getRandomValues(new Uint8Array(4096));

    alice.emit([{ eventName: 'NOISE', data: noise }]);

    const { raw, message } = await bob.nextRaw();
    expect(new Uint8Array(raw as ArrayBuffer)[0]).not.toBe(0x1f);
    expect((message as { events: { data: unknown }[] }).events[0].data).toEqual(noise);
  });

  it('relays sync requests addressed to another peer instead of answering them', async () => {
    const { alice, bob } = await room();
    const sync = [
      { eventName: SyncEvent.CATALOG, data: [] },
      { eventName: SyncEvent.REQUEST, data: 'piece' },
      { eventName: SyncEvent.REQUEST_CATALOG, data: {} },
    ];

    alice.emit(sync, 'bob');

    expect(await bob.events()).toEqual(sync.map((event) => ({ ...event, sendFrom: 'alice' })));
    await alice.expectQuiet();
  });
});

describe('the state of the room', () => {
  const twoInRoom = async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');
    await alice.client.next('join');
    return { roomKey, alice: alice.client, bob: bob.client };
  };

  it('keeps a change and hands it to someone who comes in later', async () => {
    const { roomKey, alice, bob } = await twoInRoom();
    const piece = contextOf('piece', 3, 0.25, { name: 'goblin', hp: 7 });

    alice.emit([{ eventName: SyncEvent.UPDATE, data: piece }]);
    await bob.events();
    const carol = await join(roomKey, 'carol');
    carol.client.emit([{ eventName: SyncEvent.REQUEST, data: 'piece' }], AUTHORITY_PEER_ID);

    expect(carol.catalog).toEqual([
      {
        eventName: SyncEvent.CATALOG,
        data: [{ identifier: 'piece', version: 3.25 }],
        sendFrom: AUTHORITY_PEER_ID,
      },
    ]);
    expect(await carol.client.events()).toEqual([
      { eventName: SyncEvent.UPDATE, data: piece, sendFrom: AUTHORITY_PEER_ID },
    ]);
  });

  it('sends the kept version back to a sender that changed an older one', async () => {
    const { alice, bob } = await twoInRoom();
    const newer = contextOf('piece', 4, 0.5);

    alice.emit([{ eventName: SyncEvent.UPDATE, data: newer }]);
    await bob.events();
    bob.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('piece', 3, 0.9) }]);

    expect(await bob.events()).toEqual([{ eventName: SyncEvent.UPDATE, data: newer, sendFrom: AUTHORITY_PEER_ID }]);
    await alice.expectQuiet();
  });

  it('does nothing with the version it already has', async () => {
    const { alice, bob } = await twoInRoom();
    const piece = contextOf('piece', 2, 0.5);

    alice.emit([{ eventName: SyncEvent.UPDATE, data: piece }]);
    await bob.events();
    bob.emit([{ eventName: SyncEvent.UPDATE, data: piece }]);

    await bob.expectQuiet();
    await alice.expectQuiet();
  });

  it('forgets a deleted object and has a late copy of it deleted again', async () => {
    const { roomKey, alice, bob } = await twoInRoom();

    alice.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('piece', 1, 0.5) }]);
    await bob.events();
    alice.emit([{ eventName: SyncEvent.DELETE, data: { aliasName: 'character', identifier: 'piece' } }]);
    expect(await bob.events()).toEqual([
      {
        eventName: SyncEvent.DELETE,
        data: { aliasName: 'character', identifier: 'piece' },
        sendFrom: 'alice',
      },
    ]);
    bob.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('piece', 9, 0.5) }]);
    bob.emit([{ eventName: SyncEvent.CATALOG, data: [{ identifier: 'piece', version: 9.5 }] }]);
    bob.emit([{ eventName: SyncEvent.REQUEST, data: 'piece' }]);

    const deleteAgain = { eventName: SyncEvent.DELETE, sendFrom: AUTHORITY_PEER_ID };
    expect(await bob.events()).toEqual([{ ...deleteAgain, data: { aliasName: 'character', identifier: 'piece' } }]);
    expect(await bob.events()).toEqual([{ ...deleteAgain, data: { aliasName: '', identifier: 'piece' } }]);
    expect(await bob.events()).toEqual([{ ...deleteAgain, data: { aliasName: '', identifier: 'piece' } }]);
    await alice.expectQuiet();
    expect((await join(roomKey, 'carol')).catalog[0].data).toEqual([]);
  });

  it('takes a deleted object back once a loader says it is coming back', async () => {
    const { alice, bob } = await twoInRoom();
    alice.emit([{ eventName: SyncEvent.DELETE, data: { identifier: 'effect' } }]);
    await bob.events();

    alice.emit([
      { eventName: SyncEvent.FORGET_DELETED, data: { identifiers: ['effect', 'never-deleted'] } },
      { eventName: SyncEvent.UPDATE, data: contextOf('effect', 1, 0.5) },
    ]);

    expect((await bob.events()).map((event) => event.eventName)).toEqual([SyncEvent.FORGET_DELETED, SyncEvent.UPDATE]);
  });

  it('passes over sync events whose data it cannot read', async () => {
    const { alice, bob } = await twoInRoom();

    alice.emit([
      { eventName: SyncEvent.UPDATE, data: { identifier: 'piece' } },
      { eventName: SyncEvent.UPDATE, data: { ...contextOf('piece', 1, 0.5), syncData: [1] } },
      { eventName: SyncEvent.DELETE, data: 'piece' },
      { eventName: SyncEvent.FORGET_DELETED, data: 'piece' },
      { eventName: SyncEvent.CATALOG, data: { identifier: 'piece' } },
      { eventName: SyncEvent.REQUEST, data: 42 },
    ]);
    alice.emit([{ eventName: SyncEvent.FORGET_DELETED, data: {} }]);

    expect(await bob.events()).toEqual([{ eventName: SyncEvent.FORGET_DELETED, data: {}, sendFrom: 'alice' }]);
    await alice.expectQuiet();
  });

  it('asks a newcomer for what it holds that is newer or unknown here', async () => {
    const { alice, bob } = await twoInRoom();
    alice.emit([
      { eventName: SyncEvent.UPDATE, data: contextOf('old-here', 1, 0.5) },
      { eventName: SyncEvent.UPDATE, data: contextOf('new-here', 5, 0.5) },
      { eventName: SyncEvent.UPDATE, data: contextOf('same', 2, 0.5) },
    ]);
    await bob.events();

    bob.emit(
      [
        {
          eventName: SyncEvent.CATALOG,
          data: [
            { identifier: 'old-here', version: 2.5 },
            { identifier: 'new-here', version: 4.5 },
            { identifier: 'same', version: 2.5 },
            { identifier: 'unknown', version: 1.5 },
          ],
        },
      ],
      AUTHORITY_PEER_ID
    );

    expect(await bob.events()).toEqual([
      { eventName: SyncEvent.REQUEST, data: 'old-here', sendFrom: AUTHORITY_PEER_ID },
      { eventName: SyncEvent.REQUEST, data: 'unknown', sendFrom: AUTHORITY_PEER_ID },
    ]);
  });

  it('answers a request for something it does not have with a withdrawal, so that nobody waits for it', async () => {
    const { bob } = await twoInRoom();

    bob.emit([{ eventName: SyncEvent.REQUEST, data: 'nothing' }]);

    expect(await bob.events()).toEqual([
      { eventName: AuthorityEvent.WITHDRAW, data: { identifier: 'nothing' }, sendFrom: AUTHORITY_PEER_ID },
    ]);
  });

  it('sends its whole catalog when asked, in batches the client reads', async () => {
    const { bob, alice } = await twoInRoom();
    const count = CATALOG_BATCH + 1;
    alice.emit(
      Array.from({ length: count }, (_, i) => ({
        eventName: SyncEvent.UPDATE,
        data: contextOf(`piece-${i}`, 1, 0.5, {}),
      }))
    );
    await bob.events();

    bob.emit([{ eventName: SyncEvent.REQUEST_CATALOG, data: {} }]);

    const { raw, message } = await bob.nextRaw();
    expect(new Uint8Array(raw as ArrayBuffer).subarray(0, 2)).toEqual(new Uint8Array([0x1f, 0x8b]));
    const events = (message as { events: { data: unknown[] }[] }).events;
    expect(events.map((event) => event.data.length)).toEqual([CATALOG_BATCH, 1]);
  });

  describe('peer cursors', () => {
    const cursorOf = (peerId: string, majorVersion = 1) =>
      contextOf(
        `cursor-${peerId}`,
        majorVersion,
        0.5,
        { peerId, userId: `user-${peerId}`, name: peerId, role: 'pl' },
        'PeerCursor'
      );

    it('keeps a cursor while its peer is here, and drops it without a trace once the peer leaves', async () => {
      const { roomKey, alice, bob } = await twoInRoom();

      bob.emit([{ eventName: SyncEvent.UPDATE, data: cursorOf('bob') }]);
      await alice.events();
      expect((await join(roomKey, 'carol')).catalog[0].data).toEqual([{ identifier: 'cursor-bob', version: 1.5 }]);
      bob.close();
      await alice.next('join');
      await alice.next('leave');
      expect(await heldIn(roomKey)).toBe(0);
      expect((await join(roomKey, 'dave')).catalog[0].data).toEqual([]);
    });

    it('takes no cursor of someone who is not here', async () => {
      const { alice, bob } = await twoInRoom();

      alice.emit([{ eventName: SyncEvent.UPDATE, data: cursorOf('ghost') }]);
      alice.emit([
        {
          eventName: SyncEvent.UPDATE,
          data: { ...cursorOf('alice'), syncData: { name: 'no id' } },
        },
      ]);

      await bob.expectQuiet();
    });

    it('takes away the cursor of a page its peer has come back from once the new page writes its own', async () => {
      const { roomKey, alice, bob } = await twoInRoom();
      bob.emit([{ eventName: SyncEvent.UPDATE, data: cursorOf('bob') }]);
      await alice.events();

      const again = await join(roomKey, 'bob');
      again.client.emit([
        { eventName: SyncEvent.UPDATE, data: { ...cursorOf('bob'), identifier: 'cursor-bob-reloaded' } },
      ]);

      expect(await alice.events()).toEqual([
        {
          eventName: SyncEvent.DELETE,
          data: { aliasName: 'PeerCursor', identifier: 'cursor-bob' },
          sendFrom: AUTHORITY_PEER_ID,
        },
      ]);
      expect((await alice.events()).map((event) => (event.data as { identifier: string }).identifier)).toEqual([
        'cursor-bob-reloaded',
      ]);
    });

    it('keeps the cursor of a peer that comes back on the same page, as when asked back on another link', async () => {
      const { roomKey, alice, bob } = await twoInRoom();
      bob.emit([{ eventName: SyncEvent.UPDATE, data: cursorOf('bob') }]);
      await alice.events();

      const again = await join(roomKey, 'bob');

      expect(again.catalog[0].data).toEqual([expect.objectContaining({ identifier: 'cursor-bob' })]);
      await alice.expectQuiet();
    });

    it('leaves no tombstone for a cursor, so its peer can bring it back', async () => {
      const { roomKey, alice, bob } = await twoInRoom();
      bob.emit([{ eventName: SyncEvent.UPDATE, data: cursorOf('bob') }]);
      await alice.events();

      bob.emit([{ eventName: SyncEvent.DELETE, data: { aliasName: '', identifier: 'cursor-bob' } }]);
      alice.emit([{ eventName: SyncEvent.DELETE, data: { aliasName: 'PeerCursor', identifier: 'cursor-x' } }]);
      await alice.events();
      await bob.events();
      bob.emit([{ eventName: SyncEvent.UPDATE, data: cursorOf('bob', 2) }]);

      expect((await alice.events())[0].data).toEqual(cursorOf('bob', 2));
      const marked = await harness.inside(roomKey, ({ host }) =>
        ['cursor-bob', 'cursor-x'].some((identifier) => host.store().isDeleted(identifier))
      );
      expect(marked).toBe(false);
    });
  });
});
