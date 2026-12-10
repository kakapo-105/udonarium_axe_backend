import { describe as group, expect, it } from 'vitest';

import type { ObjectContext } from '../../contracts/protocol.js';
import {
  concealedOnPath,
  describe,
  followedBy,
  keeperOf,
  masked,
  maskedMinor,
  outdated,
  shell,
  unmasked,
  unshelled,
  viewFor,
  viewKind,
} from '../../src/core/rooms/visibility.js';
import type { Lookup, ViewEntry, Viewer } from '../../src/core/rooms/visibility.js';

const context = (aliasName: string, identifier: string, syncData: Record<string, unknown>): ObjectContext => ({
  aliasName,
  identifier,
  majorVersion: 1,
  minorVersion: 0.5,
  syncData,
});

const gm: Viewer = { userId: 'u-gm', role: 'gm' };
const owner: Viewer = { userId: 'u-owner', role: 'pl' };
const player: Viewer = { userId: 'u-pl', role: 'pl' };
const guest: Viewer = { userId: 'u-guest', role: 'guest' };

/** A room's index over the objects given. */
const world = (...objects: ObjectContext[]): Lookup => {
  const entries = new Map<string, ViewEntry>(objects.map((o) => [o.identifier, describe(o)]));
  return (identifier) => entries.get(identifier) ?? null;
};

/** A tree of data elements in the same shape as the one Axe's createDataElements makes. */
const dataUnder = (holder: string, alias: string, paths: string[]) => {
  const made: ObjectContext[] = [
    context('data', `${alias}_${holder}`, {
      parentIdentifier: holder,
      attributes: { name: alias },
    }),
  ];
  for (const path of paths) {
    const [section, name] = path.split('/');
    if (!made.some((o) => o.identifier === `${section}_${holder}`)) {
      made.push(
        context('data', `${section}_${holder}`, {
          parentIdentifier: `${alias}_${holder}`,
          attributes: { name: section },
        })
      );
    }
    if (name) {
      made.push(
        context('data', `${name}_${holder}`, {
          parentIdentifier: `${section}_${holder}`,
          value: `${name} of ${holder}`,
          attributes: { name },
        })
      );
    }
  }
  return made;
};

group('describe', () => {
  it('reads what decides who sees each kind of object', () => {
    expect(
      describe(
        context('card', 'c', {
          attributes: { state: 1, owner: 'u-owner', location: { name: 'hand:u-pl' } },
        })
      )
    ).toEqual({ parent: '', view: { kind: 'card', front: false, owner: 'u-owner', hand: 'u-pl' } });
    expect(describe(context('card', 'c', {})).view).toEqual({
      kind: 'card',
      front: false,
      owner: '',
      hand: '',
    });
    expect(
      describe(
        context('text-note', 'n', {
          attributes: {
            disclosureMode: 'selected',
            disclosureUserIds: ['u-pl', 3],
            owner: 'u-owner',
          },
        })
      ).view
    ).toEqual({ kind: 'note', mode: 'selected', users: ['u-pl'], owner: 'u-owner', concealed: false });
    expect(describe(context('text-note', 'n', {})).view).toEqual({
      kind: 'note',
      mode: '',
      users: [],
      owner: '',
      concealed: false,
    });
    expect(
      describe(
        context('chat', 'm', {
          parentIdentifier: 'tab',
          attributes: {
            to: ' u-pl  u-gm ',
            from: 'u-owner',
            originFrom: '',
            tag: 'DiceBot secret',
          },
        })
      )
    ).toEqual({
      parent: 'tab',
      view: { kind: 'chat', to: ['u-pl', 'u-gm'], from: 'u-owner', originFrom: '', secret: true },
    });
    expect(describe(context('chat-tab', 'SystemTab', {})).view).toEqual({
      kind: 'tab',
      pl: true,
      guest: true,
    });
    expect(describe(context('chat-reaction', 'r', { messageIdentifier: 'm' })).view).toEqual({
      kind: 'reaction',
      message: 'm',
    });
    expect(describe(context('character', 'x', { parentIdentifier: 7 }))).toEqual({
      parent: '',
      view: { kind: 'piece', owner: '', npc: false, concealed: false },
    });
    expect(describe(context('game-table', 't', { parentIdentifier: 7 }))).toEqual({ parent: '', view: null });
  });

  it('reads what the GM can conceal, and whose it is', () => {
    const concealed = (owner: string) => ({ attributes: { owner, location: { name: 'concealed', x: 3, y: 4 } } });
    expect(describe(context('character', 'x', { attributes: { owner: 'u', isNpc: true } })).view).toEqual({
      kind: 'piece',
      owner: 'u',
      npc: true,
      concealed: false,
    });
    expect(describe(context('character', 'x', concealed('u'))).view).toEqual({
      kind: 'piece',
      owner: 'u',
      npc: false,
      concealed: true,
    });
    for (const alias of ['coin', 'card-stack']) {
      expect(describe(context(alias, 'x', concealed('u'))).view).toEqual({
        kind: 'thing',
        owner: 'u',
        concealed: true,
      });
    }
    // What is kept in a stash is concealed by its parent, whatever its place says.
    for (const alias of ['terrain', 'table-mask', 'floor-picture']) {
      expect(describe(context(alias, 'x', concealed(''))).view).toEqual({ kind: 'thing', owner: '', concealed: false });
    }
    expect(describe(context('text-note', 'n', concealed(''))).view).toMatchObject({ kind: 'note', concealed: true });
    expect(describe(context('dice-symbol', 'd', concealed('u'))).view).toEqual({
      kind: 'die',
      owner: 'u',
      concealed: true,
    });
    expect(describe(context('board-stash', 's', { parentIdentifier: 't' }))).toEqual({
      parent: 't',
      view: { kind: 'stash' },
    });
  });
});

group('cards', () => {
  const card = (attributes: Record<string, unknown>) => [
    context('card', 'card1', { attributes }),
    ...dataUnder('card1', 'card', [
      'image/front',
      'image/back',
      'common/name',
      'common/text',
      'common/size',
      'detail/hp',
    ]),
  ];

  it('shows a face-up card to everyone', () => {
    const lookup = world(...card({ state: 0 }));
    for (const viewer of [player, guest]) {
      expect(viewKind('front_card1', viewer, lookup)).toBe('full');
    }
  });

  it('keeps the face of a face-down card from players, but not the back or the size', () => {
    const lookup = world(...card({ state: 1 }));
    for (const id of ['front_card1', 'name_card1', 'text_card1', 'hp_card1']) {
      expect(viewKind(id, player, lookup)).toBe('hidden');
      expect(viewKind(id, gm, lookup)).toBe('full');
    }
    for (const id of [
      'back_card1',
      'size_card1',
      'image_card1',
      'common_card1',
      'detail_card1',
      'card_card1',
      'card1',
    ]) {
      expect(viewKind(id, player, lookup)).toBe('full');
    }
  });

  it('shows the face to the one peeking and to the hand holding it', () => {
    const peeked = world(...card({ state: 1, owner: 'u-owner' }));
    const held = world(...card({ state: 1, location: { name: 'hand:u-owner' } }));
    for (const lookup of [peeked, held]) {
      expect(viewKind('front_card1', owner, lookup)).toBe('full');
      expect(viewKind('front_card1', player, lookup)).toBe('hidden');
    }
  });
});

group('notes', () => {
  const note = (attributes: Record<string, unknown>) => [
    context('text-note', 'note1', { attributes }),
    ...dataUnder('note1', 'text-note', ['common/title', 'common/text', 'common/width', 'detail/secret']),
  ];

  it.each([
    ['everyone', { disclosureMode: 'all' }, player, 'full'],
    ['an unknown mode', { disclosureMode: 'odd' }, player, 'full'],
    ['the GM only', { disclosureMode: 'gm' }, player, 'masked'],
    ['the GM only, seen by the GM', { disclosureMode: 'gm' }, gm, 'full'],
    ['the GM only, seen by its owner', { disclosureMode: 'gm', owner: 'u-owner' }, owner, 'full'],
    ['picked players', { disclosureMode: 'selected', disclosureUserIds: ['u-pl'] }, player, 'full'],
    ['picked players, seen by another', { disclosureMode: 'selected', disclosureUserIds: ['u-x'] }, player, 'masked'],
  ] as const)('shows a note disclosed to %s as %s', (_name, attributes, viewer, kind) => {
    const lookup = world(...note(attributes));
    expect(viewKind('title_note1', viewer, lookup)).toBe(kind);
    expect(viewKind('text_note1', viewer, lookup)).toBe(kind);
    expect(viewKind('secret_note1', viewer, lookup)).toBe(kind === 'masked' ? 'hidden' : 'full');
    expect(viewKind('width_note1', viewer, lookup)).toBe('full');
  });
});

group('dice', () => {
  it('hides the face of a die from all but its owner and the GM', () => {
    const lookup = world(context('dice-symbol', 'd', { attributes: { owner: 'u-owner', face: '3' } }));
    expect(viewKind('d', player, lookup)).toBe('masked');
    expect(viewKind('d', owner, lookup)).toBe('full');
    expect(viewKind('d', gm, lookup)).toBe('full');
    expect(viewKind('d', player, world(context('dice-symbol', 'd', { attributes: { face: '3' } })))).toBe('full');
  });
});

group('chat', () => {
  const tab = (attributes: Record<string, unknown>) => context('chat-tab', 'tab', { attributes });
  const line = (attributes: Record<string, unknown>) =>
    context('chat', 'line', { parentIdentifier: 'tab', value: 'hello', attributes });
  const open = tab({ plCanView: true, guestCanView: true });

  it('shows a whisper only to its sender and the ones it is sent to, not even the GM', () => {
    const lookup = world(open, line({ to: 'u-pl', from: 'u-owner' }));
    expect(viewKind('line', player, lookup)).toBe('full');
    expect(viewKind('line', owner, lookup)).toBe('full');
    expect(viewKind('line', gm, lookup)).toBe('hidden');
    expect(viewKind('line', guest, lookup)).toBe('hidden');
  });

  it('shows a secret line to its sender and the GM, and only its frame to the rest', () => {
    const lookup = world(open, line({ tag: 'system secret', from: 'System-BCDice', originFrom: 'u-owner' }));
    expect(viewKind('line', owner, lookup)).toBe('full');
    expect(viewKind('line', gm, lookup)).toBe('full');
    expect(viewKind('line', player, lookup)).toBe('masked');
  });

  it('keeps the lines of a tab from the roles it is closed to', () => {
    const lookup = world(tab({ plCanView: false, guestCanView: true }), line({}));
    expect(viewKind('line', player, lookup)).toBe('hidden');
    expect(viewKind('line', guest, lookup)).toBe('full');
    expect(viewKind('line', gm, lookup)).toBe('full');
    expect(viewKind('line', guest, world(tab({ plCanView: true }), line({})))).toBe('hidden');
  });

  it('keeps a reaction from those who cannot see its line', () => {
    const lookup = world(
      open,
      line({ to: 'u-pl', from: 'u-owner' }),
      context('chat-reaction', 'react', { messageIdentifier: 'line' })
    );
    expect(viewKind('react', player, lookup)).toBe('full');
    expect(viewKind('react', guest, lookup)).toBe('hidden');
  });
});

group('the walk up the parents', () => {
  it('holds back what waits for a parent that is not there yet, and stops at a loop', () => {
    const orphan = world(
      context('data', 'lost', { parentIdentifier: 'nowhere', attributes: { name: 'front' } }),
      context('chat-reaction', 'nod', { messageIdentifier: 'lost' })
    );
    const loop = world(
      context('data', 'a', { parentIdentifier: 'b', attributes: { name: 'x' } }),
      context('data', 'b', { parentIdentifier: 'a', attributes: { name: 'y' } })
    );
    expect(viewKind('lost', player, orphan)).toBe('pending');
    expect(viewKind('lost', gm, orphan)).toBe('pending');
    expect(viewKind('nod', player, orphan)).toBe('pending');
    expect(viewKind('a', player, loop)).toBe('full');
    expect(viewKind('unknown', player, orphan)).toBe('full');
  });
});

group('masking', () => {
  it('empties the text and the dice of a secret line, and writes them back from what is kept', () => {
    const line = context('chat', 'line', {
      value: 'DiceBot : (1D6) → 4',
      attributes: { dicebot: '{}', stamp: 's', tag: 'system secret', name: 'Kai' },
    });
    const hidden = masked(line);
    expect(hidden.syncData.value).toBe('');
    expect(hidden.syncData.attributes).toMatchObject({
      dicebot: '',
      stamp: '',
      tag: 'system secret',
      name: 'Kai',
    });
    // A field missing from the kept contents becomes undefined (toEqual sees that as the same as
    // missing).
    expect(unmasked({ ...hidden, majorVersion: 2 }, line)).toEqual({ ...line, majorVersion: 2 });
  });

  it('empties the face of a die', () => {
    const die = context('dice-symbol', 'd', { attributes: { face: '5', owner: 'u-owner' } });
    expect(masked(die).syncData.attributes).toEqual({ face: '', owner: 'u-owner' });
    expect(unmasked(masked(die), die).syncData.attributes).toEqual({ face: '5', owner: 'u-owner' });
  });

  it('blacks out the text of a note, keeping its spaces', () => {
    const title = context('data', 't', {
      value: 'Hidden door\nnorth',
      attributes: { name: 'title', currentValue: 'x y' },
    });
    expect(masked(title).syncData).toEqual({
      value: '██████ ████\n█████',
      attributes: { name: 'title', currentValue: '█ █' },
    });
    expect(masked(context('data', 'n', { value: 3 })).syncData.value).toBe(3);
    expect(unmasked(masked(title), title)).toEqual(title);
  });

  it('gives the form to show for each kind', () => {
    const die = context('dice-symbol', 'd', { attributes: { face: '5' } });
    expect(viewFor(die, 'full')).toBe(die);
    expect(viewFor(die, 'hidden')).toBeNull();
    expect(viewFor(die, 'masked')?.syncData.attributes).toEqual({ face: '' });
  });
});

group('the version of a masked copy', () => {
  it('is lower than the real one, so the real one replaces it once it may be seen', () => {
    const die = context('dice-symbol', 'd', { attributes: { face: '3', owner: 'u-owner' } });

    expect(viewFor(die, 'masked')?.minorVersion).toBe(0.25);
    expect(maskedMinor(0)).toBeLessThan(0);
    expect(viewFor(die, 'full')?.minorVersion).toBe(0.5);
  });
});

group('a line said by nobody', () => {
  it('is not taken as said by a viewer whose user id is empty', () => {
    const entry: ViewEntry = describe(context('chat', 'w', { attributes: { to: 'u-someone', from: 'u-sender' } }));
    const lookup: Lookup = (id) => (id === 'w' ? entry : null);

    expect(viewKind('w', { userId: '', role: 'pl' }, lookup)).toBe('hidden');
  });
});

group('the hand of a character', () => {
  const piece = (attributes: Record<string, unknown>) => context('character', 'char1', { attributes });
  const handCard = (attributes: Record<string, unknown> = {}) => [
    context('card', 'card1', { attributes: { state: 1, owner: '', location: { name: 'hand:@char1' }, ...attributes } }),
    ...dataUnder('card1', 'card', ['image/front']),
  ];

  it('shows the face to the character’s owner and the GM alone', () => {
    const lookup = world(piece({ owner: 'u-owner' }), ...handCard());
    expect([gm, owner, player, guest].map((viewer) => viewKind('front_card1', viewer, lookup))).toEqual([
      'full',
      'full',
      'hidden',
      'hidden',
    ]);
    // The card itself reaches everyone.
    expect(viewKind('card1', player, lookup)).toBe('full');
  });

  it('shows the face to nobody but the GM while the character has no owner or has not come', () => {
    for (const lookup of [world(piece({ owner: '' }), ...handCard()), world(...handCard())]) {
      expect([gm, owner].map((viewer) => viewKind('front_card1', viewer, lookup))).toEqual(['full', 'hidden']);
    }
  });

  it('shows nothing to a user id written like the hand, and everything once the card is face up', () => {
    const impostor: Viewer = { userId: '@char1', role: 'guest' };
    expect(viewKind('front_card1', impostor, world(piece({ owner: 'u-owner' }), ...handCard()))).toBe('hidden');
    expect(viewKind('front_card1', impostor, world(...handCard({ state: 0 })))).toBe('full');
  });

  it('tells who keeps a hand, and what a card follows', () => {
    const lookup = world(piece({ owner: 'u-owner' }), context('text-note', 'note1', {}));
    expect(keeperOf({ hand: 'u-pl' }, lookup)).toBe('u-pl');
    expect(keeperOf({ hand: '@char1' }, lookup)).toBe('u-owner');
    expect(keeperOf({ hand: '@note1' }, lookup)).toBe('');
    expect(keeperOf({ hand: '' }, lookup)).toBe('');
    expect(followedBy(describe(handCard()[0]).view)).toBe('char1');
    expect(followedBy(describe(context('card', 'c', { attributes: { location: { name: 'hand:u-pl' } } })).view)).toBe(
      null
    );
    expect(followedBy(describe(context('chat-reaction', 'r', { messageIdentifier: 'm' })).view)).toBe('m');
    expect(followedBy(null)).toBe(null);
  });
});

group('what the GM conceals', () => {
  const place = (name: string, owner = '') => ({ attributes: { owner, location: { name, x: 3, y: 4 } } });
  const named = (holder: string) =>
    context('data', `name_${holder}`, { parentIdentifier: holder, value: 'secret', attributes: { name: 'name' } });
  const kinds = (identifier: string, lookup: Lookup, viewers = [gm, owner, player, guest]) =>
    viewers.map((viewer) => viewKind(identifier, viewer, lookup));

  it('shows the GM and the owner all of it, the rest only its shell and nothing under it', () => {
    const lookup = world(context('character', 'p', place('concealed', 'u-owner')), named('p'));
    expect(kinds('p', lookup)).toEqual(['full', 'full', 'shell', 'shell']);
    expect(kinds('name_p', lookup)).toEqual(['full', 'full', 'hidden', 'hidden']);
    // Whoever owns it sees it, whatever their role.
    const watcher = world(context('character', 'p', place('concealed', 'u-guest')));
    expect(kinds('p', watcher)).toEqual(['full', 'shell', 'shell', 'full']);
  });

  it('shows everything again once it is back on the table', () => {
    const lookup = world(context('character', 'p', place('table')), named('p'));
    expect(kinds('p', lookup)).toEqual(['full', 'full', 'full', 'full']);
    expect(kinds('name_p', lookup)).toEqual(['full', 'full', 'full', 'full']);
  });

  it('keeps the cards of a concealed deck from all but the GM and the one who owns the deck', () => {
    const lookup = world(
      context('card-stack', 'deck', place('concealed', 'u-owner')),
      context('card', 'card1', { parentIdentifier: 'deck', attributes: { state: 0 } })
    );
    expect(kinds('deck', lookup)).toEqual(['full', 'full', 'shell', 'shell']);
    expect(kinds('card1', lookup)).toEqual(['full', 'full', 'hidden', 'hidden']);
  });

  it('conceals what is right under a stash, and shows the stash and its table to all', () => {
    const lookup = world(
      context('game-table', 'table', {}),
      context('board-stash', 'stash', { parentIdentifier: 'table' }),
      context('terrain', 'block', { parentIdentifier: 'stash', attributes: { owner: '' } }),
      named('block')
    );
    expect(kinds('table', lookup)).toEqual(['full', 'full', 'full', 'full']);
    expect(kinds('stash', lookup)).toEqual(['full', 'full', 'full', 'full']);
    expect(kinds('block', lookup)).toEqual(['full', 'shell', 'shell', 'shell']);
    expect(kinds('name_block', lookup)).toEqual(['full', 'hidden', 'hidden', 'hidden']);
  });

  it('lets an owner anywhere up the parents see it, and takes the stricter of its rules', () => {
    const lookup = world(
      context('card-stack', 'deck', place('table', 'u-owner')),
      context('dice-symbol', 'die', { parentIdentifier: 'deck', ...place('concealed', 'u-pl') }),
      context('text-note', 'note', {
        ...place('concealed'),
        attributes: { ...place('concealed').attributes, disclosureMode: 'gm' },
      })
    );
    // The deck's owner sees the die, though masked as the die's own owner is somebody else.
    expect(kinds('die', lookup)).toEqual(['full', 'masked', 'full', 'shell']);
    expect(kinds('note', lookup)).toEqual(['full', 'shell', 'shell', 'shell']);
    // Left out, only the other rules count: the note is shown in full, and the die masked.
    expect(viewKind('note', player, lookup, false)).toBe('full');
    expect(viewKind('die', guest, lookup, false)).toBe('masked');
  });

  it('takes nobody with an empty user id for the owner of what has none', () => {
    const lookup = world(context('coin', 'coin', place('concealed')));
    expect(viewKind('coin', { userId: '', role: 'pl' }, lookup)).toBe('shell');
  });

  it('tells whether anything over an object is concealed', () => {
    const lookup = world(
      context('board-stash', 'stash', {}),
      context('terrain', 'block', { parentIdentifier: 'stash' }),
      named('block'),
      context('coin', 'coin', place('concealed')),
      named('coin'),
      named('nowhere'),
      context('coin', 'open', place('table'))
    );
    expect(
      ['block', 'name_block', 'coin', 'name_coin', 'name_nowhere', 'open', 'missing'].map((id) =>
        concealedOnPath(id, lookup)
      )
    ).toEqual([true, true, true, true, false, false, false]);
  });

  it('makes a hint again only where it was made before protocol 8', () => {
    expect(outdated('character', null)).toBe(true);
    expect(outdated('board-stash', null)).toBe(true);
    expect(outdated('game-table', null)).toBe(false);
    expect(outdated('text-note', { kind: 'note', mode: '', users: [], owner: '' } as never)).toBe(true);
    expect(outdated('text-note', describe(context('text-note', 'n', {})).view)).toBe(false);
    expect(outdated('card', describe(context('card', 'c', {})).view)).toBe(false);
  });
});

group('the shell', () => {
  const concealed = context('character', 'p', {
    parentIdentifier: 'table',
    majorIndex: 2,
    minorIndex: 0.25,
    value: 'inside',
    attributes: { name: 'Rook', owner: 'u-owner', location: { name: 'concealed', x: 30, y: 40, surface: 'table' } },
  });

  it('keeps where it sits and the name of its place, and nothing else', () => {
    expect(viewFor(concealed, 'shell')).toEqual({
      aliasName: 'character',
      identifier: 'p',
      majorVersion: 1,
      minorVersion: maskedMinor(0.5),
      syncData: {
        parentIdentifier: 'table',
        majorIndex: 2,
        minorIndex: 0.25,
        value: '',
        attributes: { location: { name: 'concealed', x: 0, y: 0 } },
      },
    });
    expect(shell(context('terrain', 't', { attributes: { owner: 'u' } })).syncData).toEqual({
      value: '',
      attributes: {},
    });
  });

  it('takes from what is written back only the place’s name and the parent', () => {
    const sent = {
      ...concealed,
      majorVersion: 2,
      syncData: {
        parentIdentifier: 'elsewhere',
        value: '',
        attributes: { location: { name: 'table', x: 0, y: 0 } },
      },
    };
    expect(unshelled(sent, concealed)).toEqual({
      ...concealed,
      majorVersion: 2,
      syncData: {
        ...concealed.syncData,
        parentIdentifier: 'elsewhere',
        attributes: {
          ...(concealed.syncData.attributes as object),
          location: { name: 'table', x: 30, y: 40, surface: 'table' },
        },
      },
    });
  });

  it('keeps the stored place when none is written back, and goes to the root without a parent', () => {
    const back = unshelled({ ...concealed, syncData: { attributes: {} } }, concealed);
    expect(back.syncData.parentIdentifier).toBeUndefined();
    expect(back.syncData.attributes).toMatchObject({ location: { name: 'concealed', x: 30 } });
    const bare = context('terrain', 't', { attributes: {} });
    expect(unshelled(bare, bare).syncData.attributes).toEqual({ location: { name: '' } });
  });
});
