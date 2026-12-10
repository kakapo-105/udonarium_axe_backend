import {
  CARD_STACK_ALIAS,
  CHARACTER_ALIAS,
  CHARACTER_HAND_MARK,
  CHAT_REACTION_ALIAS,
  CONCEALED_PLACE,
  MASKED_CHAT_ATTRIBUTES,
  STASH_ALIAS,
} from '../../../contracts/protocol.js';
import type { ObjectContext, PeerRole } from '../../../contracts/protocol.js';
import { attributesOf, withAttributes } from './objects.js';

// The rules that keep what someone must not see from reaching them. They copy the rules by which
// Axe decides on its own side what to show and what not to (a card's facing, whispers, secret dice,
// who may view a tab, disclosure).
//
// For each object a small hint that decides its view (View) is made beforehand, and from the viewer
// and the path up through the parents, it is decided whether to show it whole (full), show it with
// parts masked (masked), show only its shell (shell) or not show it (hidden).
// What is still waiting for its parent (pending) cannot have the rules traced all the way, so it is
// shown to nobody until the parent comes.

/** Whoever is looking. */
export interface Viewer {
  userId: string;
  role: PeerRole;
}

export type ViewKind = 'full' | 'masked' | 'shell' | 'pending' | 'hidden';

/** Whether that view delivers the object to the viewer (whole, in the masked form, or as a shell). */
export const delivered = (kind: ViewKind): boolean => kind === 'full' || kind === 'masked' || kind === 'shell';

/**
 * The hint that decides the view. It is made from the object's contents and kept in memory and in SQLite.
 *
 * What the GM can conceal carries concealed (its place is CONCEALED_PLACE) and owner. Things kept
 * in a table's stash are concealed by their parent instead, so their concealed is always false.
 */
export type View =
  /**
   * A card. Its face is seen when it is face up, by the one peeking, and by the keeper of the hand:
   * the seat whose user id the hand names, or for a character's hand (CHARACTER_HAND_MARK and the
   * character's identifier) the character's owner.
   */
  | { kind: 'card'; front: boolean; owner: string; hand: string }
  /** A note whose disclosure can be narrowed (disclosureMode). */
  | { kind: 'note'; mode: string; users: string[]; owner: string; concealed: boolean }
  /** A die with an owner. The owner is the one who sees its number. */
  | { kind: 'die'; owner: string; concealed: boolean }
  /** A character (a piece). Its owner keeps the cards in its hand. isNpc marks it as the GM's. */
  | { kind: 'piece'; owner: string; npc: boolean; concealed: boolean }
  /** Something else the GM can conceal: a coin or a deck by its place, a block, a mask or a floor picture in a stash. */
  | { kind: 'thing'; owner: string; concealed: boolean }
  /** A table's stash. What is right under it is concealed. */
  | { kind: 'stash' }
  /** A chat message. Only the addressees and the sender can read a whisper, and only the sender a secret. */
  | { kind: 'chat'; to: string[]; from: string; originFrom: string; secret: boolean }
  /** A chat tab: whether players and guests may see it. */
  | { kind: 'tab'; pl: boolean; guest: boolean }
  /** A data element (a card's face, a note's text and so on). Its name tells where it belongs. */
  | { kind: 'data'; name: string }
  /** A reaction to a message. It is not shown to those who cannot see the message. */
  | { kind: 'reaction'; message: string }
  /** Something only the GM sees: the GM's scenario texts, written to be said in the chat later. */
  | { kind: 'gmOnly' };

/** The part of an index row that the view needs. */
export interface ViewEntry {
  parent: string;
  view: View | null;
}

/** Looks up an index row by identifier. */
export type Lookup = (identifier: string) => ViewEntry | null;

/** The tab every role can always see (Axe's SYSTEM_CHAT_TAB_IDENTIFIER). */
const SYSTEM_TAB = 'SystemTab';

const HAND_PREFIX = 'hand:';

/** The kinds the GM conceals by putting them in CONCEALED_PLACE. */
const CONCEALED_BY_PLACE: ReadonlySet<string> = new Set(['coin', CARD_STACK_ALIAS]);

/** The kinds the GM conceals by putting them in a table's stash. */
const CONCEALED_BY_STASH: ReadonlySet<string> = new Set(['terrain', 'table-mask', 'floor-picture']);

/** The limit on how far up parents are followed. It stops even where the parents go round in a loop. */
export const MAX_DEPTH = 64;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The name of an object's place (location.name). */
const placeOf = (attributes: Record<string, unknown>): string =>
  text((attributes.location as { name?: unknown } | undefined)?.name);

/** Makes the parent and the view hint from an object's contents. */
export const describe = (context: ObjectContext): ViewEntry => {
  const { syncData } = context;
  const attributes = attributesOf(context);
  const parent = text(syncData.parentIdentifier);
  const owner = text(attributes.owner);
  const concealed = placeOf(attributes) === CONCEALED_PLACE;
  if (CONCEALED_BY_PLACE.has(context.aliasName)) return { parent, view: { kind: 'thing', owner, concealed } };
  if (CONCEALED_BY_STASH.has(context.aliasName)) return { parent, view: { kind: 'thing', owner, concealed: false } };
  switch (context.aliasName) {
    case 'card': {
      const location = placeOf(attributes);
      return {
        parent,
        view: {
          kind: 'card',
          front: attributes.state === 0,
          owner,
          hand: location.startsWith(HAND_PREFIX) ? location.slice(HAND_PREFIX.length) : '',
        },
      };
    }
    case CHARACTER_ALIAS:
      return { parent, view: { kind: 'piece', owner, npc: attributes.isNpc === true, concealed } };
    case STASH_ALIAS:
      return { parent, view: { kind: 'stash' } };
    case 'text-note':
      return {
        parent,
        view: {
          kind: 'note',
          mode: text(attributes.disclosureMode),
          users: Array.isArray(attributes.disclosureUserIds)
            ? attributes.disclosureUserIds.filter((id): id is string => typeof id === 'string')
            : [],
          owner,
          concealed,
        },
      };
    case 'dice-symbol':
      return { parent, view: { kind: 'die', owner, concealed } };
    case 'chat':
      return {
        parent,
        view: {
          kind: 'chat',
          to: text(attributes.to).trim().split(/\s+/).filter(Boolean),
          from: text(attributes.from),
          originFrom: text(attributes.originFrom),
          secret: text(attributes.tag).split(/\s+/).includes('secret'),
        },
      };
    case 'chat-tab': {
      const always = context.identifier === SYSTEM_TAB;
      return {
        parent,
        view: {
          kind: 'tab',
          pl: always || Boolean(attributes.plCanView),
          guest: always || Boolean(attributes.guestCanView),
        },
      };
    }
    case 'data':
      return { parent, view: { kind: 'data', name: text(attributes.name) } };
    case CHAT_REACTION_ALIAS:
      return { parent, view: { kind: 'reaction', message: text(syncData.messageIdentifier) } };
    case 'scenario-text':
      return { parent, view: { kind: 'gmOnly' } };
    default:
      return { parent, view: null };
  }
};

/** The kinds whose view hint protocol 8 brought in (none was made before) or added concealed to. */
const NEW_HINTS: ReadonlySet<string> = new Set([
  ...CONCEALED_BY_PLACE,
  ...CONCEALED_BY_STASH,
  CHARACTER_ALIAS,
  STASH_ALIAS,
]);
const CONCEALED_HINTS: ReadonlySet<string> = new Set(['text-note', 'dice-symbol']);

/**
 * Whether a stored hint was made before protocol 8, so has to be made again from the contents: one
 * of the kinds that had none, or a note or die without concealed. Left as it is, something concealed
 * before then would reach everyone.
 */
export const outdated = (alias: string, view: View | null): boolean =>
  view === null ? NEW_HINTS.has(alias) : CONCEALED_HINTS.has(alias) && !('concealed' in view);

/**
 * What an object follows besides its parent, so that its view is decided again when that one's
 * changes: a reaction follows its message, and a card in a character's hand the character.
 */
export const followedBy = (view: View | null): string | null => {
  if (view?.kind === 'reaction') return view.message;
  if (view?.kind === 'card' && view.hand.startsWith(CHARACTER_HAND_MARK)) return view.hand.slice(1);
  return null;
};

/**
 * The user id of whoever keeps the cards in the hand: for a seat's hand, the user id it names, and
 * for a character's hand, the character's owner (nobody while the character has no owner or is not
 * here). Empty when the card is in no hand.
 */
export const keeperOf = (
  view: { hand: string },
  lookup: (identifier: string) => { view: View | null } | null
): string => {
  if (!view.hand.startsWith(CHARACTER_HAND_MARK)) return view.hand;
  const piece = lookup(view.hand.slice(1))?.view;
  return piece?.kind === 'piece' ? piece.owner : '';
};

/** Whose the object is, as far as concealing goes. Empty for nobody's, and for kinds without an owner. */
const ownerOf = (view: View | null): string => (view !== null && 'owner' in view ? view.owner : '');

/** Whether the object is concealed: by its own place, or by having a stash for its parent. */
const isConcealed = (view: View | null, parent: ViewEntry | null): boolean =>
  (view !== null && 'concealed' in view && view.concealed) || parent?.view?.kind === 'stash';

/**
 * Whether the object, or anything it is under, is concealed. What is under a parent not here yet
 * counts as not concealed by it.
 */
export const concealedOnPath = (identifier: string, lookup: Lookup): boolean => {
  let current = lookup(identifier);
  for (let depth = 0; current && depth < MAX_DEPTH; depth++) {
    const parent = current.parent ? lookup(current.parent) : null;
    if (isConcealed(current.view, parent)) return true;
    current = parent;
  }
  return false;
};

const isGameMaster = (viewer: Viewer) => viewer.role === 'gm';

/**
 * Whether the viewer sent the message. A roll result counts as sent by the one who rolled
 * (originFrom). A message with an empty sender is nobody's (a message without originFrom is not
 * matched with an empty user id).
 */
const sentBy = (view: { from: string; originFrom: string }, viewer: Viewer) =>
  viewer.userId !== '' && (view.from === viewer.userId || view.originFrom === viewer.userId);

/**
 * Whether the card's face can be seen. The GM always sees it (Axe's list for the GM shows the faces
 * of face-down cards too). A character's hand is seen by its keeper alone, so a user id that looks
 * like the hand's name sees nothing.
 */
const seesFace = (view: { front: boolean; owner: string; hand: string }, viewer: Viewer, lookup: Lookup) => {
  if (isGameMaster(viewer) || view.front || (view.owner !== '' && view.owner === viewer.userId)) return true;
  const keeper = keeperOf(view, lookup);
  return keeper !== '' && keeper === viewer.userId;
};

/** Disclosure (Axe's canViewDisclosable). The GM and the owner always see it. */
export const seesDisclosed = (view: { mode: string; users: string[]; owner: string }, viewer: Viewer) => {
  if (isGameMaster(viewer)) return true;
  if (view.owner !== '' && view.owner === viewer.userId) return true;
  if (view.mode === 'gm') return false;
  if (view.mode === 'selected') return view.users.includes(viewer.userId);
  return true;
};

/** The object's own view. */
const ownKind = (view: View | null, viewer: Viewer): ViewKind => {
  if (view?.kind === 'chat') {
    // A whisper is for its addressees and its sender only, and is kept from the GM too (Axe does not
    // show the GM whispers either).
    if (view.to.length > 0 && !view.to.includes(viewer.userId) && !sentBy(view, viewer)) {
      return 'hidden';
    }
    // A secret has its contents masked for all but the sender and the GM (the line itself is
    // delivered, and shows as "secret dice").
    return view.secret && !sentBy(view, viewer) && !isGameMaster(viewer) ? 'masked' : 'full';
  }
  if (view?.kind === 'die') {
    return view.owner !== '' && view.owner !== viewer.userId && !isGameMaster(viewer) ? 'masked' : 'full';
  }
  if (view?.kind === 'gmOnly') return isGameMaster(viewer) ? 'full' : 'hidden';
  return 'full';
};

/**
 * The data elements under a card that are not shown to those who cannot see its face: the face
 * picture, the name, the face text and the details. The back picture, the size, the text size and
 * colour, and the containers are shown (so that the back can be drawn).
 */
const hiddenUnderCard = (path: string[]) =>
  (path[0] === 'image' && path[1] === 'front') ||
  (path[0] === 'common' && (path[1] === 'name' || path[1] === 'text')) ||
  (path[0] === 'detail' && path.length > 1);

/**
 * The data elements under a die with an owner that are not shown to those who cannot see its
 * number: the name (Axe does not draw the label at all).
 */
const hiddenUnderDie = (path: string[]) => path[0] === 'common' && path[1] === 'name';

/**
 * What is masked under a note for those outside its disclosure. The title and the text are shown
 * with their characters turned to █ (the same form Axe draws), and the details are not shown.
 */
const kindUnderNote = (path: string[]): ViewKind =>
  path[0] === 'common' && (path[1] === 'title' || path[1] === 'text')
    ? 'masked'
    : path[0] === 'detail' && path.length > 1
      ? 'hidden'
      : 'full';

/** The order of how strongly each one hides. The later, the stronger. */
const STRICTNESS: readonly ViewKind[] = ['full', 'masked', 'shell', 'pending', 'hidden'];

/** Whether now shows more than then. */
export const looser = (now: ViewKind, then: ViewKind): boolean => STRICTNESS.indexOf(now) < STRICTNESS.indexOf(then);

/** Of two views, the one that hides more. */
const stricter = (a: ViewKind, b: ViewKind): ViewKind => (STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b);

/**
 * How the object is shown to the viewer. It follows the parents up and applies the rules of cards,
 * notes and tabs. What is not in the index (not stored yet) is full.
 *
 * When a parent has not come yet, it is pending. A child can come before its parent (loading a
 * room or copying something mixes up the order things are sent in), and taking it as full would
 * send out the face of a face-down card or a GM-only note before the rules were applied. Once the
 * parent comes, the views are compared again and it is handed over.
 *
 * Something concealed is shown whole to the GM and to whoever owns it or anything it is under (the
 * role does not count), and as a shell to the rest. What is under something concealed is not shown
 * to the rest at all. A stash itself is shown to all, since a switch a player presses puts things in
 * it. With concealment false, concealing is left out (to tell what else a write shows).
 */
export const viewKind = (identifier: string, viewer: Viewer, lookup: Lookup, concealment = true): ViewKind => {
  const entry = lookup(identifier);
  if (!entry) return 'full';
  let kind = ownKind(entry.view, viewer);
  if (entry.view?.kind === 'reaction') {
    // A reaction to a message not stored yet (or gone) waits until the message's view is settled.
    if (!lookup(entry.view.message)) return 'pending';
    const message = viewKind(entry.view.message, viewer, lookup, concealment);
    if (!delivered(message)) return message;
  }

  // Follows the parents up to those with rules, gathering the data elements' names on the way, and
  // whether anything on the way is concealed or owned by the viewer.
  const names = entry.view?.kind === 'data' ? [entry.view.name] : [];
  const owns = (view: View | null) => viewer.userId !== '' && ownerOf(view) === viewer.userId;
  let owned = owns(entry.view);
  let concealedSelf = false;
  let concealedAbove = false;
  let current = entry;
  for (let depth = 0; depth < MAX_DEPTH && kind !== 'hidden'; depth++) {
    if (!current.parent) break;
    const parent = lookup(current.parent);
    if (!parent) return stricter(kind, 'pending');
    const view = parent.view;
    if (isConcealed(current.view, parent)) {
      if (current === entry) concealedSelf = true;
      else concealedAbove = true;
    }
    owned ||= owns(view);
    // The path from the root, leaving out the root data element (whose name is the kind of object).
    const path = names.slice(0, -1).reverse();
    if (view?.kind === 'tab' && !(isGameMaster(viewer) || (viewer.role === 'guest' ? view.guest : view.pl))) {
      return 'hidden';
    }
    if (view?.kind === 'card' && !seesFace(view, viewer, lookup) && hiddenUnderCard(path)) return 'hidden';
    if (view?.kind === 'die' && ownKind(view, viewer) === 'masked' && hiddenUnderDie(path)) return 'hidden';
    if (view?.kind === 'note' && !seesDisclosed(view, viewer)) kind = stricter(kind, kindUnderNote(path));
    if (view?.kind === 'data') names.push(view.name);
    current = parent;
  }
  // The root (or where following stopped) is concealed by its own place alone.
  if (isConcealed(current.view, null)) {
    if (current === entry) concealedSelf = true;
    else concealedAbove = true;
  }
  if (!concealment || isGameMaster(viewer) || owned || !(concealedSelf || concealedAbove)) return kind;
  return stricter(kind, concealedAbove ? 'hidden' : 'shell');
};

/** Blacks out the characters, leaving spaces as they are (the same form Axe draws a masked note in). */
const blackOut = (value: unknown) => (typeof value === 'string' ? value.replace(/\S/g, '█') : value);

/** What is masked in a secret message. */
const SECRET_ATTRIBUTES = MASKED_CHAT_ATTRIBUTES;

/** Makes the masked form. What is masked differs with the kind. */
export const masked = (context: ObjectContext): ObjectContext => {
  switch (context.aliasName) {
    case 'chat':
      return withAttributes(
        { ...context, syncData: { ...context.syncData, value: '' } },
        Object.fromEntries(SECRET_ATTRIBUTES.map((field) => [field, '']))
      );
    case 'dice-symbol':
      return withAttributes(context, { face: '' });
    default:
      return withAttributes(
        { ...context, syncData: { ...context.syncData, value: blackOut(context.syncData.value) } },
        { currentValue: blackOut(attributesOf(context).currentValue) }
      );
  }
};

/**
 * When someone who received the masked form writes it back, puts just the masked parts back to the
 * stored contents. Otherwise the real contents would be overwritten with the masked ones.
 */
export const unmasked = (incoming: ObjectContext, stored: ObjectContext): ObjectContext => {
  const kept = attributesOf(stored);
  switch (incoming.aliasName) {
    case 'chat':
      return withAttributes(
        { ...incoming, syncData: { ...incoming.syncData, value: stored.syncData.value } },
        Object.fromEntries(SECRET_ATTRIBUTES.map((field) => [field, kept[field]]))
      );
    case 'dice-symbol':
      return withAttributes(incoming, { face: kept.face });
    default:
      return withAttributes(
        { ...incoming, syncData: { ...incoming.syncData, value: stored.syncData.value } },
        { currentValue: kept.currentValue }
      );
  }
};

/**
 * The fractional part of the masked form's version. Kept lower than the real one, so that once it
 * comes into view the real version shows as newer and a catalog trade fetches it again (at the same
 * version, it would stay masked even after reconnecting).
 */
export const maskedMinor = (minorVersion: number): number => (minorVersion > 0 ? minorVersion / 2 : -0.5);

/** The fields of syncData a shell keeps: where it sits and its place in the order. */
const SHELL_FIELDS = ['parentIdentifier', 'majorIndex', 'minorIndex'];

/**
 * The shell of something concealed: only where it sits and the name of its place, so that a switch
 * pressed by someone who holds the shell can still find it and bring it back. The value is empty,
 * and of the attributes only location is left, with the place's name and nothing of the position.
 */
export const shell = (context: ObjectContext): ObjectContext => {
  const location = attributesOf(context).location as { name?: unknown } | undefined;
  return {
    ...context,
    syncData: {
      ...Object.fromEntries(
        SHELL_FIELDS.filter((field) => field in context.syncData).map((field) => [field, context.syncData[field]])
      ),
      value: '',
      attributes: location === undefined ? {} : { location: { name: location.name, x: 0, y: 0 } },
    },
  };
};

/**
 * When someone who received the shell writes it back, keeps the stored contents and takes from it
 * only the name of the place and the parent: all a shell can change is whether it is concealed.
 * What it sends without a parent goes to the root, as a shell of something at the root has none.
 */
export const unshelled = (incoming: ObjectContext, stored: ObjectContext): ObjectContext => {
  const kept = attributesOf(stored);
  const sent = (attributesOf(incoming).location as { name?: unknown } | undefined)?.name;
  const rest = Object.fromEntries(Object.entries(stored.syncData).filter(([field]) => field !== 'parentIdentifier'));
  const parent = incoming.syncData.parentIdentifier;
  return {
    ...incoming,
    syncData: {
      ...rest,
      ...(parent === undefined ? {} : { parentIdentifier: parent }),
      attributes: {
        ...kept,
        location: { ...(kept.location as object), name: typeof sent === 'string' ? sent : placeOf(kept) },
      },
    },
  };
};

/**
 * The form shown to the viewer, or null when it is not shown. The masked form and the shell get a
 * version lower than the real one.
 */
export const viewFor = (context: ObjectContext, kind: ViewKind): ObjectContext | null => {
  if (!delivered(kind)) return null;
  if (kind === 'full') return context;
  const form = kind === 'masked' ? masked(context) : shell(context);
  return { ...form, minorVersion: maskedMinor(context.minorVersion) };
};
