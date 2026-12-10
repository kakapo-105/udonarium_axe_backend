import { createHash } from 'node:crypto';

import {
  AUTHORITY_PEER_ID,
  CHARACTER_HAND_MARK,
  CHAT_TAB_ALIAS,
  CONFIG_ALIAS,
  DICE_BOT_SENDER,
  MAX_REACTION_STAMPS,
  MAX_REACTION_STAMP_LENGTH,
  PEER_ID_USER_DIGEST_LENGTH,
  PLAY_LIMIT_ATTRIBUTES,
  ROOM_PEER_ID_PATTERN,
  SERVER_ROLL_FIELD,
  toBase62,
} from '../../../contracts/protocol.js';
import type { EventContext, ObjectContext } from '../../../contracts/protocol.js';
import type { Seat } from './host.js';
import { MAX_VIEW_BYTES, ROLL_TIME_TOLERANCE_MS } from './limits.js';
import type { StoredEntry } from './object-index.js';
import { attributesOf } from './objects.js';
import { describe, keeperOf, seesDisclosed } from './visibility.js';
import type { Lookup, View } from './visibility.js';

// The rules by which the room server checks what it receives. None of them keeps any state.

/**
 * Keeps a time from going back more than ROLL_TIME_TOLERANCE_MS before now. Now when it is not a
 * number. A time ahead is not pulled back. Axe puts the next message after the tab's last line, so
 * in a tab with a line at a later time, the result comes after that line too.
 */
export const notLongAgo = (timestamp: unknown): number => {
  const now = Date.now();
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return now;
  return Math.max(timestamp, now - ROLL_TIME_TOLERANCE_MS);
};

/**
 * The fraction of a place in the order. Axe gives one of 0 or more and under 1. Anything outside
 * that, and anything not a number, is 0.
 */
export const indexFraction = (value: unknown): number =>
  typeof value === 'number' && value >= 0 && value < 1 ? value : 0;

export const memberOf = (seat: Seat) => ({
  peerId: seat.peerId,
  userId: seat.userId,
  role: seat.role,
});

/**
 * Whether two seats are the same person's. Even with the same peer id, they count as different
 * people unless the user id and whether they are logged in match too. A logged-in person's user id
 * has been checked against the token, so nobody else can claim it.
 */
export const isSamePerson = (a: Seat, b: Seat): boolean => a.userId === b.userId && a.account === b.account;

/**
 * Whether that user id may claim that peer id. Axe's room peer id begins with a digest of the user
 * id, so one that does not match is someone else's peer id. One of another shape cannot be the same
 * as anyone's Axe peer id, so it is taken.
 */
export const mayClaimPeerId = (userId: string, peerId: string): boolean => {
  const shaped = ROOM_PEER_ID_PATTERN.exec(peerId);
  if (!shaped) return true;
  // Worked out synchronously, so that no other message cuts in during the check.
  const digest = toBase62(new Uint8Array(createHash('sha256').update(userId).digest()));
  return shaped[1] === digest.slice(0, PEER_ID_USER_DIGEST_LENGTH);
};

export const isHello = (value: unknown): value is { protocolVersion?: unknown } =>
  typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'hello';

export const fromAuthority = (eventName: string, data: unknown): EventContext => ({
  eventName,
  data,
  sendFrom: AUTHORITY_PEER_ID,
});

/**
 * Whether tag is the secret's tag with the word secret taken out: the form Axe's disclosure
 * (discloseMessage) rewrites it to.
 */
export const isDisclosureOf = (secretTag: unknown, tag: unknown): boolean => {
  const words = String(secretTag).trim().split(/\s+/);
  return words.includes('secret') && tag === words.filter((word) => word !== 'secret').join(' ');
};

/** Whether the view hint is small enough to fit in the index and in one SQLite row. */
export const fitsIndex = (context: ObjectContext): boolean => {
  const { parent, view } = describe(context);
  return parent.length <= 256 && JSON.stringify(view).length <= MAX_VIEW_BYTES;
};

/**
 * Whether someone who is not GM may change what decides the view in this way. Only what Axe's
 * screens allow is allowed.
 *
 * - Only the owner can change who a note is disclosed to. The owner can be changed by the owner, or
 *   by someone making an ownerless one their own. Only someone who can see an ownerless note now
 *   can make it their own (a GM-only note cannot be taken).
 * - The same goes for a die's owner.
 * - A card's owner (the one peeking) can only be set to oneself or cleared. A card in someone
 *   else's hand can have neither its facing nor its owner changed. Whose hand it is goes by its
 *   keeper (keeperOf): the owner of a character keeps the cards in the character's hand, and a
 *   character's hand without an owner is nobody's, so everyone but the GM counts as someone else.
 * - A card in someone else's hand can only be drawn into a hand one keeps, face down unless it was
 *   face up already (in a room where hands are shown to all).
 * - Only the GM can change whether a tab is shown to players and guests.
 * - A message's addressees, and taking secret off it, are for the sender alone (for a roll result,
 *   the one who rolled). Nobody can change the sender.
 */
export const mayChangeView = (before: View | null, after: View | null, seat: Seat, lookup: Lookup): boolean => {
  if (!before || !after || before.kind !== after.kind) return true;
  const ownerMove = (from: string, to: string) =>
    from === to || from === seat.userId || (from === '' && to === seat.userId);
  switch (before.kind) {
    case 'note': {
      const next = after as typeof before;
      const disclosureSame = before.mode === next.mode && JSON.stringify(before.users) === JSON.stringify(next.users);
      const claimsUnseen = before.owner === '' && next.owner === seat.userId && !seesDisclosed(before, seat);
      return (disclosureSame || before.owner === seat.userId) && ownerMove(before.owner, next.owner) && !claimsUnseen;
    }
    case 'die':
      return ownerMove(before.owner, (after as typeof before).owner);
    case 'card': {
      const next = after as typeof before;
      if (before.hand !== '' && keeperOf(before, lookup) !== seat.userId) {
        // Only a draw is let through: a move into a hand one keeps, with nobody peeking, and face down
        // unless it was face up (Axe's "draw from the other's hand").
        const drawn = keeperOf(next, lookup) === seat.userId && next.owner === '' && (!next.front || before.front);
        return drawn || JSON.stringify(next) === JSON.stringify(before);
      }
      return next.owner === before.owner || next.owner === '' || next.owner === seat.userId;
    }
    case 'tab': {
      const next = after as typeof before;
      return next.pl === before.pl && next.guest === before.guest;
    }
    case 'chat': {
      const next = after as typeof before;
      if (next.from !== before.from || next.originFrom !== before.originFrom) return false;
      const sender = before.from === seat.userId || before.originFrom === seat.userId;
      const toSame = JSON.stringify(before.to) === JSON.stringify(next.to);
      return (toSame && (next.secret || !before.secret)) || sender;
    }
    default:
      return true;
  }
};

/**
 * Whether a write moves a tab under another parent. Axe does not move tabs, so nobody but the GM is
 * allowed to. If it were allowed, someone could roll in a tab made out of sight and bring the whole
 * tab into view only when the rolls were good.
 */
export const movesTab = (existing: StoredEntry, context: ObjectContext): boolean =>
  existing.alias === CHAT_TAB_ALIAS && describe(context).parent !== existing.parent;

/** User ids nobody may claim: the names Axe uses as the sender of messages. */
export const RESERVED_USER_IDS: ReadonlySet<string> = new Set([DICE_BOT_SENDER, 'System']);

/**
 * Whether nobody may claim the user id: a reserved one, or one that looks like a character's hand
 * (which would show it the cards in that hand).
 */
export const isReservedUserId = (userId: string): boolean =>
  RESERVED_USER_IDS.has(userId) || userId.startsWith(CHARACTER_HAND_MARK);

/** The room settings that hold seats back, as the stored Config has them. */
export interface PlayLimits {
  /** A player may change and delete only their own characters and nobody's. */
  ownPiecesOnly: boolean;
  /** Guests may put stamps on lines. */
  guestReactions: boolean;
}

/** Whether a setting's value is empty: missing, or written off as ''. */
const unset = (value: unknown) => value === undefined || value === '';

/** The room settings in Config. All are off without one. */
export const playLimitsOf = (config: ObjectContext | null): PlayLimits => {
  const attributes = config?.aliasName === CONFIG_ALIAS ? attributesOf(config) : {};
  return {
    ownPiecesOnly: attributes._plOwnPiecesOnly === '1',
    guestReactions: attributes._guestReactions === '1',
  };
};

/** Whether any of the settings only the GM may change has a value. */
export const holdsPlayLimits = (config: ObjectContext): boolean =>
  PLAY_LIMIT_ATTRIBUTES.some((name) => !unset(attributesOf(config)[name]));

/**
 * Puts back, in Config written by someone who is not GM, the settings only the GM may change: each
 * one that differs from the stored one takes the stored value (or goes, when none is stored). Missing
 * and '' count as the same. Returns what was written, as it was, when nothing differs.
 */
export const keepPlayLimits = (incoming: ObjectContext, stored: ObjectContext | null): ObjectContext => {
  const kept = stored ? attributesOf(stored) : {};
  const sent = attributesOf(incoming);
  const changed = PLAY_LIMIT_ATTRIBUTES.filter(
    (name) => sent[name] !== kept[name] && !(unset(sent[name]) && unset(kept[name]))
  );
  if (changed.length === 0) return incoming;
  const put = changed.filter((name) => kept[name] !== undefined).map((name) => [name, kept[name]]);
  const attributes = Object.fromEntries([
    ...Object.entries(sent).filter(([name]) => !(changed as readonly string[]).includes(name)),
    ...put,
  ]);
  return { ...incoming, syncData: { ...incoming.syncData, attributes } };
};

/** The user id a reaction record is for. */
export const reactorOf = (record: ObjectContext): unknown => record.syncData.userId;

/** Whether the record, and the one stored before it if any, are the seat's own. */
export const ownsReaction = (stored: ObjectContext | null, incoming: ObjectContext, userId: string): boolean =>
  reactorOf(incoming) === userId && (stored === null || reactorOf(stored) === userId);

/** The stamps on a record, or null when they are not written as text. */
const stampsOf = (record: ObjectContext): string[] | null =>
  typeof record.syncData.stamps === 'string' ? record.syncData.stamps.split(/\s+/).filter(Boolean) : null;

/** Whether the stamps on a record a guest writes are within what a guest may put on. */
export const stampsWithin = (record: ObjectContext): boolean => {
  const stamps = stampsOf(record);
  return (
    stamps !== null &&
    stamps.length <= MAX_REACTION_STAMPS &&
    stamps.every((stamp) => stamp.length <= MAX_REACTION_STAMP_LENGTH)
  );
};

/** Whether a rewrite of a record only takes stamps off it, leaving the rest as it was. */
export const onlyTakesStamps = (stored: ObjectContext, incoming: ObjectContext): boolean => {
  const same = ['messageIdentifier', 'userId', 'userName'].every(
    (field) => incoming.syncData[field] === stored.syncData[field]
  );
  const before = stampsOf(stored) ?? [];
  const after = stampsOf(incoming);
  return same && after !== null && after.every((stamp) => before.includes(stamp));
};

type Piece = Extract<View, { kind: 'piece' }>;

/**
 * Whether a player held to their own pieces may change a character's owner and isNpc so: isNpc not
 * at all, and the owner only from themselves, or from nobody to themselves where isNpc is not set.
 */
export const mayRehold = (before: Piece, after: Piece, userId: string): boolean =>
  after.npc === before.npc &&
  (after.owner === before.owner ||
    before.owner === userId ||
    (before.owner === '' && !before.npc && after.owner === userId));

/** Whether a player held to their own pieces may delete the character: their own, or nobody's without isNpc. */
export const mayRemovePiece = (piece: Piece, userId: string): boolean =>
  piece.owner === userId || (piece.owner === '' && !piece.npc);

/**
 * The kinds of object only the GM writes: the GM's scenes and scenario texts, prepared before the
 * session. Anyone else's write of one, a delete included, is refused, even of a scene everyone is
 * handed for a switch to put on.
 */
export const GAME_MASTER_KINDS: ReadonlySet<string> = new Set(['board-scene', 'scenario-text']);

/**
 * The attributes that may not be rewritten in a message with a result the server rolled (besides
 * these, the value in syncData, the parent tab and the place in the order, ROLLED_PLACE). The
 * addressees, the time and the place in the order are guarded too. Otherwise someone could roll
 * again and again addressed to themselves alone and readdress only the good rolls to everyone, or
 * move a line to any place they liked. The place in the order (disclosedAt and ROLLED_PLACE) may
 * change only when a secret is disclosed.
 */
export const ROLLED_ATTRIBUTES = [
  'disclosedAt',
  'dicebot',
  'tag',
  'name',
  'from',
  'originFrom',
  SERVER_ROLL_FIELD,
  'to',
  'timestamp',
  'editHistory',
  'fixd',
  'stamp',
  'attachmentImageIdentifiers',
  'replyTo',
  'quoteOf',
  'afterWhisperAt',
  'afterWhisperTo',
  'afterWhisperName',
];

/**
 * The attributes kept out of a roll result even when the one who asked sends them, and the values
 * put in their place (undefined drops the field). They are what shows besides the text (a stamp,
 * attached pictures, a reply or a quote), the marks of having been altered, the place in the order,
 * and marks that only come later. Axe gives a result only the default value of each.
 */
export const ROLL_NEUTRAL_ATTRIBUTES: Readonly<Record<string, unknown>> = {
  stamp: '',
  attachmentImageIdentifiers: '',
  replyTo: '',
  quoteOf: '',
  fixd: false,
  editHistory: undefined,
  disclosedAt: undefined,
  pseudoDeletedAt: undefined,
  afterWhisperAt: undefined,
  afterWhisperTo: undefined,
  afterWhisperName: undefined,
};

/**
 * Sets what may not be brought in to its default value in the attributes of a result asked for.
 * Adds nothing that was not there to begin with.
 */
export const neutralRollAttributes = (attributes: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(attributes).flatMap(([field, value]): [string, unknown][] => {
      // An inherited name (constructor and the like) does not count as a field kept out.
      if (!Object.hasOwn(ROLL_NEUTRAL_ATTRIBUTES, field)) return [[field, value]];
      const neutral = ROLL_NEUTRAL_ATTRIBUTES[field];
      return neutral === undefined ? [] : [[field, neutral]];
    })
  );

/**
 * A message's place in the order. These are SyncVars of the ObjectNode itself, so they sit right
 * in syncData, not in attributes.
 */
export const ROLLED_PLACE = ['majorIndex', 'minorIndex'];

/**
 * The attributes nobody but the GM may rewrite in a message with a result the server rolled (the
 * mark that treats it as deleted).
 */
export const ROLLED_GM_ATTRIBUTES = ['pseudoDeletedAt'];
