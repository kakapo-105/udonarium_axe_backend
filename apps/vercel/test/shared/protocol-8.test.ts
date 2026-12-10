import { describe, expect, it } from 'vitest';

import { AuthorityEvent, SyncEvent } from '../../contracts/protocol.js';
import type { ObjectContext } from '../../contracts/protocol.js';
import type { StoredEntry } from '../../src/core/rooms/object-index.js';
import { maskedMinor } from '../../src/core/rooms/visibility.js';
import { FakeHost, MemoryStore } from './fake-host.js';
import type { FakeConn } from './fake-host.js';

// What protocol 8 brought in, checked with the room in memory: the cards in a character's hand go
// with its owner, what the GM conceals reaches the rest only as a shell, and the room settings that
// hold players and guests back. What one write may do is in contracts/fixtures/writes.json; this is
// what the room sends to whom when it is done.

const contextOf = (
  identifier: string,
  majorVersion: number,
  syncData: Record<string, unknown>,
  aliasName: string
): ObjectContext => ({ aliasName, identifier, majorVersion, minorVersion: 0.5, syncData });

const update = (data: ObjectContext) => ({ eventName: SyncEvent.UPDATE, data });
const remove = (identifier: string) => ({ eventName: SyncEvent.DELETE, data: { identifier } });

/** The events a seat has been sent since last asked, as [event name, identifier]. */
const takeFrom = (conn: FakeConn): [string, string][] => {
  const events = conn.of('data').flatMap((message) => message.events);
  conn.received.length = 0;
  return events.map((event) => [event.eventName, (event.data as { identifier: string }).identifier]);
};

/** The data of the last event about that identifier a seat has been sent. */
const lastOf = (conn: FakeConn, identifier: string): ObjectContext | undefined =>
  conn
    .of('data')
    .flatMap((message) => message.events)
    .map((event) => event.data as ObjectContext)
    .filter((data) => data.identifier === identifier)
    .at(-1);

/** A room with a GM, two players (alice and bob) and a guest (watcher), none of them sent anything yet. */
const room = () => {
  const host = new FakeHost();
  const seats = {
    gm: host.join('gm', 'gm'),
    alice: host.join('alice'),
    bob: host.join('bob'),
    watcher: host.join('watcher', 'guest'),
  };
  const quiet = () => {
    for (const conn of Object.values(seats)) conn.received.length = 0;
  };
  quiet();
  return { host, ...seats, quiet };
};

const piece = (owner: string, major = 1, place = 'table') =>
  contextOf(
    'char1',
    major,
    { attributes: { name: 'Rook', owner, isNpc: false, location: { name: place, x: 30, y: 40 } } },
    'character'
  );
const name = contextOf('name1', 1, { parentIdentifier: 'char1', value: 'Rook', attributes: { name: 'name' } }, 'data');

describe('the hand of a character', () => {
  const card = contextOf(
    'card1',
    1,
    { attributes: { state: 1, owner: '', location: { name: 'hand:@char1' } } },
    'card'
  );
  /** The face picture, as Axe keeps it: under image, under the card's root data element. */
  const faces = [
    contextOf('root1', 1, { parentIdentifier: 'card1', attributes: { name: 'card' } }, 'data'),
    contextOf('image1', 1, { parentIdentifier: 'root1', attributes: { name: 'image' } }, 'data'),
    contextOf('face1', 1, { parentIdentifier: 'image1', value: 'ace.webp', attributes: { name: 'front' } }, 'data'),
  ];

  it('hands the face to the new owner and takes it from the one before', () => {
    const t = room();
    t.host.emit(t.gm, [update(piece('user-alice')), update(card), ...faces.map(update)]);
    expect(takeFrom(t.alice).map(([, id]) => id)).toContain('face1');
    expect(takeFrom(t.bob).map(([, id]) => id)).not.toContain('face1');

    t.host.emit(t.gm, [update(piece('user-bob', 2))]);

    expect(takeFrom(t.alice)).toEqual([
      [SyncEvent.UPDATE, 'char1'],
      [AuthorityEvent.WITHDRAW, 'face1'],
    ]);
    expect(takeFrom(t.bob)).toEqual([
      [SyncEvent.UPDATE, 'char1'],
      [AuthorityEvent.AUTHORITATIVE, 'face1'],
    ]);
  });

  it('shows the face to the owner once the character comes after its cards', () => {
    const t = room();
    t.host.emit(t.gm, [update(card), ...faces.map(update)]);
    expect(takeFrom(t.alice).map(([, id]) => id)).not.toContain('face1');

    t.host.emit(t.gm, [update(piece('user-alice'))]);

    expect(takeFrom(t.alice)).toEqual([
      [SyncEvent.UPDATE, 'char1'],
      [AuthorityEvent.AUTHORITATIVE, 'face1'],
    ]);
  });

  it('takes the face back from the owner when the character is deleted', () => {
    const t = room();
    t.host.emit(t.gm, [update(piece('user-alice')), update(card), ...faces.map(update)]);
    t.quiet();

    t.host.emit(t.gm, [remove('char1')]);

    expect(takeFrom(t.alice)).toEqual([
      [AuthorityEvent.WITHDRAW, 'face1'],
      [SyncEvent.DELETE, 'char1'],
    ]);
    expect(takeFrom(t.bob)).toEqual([[SyncEvent.DELETE, 'char1']]);
  });

  it('turns away a hello from a user id that looks like the name of a hand', () => {
    const conn = new FakeHost().join('sneak', 'guest', '@char1');

    expect(conn.of('error').map((error) => error.code)).toEqual(['bad-message']);
  });
});

describe('what the GM conceals', () => {
  it('replaces what the rest hold with the shell, and takes back what is under it', () => {
    const t = room();
    t.host.emit(t.gm, [update(piece('user-alice')), update(name)]);
    t.quiet();

    t.host.emit(t.gm, [update(piece('user-alice', 2, 'concealed'))]);

    expect(takeFrom(t.alice)).toEqual([[SyncEvent.UPDATE, 'char1']]);
    expect(lastOf(t.watcher, 'char1')).toEqual({
      ...piece('user-alice', 2),
      minorVersion: maskedMinor(0.5),
      syncData: { value: '', attributes: { location: { name: 'concealed', x: 0, y: 0 } } },
    });
    expect(takeFrom(t.bob)).toEqual([
      [AuthorityEvent.AUTHORITATIVE, 'char1'],
      [AuthorityEvent.WITHDRAW, 'name1'],
    ]);
  });

  it('lets one holding the shell bring it back, taking nothing else it sends', () => {
    const t = room();
    t.host.emit(t.gm, [update(piece('user-alice', 1, 'concealed')), update(name)]);
    t.quiet();

    t.host.emit(t.bob, [
      update({
        ...piece('user-alice', 2),
        syncData: { value: 'mine', attributes: { name: 'Pawn', location: { name: 'table', x: 0, y: 0 } } },
      }),
    ]);

    // Back on the table, with the name and the position it had.
    expect(t.host.objects.get('char1')).toEqual(piece('user-alice', 2));
    for (const conn of [t.bob, t.watcher]) {
      expect(takeFrom(conn)).toEqual([
        [AuthorityEvent.AUTHORITATIVE, 'char1'],
        [AuthorityEvent.AUTHORITATIVE, 'name1'],
      ]);
    }
    expect(takeFrom(t.alice)).toEqual([[SyncEvent.UPDATE, 'char1']]);
  });

  it('keeps the shell for one moving it, and answers an older version with the shell', () => {
    const t = room();
    t.host.emit(t.gm, [update(piece('user-alice', 3, 'concealed'))]);
    t.quiet();
    const moved = {
      ...piece('user-alice', 4),
      syncData: { attributes: { location: { name: 'concealed', x: 9, y: 9 } } },
    };

    t.host.emit(t.bob, [update(moved)]);
    expect(t.host.objects.get('char1')).toEqual(piece('user-alice', 4, 'concealed'));
    expect(lastOf(t.bob, 'char1')?.syncData.attributes).toEqual({ location: { name: 'concealed', x: 0, y: 0 } });
    expect(takeFrom(t.bob)).toEqual([[AuthorityEvent.AUTHORITATIVE, 'char1']]);

    t.host.emit(t.bob, [update({ ...moved, majorVersion: 2 })]);
    expect(lastOf(t.bob, 'char1')?.majorVersion).toBe(4);
    expect(takeFrom(t.bob)).toEqual([[AuthorityEvent.AUTHORITATIVE, 'char1']]);
  });

  it('shows the whole of it to a new owner, and only the shell to the one before', () => {
    const t = room();
    t.host.emit(t.gm, [update(piece('user-alice', 1, 'concealed')), update(name)]);
    t.quiet();

    t.host.emit(t.gm, [update(piece('user-bob', 2, 'concealed'))]);

    expect(takeFrom(t.alice)).toEqual([
      [AuthorityEvent.AUTHORITATIVE, 'char1'],
      [AuthorityEvent.WITHDRAW, 'name1'],
    ]);
    expect(takeFrom(t.bob)).toEqual([
      [AuthorityEvent.AUTHORITATIVE, 'char1'],
      [AuthorityEvent.AUTHORITATIVE, 'name1'],
    ]);
    expect(takeFrom(t.watcher)).toEqual([[SyncEvent.UPDATE, 'char1']]);
  });

  it('lets anyone take a block out of a stash onto the table', () => {
    const t = room();
    const block = (parent: string, major = 1) =>
      contextOf(
        'block1',
        major,
        { parentIdentifier: parent, attributes: { owner: '', location: { name: 'table', x: 5, y: 6 } } },
        'terrain'
      );
    t.host.emit(t.gm, [
      update(contextOf('table1', 1, { attributes: { name: 'main' } }, 'game-table')),
      update(contextOf('stash1', 1, { parentIdentifier: 'table1', attributes: {} }, 'board-stash')),
      update(block('stash1')),
      update(contextOf('image1', 1, { parentIdentifier: 'block1', value: 'wall.webp', attributes: {} }, 'data')),
    ]);
    t.quiet();

    t.host.emit(t.bob, [update({ ...block('table1', 2), syncData: { parentIdentifier: 'table1', attributes: {} } })]);

    expect(t.host.objects.get('block1')).toEqual(block('table1', 2));
    expect(takeFrom(t.alice)).toEqual([
      [AuthorityEvent.AUTHORITATIVE, 'block1'],
      [AuthorityEvent.AUTHORITATIVE, 'image1'],
    ]);
  });

  it('keeps a player from bringing it under something of their own while it stays concealed', () => {
    const t = room();
    const deck = contextOf(
      'deck1',
      1,
      { attributes: { owner: 'user-bob', location: { name: 'table' } } },
      'card-stack'
    );
    t.host.emit(t.gm, [update(deck), update(piece('', 1, 'concealed'))]);
    t.quiet();

    t.host.emit(t.bob, [
      update({
        ...piece('', 2),
        syncData: { parentIdentifier: 'deck1', attributes: { location: { name: 'concealed' } } },
      }),
    ]);

    expect(t.host.objects.get('char1')).toEqual(piece('', 1, 'concealed'));
    expect(takeFrom(t.bob)).toEqual([[AuthorityEvent.AUTHORITATIVE, 'char1']]);
  });

  it('makes the hints written before protocol 8 again from what is stored', () => {
    const store = new MemoryStore();
    const rowOf = (context: ObjectContext, view: StoredEntry['view']) => ({
      entry: { alias: context.aliasName, majorVersion: 1, minorVersion: 0.5, owner: null, parent: '', view },
      data: context.syncData,
    });
    const note = contextOf('note1', 1, { attributes: { location: { name: 'concealed' } } }, 'text-note');
    const card = contextOf('card1', 1, { attributes: { state: 1, location: { name: 'hand:@char1' } } }, 'card');
    store.rows.set('char1', rowOf(piece('', 1, 'concealed'), null));
    // A note's hint from before protocol 8, without concealed.
    const oldNote = { kind: 'note', mode: '', users: [], owner: '' };
    store.rows.set('note1', rowOf(note, oldNote as unknown as StoredEntry['view']));
    store.rows.set('card1', rowOf(card, { kind: 'card', front: false, owner: '', hand: '@char1' }));

    expect(store.lookup('char1')?.view).toEqual({ kind: 'piece', owner: '', npc: false, concealed: true });
    expect(store.lookup('note1')?.view).toMatchObject({ kind: 'note', concealed: true });
    expect(store.followersOf('char1')).toEqual(['card1']);
    expect(store.followersOf('nobody')).toEqual([]);
  });
});

describe('the room settings', () => {
  const config = (attributes: Record<string, unknown>) => contextOf('Config', 1, { attributes }, 'config');
  const tab = contextOf('tab1', 1, { attributes: { plCanView: true, guestCanView: true } }, 'chat-tab');
  const line = contextOf(
    'line1',
    1,
    { parentIdentifier: 'tab1', value: 'hi', attributes: { from: 'user-alice' } },
    'chat'
  );
  const reaction = (major: number, stamps: string, message = 'line1') =>
    contextOf(
      'r1',
      major,
      { messageIdentifier: message, userId: 'user-watcher', userName: 'watcher', stamps },
      'chat-reaction'
    );

  it('reads them again each time the GM writes or deletes Config', () => {
    const t = room();
    t.host.emit(t.gm, [update(tab), update(line)]);
    t.host.emit(t.watcher, [update(reaction(1, 'ok'))]);
    expect(t.host.objects.get('r1')).toBeNull();

    t.host.emit(t.gm, [update(config({ _guestReactions: '1' }))]);
    t.host.emit(t.watcher, [update(reaction(1, 'ok'))]);
    expect(t.host.objects.get('r1')).toEqual(reaction(1, 'ok'));

    t.host.emit(t.gm, [remove('Config')]);
    t.host.emit(t.watcher, [update(reaction(2, 'ok wow'))]);
    expect(t.host.objects.get('r1')).toEqual(reaction(1, 'ok'));
  });

  it('keeps a guest from reacting to a line that is not there', () => {
    const t = room();
    t.host.emit(t.gm, [update(config({ _guestReactions: '1' }))]);
    t.quiet();

    t.host.emit(t.watcher, [update(reaction(1, 'ok', 'line9'))]);

    expect(t.host.objects.get('r1')).toBeNull();
    expect(takeFrom(t.watcher)).toEqual([[AuthorityEvent.WITHDRAW, 'r1']]);
  });

  it('takes from a guest only stamps written as text', () => {
    const t = room();
    t.host.emit(t.gm, [update(tab), update(line), update(config({ _guestReactions: '1' }))]);
    t.host.emit(t.watcher, [update({ ...reaction(1, ''), syncData: { ...reaction(1, '').syncData, stamps: ['ok'] } })]);
    expect(t.host.objects.get('r1')).toBeNull();

    // What a guest may do with a record the GM wrote so is clear it.
    const odd = { ...reaction(1, ''), syncData: { ...reaction(1, '').syncData, stamps: 7 } };
    t.host.emit(t.gm, [update(odd), remove('Config')]);
    t.host.emit(t.watcher, [update(reaction(2, 'ok'))]);
    expect(t.host.objects.get('r1')).toEqual(odd);
    t.host.emit(t.watcher, [update(reaction(3, ''))]);
    expect(t.host.objects.get('r1')).toEqual(reaction(3, ''));
  });

  it('puts back another’s character a player held to their own deleted, and keeps what is under it for a while', () => {
    const t = room();
    const sheet = contextOf('sheet1', 1, { parentIdentifier: 'char1', attributes: { name: 'character' } }, 'data');
    t.host.emit(t.gm, [update(config({ _plOwnPiecesOnly: '1' })), update(piece('user-alice')), update(sheet)]);
    t.quiet();

    t.host.emit(t.bob, [remove('char1'), remove('sheet1')]);

    expect(takeFrom(t.bob)).toEqual([
      [AuthorityEvent.AUTHORITATIVE, 'char1'],
      [AuthorityEvent.AUTHORITATIVE, 'sheet1'],
      [AuthorityEvent.AUTHORITATIVE, 'sheet1'],
    ]);
    expect(t.host.objects.get('sheet1')).toEqual(sheet);
    expect(takeFrom(t.alice)).toEqual([]);
  });
});
