import { safeParse } from 'valibot';
import type { InferOutput } from 'valibot';

import {
  ACCOUNT_USER_ID_PREFIX,
  ASSET_OWNER_ALIAS,
  ASSET_OWNER_PREFIX,
  AUTHORITY_ONLY_EVENTS,
  AUTHORITY_PEER_ID,
  AuthorityEvent,
  CARD_STACK_ALIAS,
  CATALOG_BATCH,
  CHAT_MESSAGE_ALIAS,
  CHAT_REACTION_ALIAS,
  CHAT_TAB_ALIAS,
  CHAT_TAB_LIST_IDENTIFIER,
  CLOSE_CODE,
  CONFIG_IDENTIFIER,
  DICE_BOT_SENDER,
  MAX_MEMBERS,
  MAX_ROLL_ALIKE,
  MAX_ROLLS_PER_WINDOW,
  MAX_VERSION_STEP,
  PEER_CURSOR_ALIAS,
  PROTOCOL_VERSION,
  SERVER_ROLL_FIELD,
  SyncEvent,
  judgeUpdate,
} from '../../../contracts/protocol.js';
import type {
  AssetUploadPolicy,
  ErrorCode,
  EventContext,
  ObjectContext,
  PeerRole,
  RoleRejectReason,
  RollRejectReason,
  ServerMessage,
  RoomStorageStatus,
} from '../../../contracts/protocol.js';
import { ASSET_TOKEN_SECONDS, INVITE_SECONDS, readToken, signToken } from '../auth/tokens.js';
import {
  deletesRecord,
  isRecordKind,
  ownerNamedIn,
  playerMayWriteRecord,
  takesRecordIdentifier,
} from './asset-records.js';
import { SharedFaces, rollLine } from '../dice/roll.js';
import type { Rolled } from '../dice/roll.js';
import { BanList, barredBy } from '../moderation/bans.js';
import { decodeFrame, encodeFrame } from './codec.js';
import { UPLOADER_ROLES, seatedAs } from './host.js';
import type { RoomHost, RoomStore, Seat } from './host.js';
import {
  FLUSH_DELAY_MS,
  FLUSH_TALLY_MS,
  HANDED_BACK_MS,
  HELLO_TIMEOUT_MS,
  IDLE_MS,
  KEEP_FROM_DELETING_MS,
  MAX_EVENTS_PER_WINDOW,
  MAX_FRAMES_PER_WINDOW,
  MAX_OBJECTS,
  MAX_OWN_ROLE_CHANGES_PER_WINDOW,
  MAX_PENDING_ROLLS,
  MAX_SOCKETS,
  MAX_WAITING_FRAMES,
  OCCUPIED_CHECK_MS,
  RATE_WINDOW_MS,
  TOKEN_GRACE_MS,
} from './limits.js';
import {
  catalogSchema,
  clientMessageSchema,
  deleteSchema,
  forgetSchema,
  helloSchema,
  objectContextSchema,
  requestSchema,
  roleRequestSchema,
  rollRequestSchema,
} from './messages.js';
import type { StoredEntry } from './object-index.js';
import { attributesOf, withAttributes } from './objects.js';
import { verifyPassword } from './password.js';
import {
  GAME_MASTER_KINDS,
  ROLLED_ATTRIBUTES,
  ROLLED_GM_ATTRIBUTES,
  ROLLED_PLACE,
  fitsIndex,
  fromAuthority,
  holdsPlayLimits,
  indexFraction,
  isDisclosureOf,
  isHello,
  isReservedUserId,
  isSamePerson,
  keepPlayLimits,
  mayChangeView,
  mayClaimPeerId,
  mayRehold,
  mayRemovePiece,
  memberOf,
  movesTab,
  neutralRollAttributes,
  notLongAgo,
  onlyTakesStamps,
  ownsReaction,
  playLimitsOf,
  reactorOf,
  stampsWithin,
} from './rules.js';
import type { PlayLimits } from './rules.js';
import {
  MAX_DEPTH,
  concealedOnPath,
  delivered,
  describe,
  keeperOf,
  looser,
  maskedMinor,
  unmasked,
  unshelled,
  viewFor,
  viewKind,
} from './visibility.js';
import type { Lookup, ViewKind, Viewer } from './visibility.js';

type Reply = (eventName: string, data: unknown) => void;

/** What the deck check reads of an index row: what the object is, where it sits and how it is seen. */
type DeckRow = Pick<StoredEntry, 'alias' | 'parent' | 'view'>;

/** Adds one event to the bundle for one receiver. */
type Push<C> = (conn: C, event: EventContext) => void;

/** Tells whoever asked that the result line asked for under `identifier` was not rolled, and why. */
const rollRejected = (identifier: string, reason: RollRejectReason): EventContext =>
  fromAuthority(AuthorityEvent.ROLL_REJECTED, { identifier, reason });

/**
 * The identifiers of the result lines a roll request that cannot be read asks for, as far as they
 * can be read: that of its own line, and those of the first MAX_ROLL_ALIKE lines of its alike.
 */
const askedIdentifiers = (data: unknown): string[] => {
  const request = data as { message?: unknown; alike?: unknown } | null;
  const alike = request?.alike;
  const others: unknown[] = Array.isArray(alike) ? alike.slice(0, MAX_ROLL_ALIKE) : [];
  return [request?.message, ...others.map((line) => (line as { message?: unknown } | null)?.message)]
    .map((message) => (message as { identifier?: unknown } | null | undefined)?.identifier)
    .filter((identifier): identifier is string => typeof identifier === 'string');
};

/**
 * Relay and sync for one room. It reads what comes in on the connections of those in the room,
 * applies it to the room's state, and sends it out to those who may see it, in the form they may
 * see.
 *
 * To the clients it looks like a special peer that holds everything (AUTHORITY_PEER_ID). Catalogs
 * are traded with this peer alone, and UPDATE and DELETE are put through LWW here before they are
 * sent out.
 *
 * The connections, seats, the room's row, roles and the store belong to RoomHost. So that it works
 * the same on every room server (Cloudflare's Durable Object, the room's owner on Vercel), this
 * runs synchronously, within one flow of one room. No await comes between checking and writing.
 * Only what does no harm when lost is kept in memory (the counts for sending too much, how many
 * rolls are waiting, and what may not be deleted for a while).
 */
export class RoomEngine<C extends object> {
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** How many written changes are not logged yet, and when counting began. */
  private flushTally = { count: 0, since: 0 };
  /** Rolls go in the order they were asked for. It waits only when a system is loaded the first time. */
  private rollQueue: Promise<void> = Promise.resolve();
  /** The frames, events and dice each connection has sent: when the window began, and the counts since. */
  private readonly rates = new WeakMap<
    C,
    { start: number; count: number; events: number; rolls: number; ownRoles: number }
  >();
  /** The connections reported as dropped. */
  private readonly gone = new WeakSet<C>();
  /** The connections refused and closed. One refused before its hello has no seat, so it is remembered here. */
  private readonly refused = new WeakSet<C>();
  /** When a connection before its hello was taken in. One with no time here counts as having waited too long. */
  private readonly connectedAt = new WeakMap<C, number>();
  /**
   * When a frame, or a ping passed on from another instance, last came on each connection. Lost when
   * the room sleeps, as a seat's hello and the pings answered without the room still tell of it.
   */
  private readonly heardAt = new WeakMap<C, number>();
  /**
   * The connections whose hello waits for the operator's bans to be read, and the frames that came
   * on each meanwhile. Those are taken in after the hello, in the order they came.
   */
  private readonly waiting = new WeakMap<C, (ArrayBuffer | Uint8Array)[]>();
  /** How many dice are waiting to be rolled. */
  private pendingRolls = 0;
  private storage: RoomStorageStatus = { state: 'saved', savedAt: null };
  private flushing = 0;
  /**
   * For each user id, what a catalog had taken back while it waited for its parent. Even the one who
   * wrote it no longer has it, so it is handed over once the parent comes and it can be seen. A
   * reconnected seat is the same person, so this is kept by user id, not by connection.
   */
  private withdrawnPending = new Map<string, Set<string>>();
  /** For each seat, what it was kept from deleting along with the descendants, and until when that lasts. */
  private keptFromDeleting = new Map<string, { ids: Set<string>; until: number }>();
  /**
   * Waits for the last of what is kept from deleting to be let go. A timer waiting keeps the room
   * from hibernating, which would lose what is kept between the steps a seat paces its deletes in.
   */
  private keepTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * For each seat, what was handed back to it as it stands, and until when that is minded. A deletion
   * of one that goes through is told back to the seat, which may have made it again on taking it
   * back after sending the deletion.
   */
  private handedBack = new Map<string, { ids: Set<string>; until: number }>();
  /**
   * For each seat, what it was told had gone on deleting it. One the seat then makes again, as on
   * loading a room or undoing, is handed to it once more: it made it before the word came, however
   * long the load in between. It lasts until then, or until the seat leaves.
   */
  private toldGone = new Map<string, Set<string>>();
  /**
   * Who wrote what waits for its parent. It is handed to the one who sends the parent once the
   * parent comes, unless that one wrote it: a line said into a tab while it was deleted reaches the
   * one who brings the tab back only so.
   */
  private pendingWriters = new Map<string, string>();

  /** The room settings in Config, read when first needed and again each time Config is written. */
  private limits: PlayLimits | null = null;

  constructor(private readonly host: RoomHost<C>) {}

  private get playLimits(): PlayLimits {
    this.limits ??= playLimitsOf(this.store.get(CONFIG_IDENTIFIER));
    return this.limits;
  }

  private get store(): RoomStore {
    return this.host.store();
  }

  /**
   * Accepts a connection. Even when there is no room or it is full, the connection is accepted, then
   * sent the reason and closed. Refused over HTTP before it is accepted, the browser cannot read the
   * reason and learns only that it did not connect.
   */
  accept(conn: C): void {
    const missing = this.host.wiping() || !this.host.room();
    if (!missing) this.closeSilentSockets(conn);
    const full =
      !missing &&
      this.host.connections().filter((other) => other !== conn && !this.gone.has(other) && !this.refused.has(other))
        .length >= MAX_SOCKETS;
    if (missing) this.refuse(conn, 'room-not-found');
    else if (full) this.refuse(conn, 'room-full');
    else this.connectedAt.set(conn, Date.now());
  }

  /**
   * The room has been deleted, so sends room-deleted to those in it and then closes them. They are
   * not treated as having left (there is nobody left to tell, and no room left to write it in).
   */
  closeAll(): void {
    for (const conn of this.host.connections()) {
      if (this.gone.has(conn) || this.refused.has(conn)) continue;
      this.refused.add(conn);
      const seat = this.host.seatOf(conn);
      if (seat) this.host.setSeat(conn, { ...seat, closed: true });
      this.post(conn, { type: 'error', code: 'room-deleted', protocolVersion: PROTOCOL_VERSION });
      this.host.close(conn, CLOSE_CODE, 'room-deleted');
    }
  }

  /**
   * Deletes the cursors of those not in the room, and has those who hold them delete them too. It
   * cleans up after the room server has gone down.
   */
  dropStrayCursors(): void {
    this.dropCursors(this.removeStrayCursors());
  }

  private noteHandedBack(peerId: string, identifier: string): void {
    const handed = this.handedBackTo(peerId) ?? { ids: new Set<string>(), until: 0 };
    handed.ids.add(identifier);
    handed.until = Date.now() + HANDED_BACK_MS;
    this.handedBack.set(peerId, handed);
  }

  /** What was handed back to the seat, while it is still minded. */
  private handedBackTo(peerId: string): { ids: Set<string>; until: number } | undefined {
    const handed = this.handedBack.get(peerId);
    if (handed && handed.until <= Date.now()) this.handedBack.delete(peerId);
    return this.handedBack.get(peerId);
  }

  /** Minds that the seat was told this had gone. */
  private noteToldGone(peerId: string, identifier: string): void {
    const told = this.toldGone.get(peerId);
    if (told) told.add(identifier);
    else this.toldGone.set(peerId, new Set([identifier]));
  }

  /** Whether the seat makes again what it was told had gone, which is then handed to it once more. */
  private madeAgain(peerId: string, identifier: string): boolean {
    return this.toldGone.get(peerId)?.delete(identifier) ?? false;
  }

  /** Keeps the room awake until the last of what is kept from deleting is let go. */
  private keepAwake(): void {
    if (this.keepTimer !== null) clearTimeout(this.keepTimer);
    this.keepTimer = null;
    const untils = [...this.keptFromDeleting.values()].map((kept) => kept.until);
    if (untils.length === 0) return;
    this.keepTimer = setTimeout(this.letKeepGo, Math.max(0, Math.max(...untils) - Date.now()));
  }

  /** Lets go of what is kept from deleting once its time is up, staying awake for the rest. */
  private readonly letKeepGo = (): void => {
    this.keepTimer = null;
    const now = Date.now();
    for (const [peerId, kept] of this.keptFromDeleting) {
      if (kept.until <= now) this.keptFromDeleting.delete(peerId);
    }
    this.keepAwake();
  };

  /** Stops writing changes in batches. It is for when the room is deleted. */
  stopFlushing(): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  /**
   * Closes the seats the operator's ban covers, with banned, which Axe does not reconnect on: a
   * banned person cannot get a new token, and a banned sender cannot connect again. Returns how many
   * it closed.
   */
  expel(barred: (seat: Seat) => boolean): number {
    const seats = this.seats().filter(({ seat }) => barred(seat));
    for (const { conn } of seats) this.refuse(conn, 'banned');
    return seats.length;
  }

  /**
   * Whether someone putting an asset still has a role in this room that may put one (GM or player).
   * The asset PUT asks it. A token lasts 15 minutes, so it is refused if the room has gone or the
   * seat has been made a guest in that time.
   */
  canUpload(userId: string): 'ok' | 'room-not-found' | 'not-a-player' {
    if (this.host.wiping() || !this.host.room()) return 'room-not-found';
    // Only while seated. Someone who has left cannot put one, even with a token still left.
    return this.seatedAs(userId, UPLOADER_ROLES) ? 'ok' : 'not-a-player';
  }

  /**
   * Whether someone taking an asset out of this room may: its GM now, or a player seated now whom the
   * room's record names as the one who added it. The asset DELETE asks it, for the role in a token may
   * be 15 minutes old.
   */
  canDiscard(userId: string, assetId: string): 'ok' | 'room-not-found' | 'not-game-master' {
    if (this.host.wiping() || !this.host.room()) return 'room-not-found';
    if (this.seatedAs(userId, ['gm'])) return 'ok';
    return this.seatedAs(userId, UPLOADER_ROLES) && this.addedBy(assetId) === userId ? 'ok' : 'not-game-master';
  }

  /** Whom the room's record says added the asset, or null when it has none or it names nobody. */
  private addedBy(assetId: string): string | null {
    const record = this.store.get(`${ASSET_OWNER_PREFIX}${assetId}`);
    return record?.aliasName === ASSET_OWNER_ALIAS ? ownerNamedIn(record) : null;
  }

  /** Whether that account is seated in the room now, with one of the roles. */
  private seatedAs(userId: string, roles: readonly PeerRole[]): boolean {
    return this.seats().some(({ seat }) => seatedAs(seat, userId, roles));
  }

  /**
   * Closes the connections that have gone past HELLO_TIMEOUT_MS without sending a hello. Left open,
   * connections that never send a hello could fill the room.
   */
  private closeSilentSockets(except: C): void {
    const now = Date.now();
    for (const conn of this.host.connections()) {
      if (conn === except || this.host.seatOf(conn) || this.gone.has(conn) || this.refused.has(conn)) continue;
      const at = this.connectedAt.get(conn);
      if (at === undefined || now - at > HELLO_TIMEOUT_MS) this.refuse(conn, 'hello-required');
    }
  }

  /**
   * Removes the seats left alone for more than IDLE_MS, and those whose access token ran out more
   * than TOKEN_GRACE_MS ago with no new token since. The first is so that a page left open does not
   * keep the room and its connection going; the second, so that someone who logged out or deleted
   * their account does not stay connected and keep watching. A seat that is both goes as idle, which
   * Axe does not reconnect on its own.
   */
  expireSeats(): void {
    const now = Date.now();
    for (const { conn, seat } of this.seats()) {
      if (now > seat.activeAt + IDLE_MS) {
        this.refuse(conn, 'idle');
      } else if (seat.expiresAt !== undefined && now > seat.expiresAt + TOKEN_GRACE_MS) {
        this.refuse(conn, 'unauthorized');
      }
    }
  }

  /**
   * Counts a ping a socket on another instance sent on to this one, as any frame is counted; over
   * the limit, the connection is closed as for any frame. Answers whether the ping is to be answered.
   */
  takeRelayedPing(conn: C): boolean {
    if (this.refused.has(conn)) return false;
    this.heardAt.set(conn, Date.now());
    if (this.withinRate(conn)) return true;
    this.refuse(conn, 'too-many-messages');
    return false;
  }

  /** Takes in what came on a connection. */
  receive(conn: C, message: string | ArrayBuffer | Uint8Array): void {
    // The room server answers PING itself, so text that reaches here is of no use. Dropped silently,
    // it could keep waking the room without being counted, so it is refused and closed.
    if (typeof message === 'string') return this.refuse(conn, 'bad-message');
    this.heardAt.set(conn, Date.now());
    this.expireSeats();
    const seat = this.host.seatOf(conn);
    if (seat?.closed || this.refused.has(conn)) return;
    const waiting = this.waiting.get(conn);
    if (waiting) {
      // Axe sends nothing more until it is let in, so only a few may wait behind the hello.
      if (waiting.length >= MAX_WAITING_FRAMES) return this.refuse(conn, 'too-many-messages');
      waiting.push(message);
      return;
    }
    // Nothing that comes while the room is being deleted is taken in (no seat is made, and no token
    // is handed out again).
    if (this.host.wiping()) return this.refuse(conn, seat ? 'room-deleted' : 'room-not-found');
    if (!this.withinRate(conn)) return this.refuse(conn, 'too-many-messages');

    let decoded: unknown;
    try {
      decoded = decodeFrame(message);
    } catch {
      return this.refuse(conn, 'bad-message');
    }
    if (!seat) return this.greet(conn, decoded);

    const parsed = safeParse(clientMessageSchema, decoded);
    if (!parsed.success) return this.refuse(conn, 'bad-message');
    const received = parsed.output;
    if (received.type === 'send') {
      if (!this.withinEvents(conn, received.events.length)) return this.refuse(conn, 'too-many-messages');
      this.relay(conn, seat, received.to ?? undefined, received.events);
    } else if (received.type === 'time') {
      this.post(conn, { type: 'time', serverTime: Date.now() });
    } else if (received.type === 'invite') {
      this.invite(conn, seat, received.role);
    } else if (received.type === 'auth') {
      this.renew(conn, seat, received.accessToken);
    } else if (received.type === 'asset-token') {
      this.post(conn, {
        type: 'asset-token',
        ...this.assetTokenFor(seat, 'expiresAt'),
        role: seat.role,
        ...this.keptRoleOf(seat),
      });
    } else if (received.type === 'active') {
      this.host.setSeat(conn, { ...seat, activeAt: Date.now() });
    } else if (received.type === 'seen') {
      this.post(conn, {
        type: 'seen',
        serverTime: Date.now(),
        members: this.seats(conn).map((other) => ({ peerId: other.seat.peerId, heardAt: this.lastHeard(other) })),
      });
    }
    // A hello after coming in does nothing.
  }

  // ---- Coming in and leaving ----

  private greet(conn: C, decoded: unknown): void {
    if (!isHello(decoded)) return this.refuse(conn, 'hello-required');
    if (decoded.protocolVersion !== PROTOCOL_VERSION) return this.refuse(conn, 'protocol-mismatch');
    const parsed = safeParse(helloSchema, decoded);
    if (!parsed.success) return this.refuse(conn, 'bad-message');
    const hello = parsed.output;

    const bans = this.host.bans();
    if (bans instanceof BanList) {
      this.admit(conn, hello, bans);
      return;
    }
    // The bans are read afresh for each hello, so that someone banned a moment ago, on whatever
    // instance, is not let in on bans read a while before, even with an access token still good.
    this.waiting.set(conn, []);
    this.host.defer(
      bans.then((read) => {
        const frames = this.waiting.get(conn) as (ArrayBuffer | Uint8Array)[];
        this.waiting.delete(conn);
        // It may have gone or been refused meanwhile.
        if (this.gone.has(conn) || this.refused.has(conn)) return;
        this.admit(conn, hello, read);
        this.checkAgain(conn);
        for (const frame of frames) this.receive(conn, frame);
      })
    );
  }

  /**
   * Checks a seat just let in against the bans once more, once the room list has been told it is in.
   * A ban made while the hello waited is not in the bans it was let in on, and closing the seats a
   * ban covers goes by the room list (only the rooms with someone in them). Read again after the list
   * has been told, the bans have it, or else the list had the room by the time the ban closed seats.
   */
  private checkAgain(conn: C): void {
    if (!this.host.seatOf(conn)) return;
    this.host.defer(
      this.host
        .listed()
        .then(() => this.host.bans())
        .then((bans) => {
          const seat = this.host.seatOf(conn);
          // A seat closed meanwhile (refused, replaced, the room deleted) is marked refused.
          if (!seat || this.refused.has(conn) || this.gone.has(conn)) return;
          if (barredBy(bans)(seat)) this.refuse(conn, 'banned');
        })
    );
  }

  /**
   * Lets a hello in, or refuses it, against the bans as they stand. The operator's bans are refused
   * as banned, so that Axe says why and does not try again.
   */
  private admit(conn: C, hello: InferOutput<typeof helloSchema>, bans: BanList): void {
    // A banned sender is turned away before anything about the room is checked (such as its password).
    const address = this.host.addressOf(conn);
    if (address !== undefined && bans.addressBan(address)) return this.refuse(conn, 'banned');

    const room = this.host.room();
    if (!room) return this.refuse(conn, 'room-not-found');
    if (room.password && !verifyPassword(hello.password ?? '', room.password)) {
      return this.refuse(conn, 'wrong-password');
    }
    // A page left alone that reconnects on its own (as on Vercel's rotate) keeps counting from when it
    // was last used, rather than starting afresh.
    const idleMs = hello.idleMs ?? 0;
    if (idleMs >= IDLE_MS) return this.refuse(conn, 'idle');

    // Not logged in, it is a guest. Logged in, the userId must be that of the one the token is for.
    const seat: Seat = {
      peerId: hello.peerId,
      userId: hello.userId,
      roomKey: room.roomKey,
      role: 'guest',
      account: false,
      ...(address === undefined ? {} : { address }),
      joinedAt: Date.now(),
      activeAt: Date.now() - idleMs,
    };
    if (
      !hello.accessToken &&
      (hello.userId.startsWith(ACCOUNT_USER_ID_PREFIX) || this.host.roles.roleOf(hello.userId) !== null)
    ) {
      // A logged-in person's user id may not be claimed without a token (it would show what that
      // person can see). There are accounts of the older shape, without the prefix, so accounts that
      // have been in this room are checked too.
      return this.refuse(conn, 'unauthorized');
    }
    // The names used as the sender of messages (the dice bot and others) may not be claimed. Such a
    // seat would be taken for the sender of the messages the server rolled, and see secrets and
    // whispers. Nor may one that looks like a character's hand, which would see the cards in it.
    if (isReservedUserId(hello.userId)) return this.refuse(conn, 'bad-message');
    // Nobody may claim someone else's peer id. If they could, they could take the seat while that
    // person was away and lock them out when they came back.
    if (!mayClaimPeerId(hello.userId, hello.peerId)) return this.refuse(conn, 'bad-message');
    if (hello.accessToken) {
      const secret = this.host.sessionSecret();
      const claims = secret ? readToken(hello.accessToken, 'access', secret) : null;
      if (!secret || !claims || claims.uid !== hello.userId) return this.refuse(conn, 'unauthorized');
      if (bans.accountBan(claims.sub)) return this.refuse(conn, 'banned');
      const { role, known } = this.roleOf(hello.userId, hello.invite ?? null, room.roomKey, secret);
      // Someone who stepped out to watch comes in watching, keeping their role to come back to.
      seat.role = known && this.host.roles.isWatching(hello.userId) ? 'guest' : role;
      seat.keptRole = role;
      seat.account = true;
      seat.accountKey = claims.sub;
      seat.expiresAt = claims.exp * 1000;
      // The role is remembered only when the seat is taken. The invite of someone refused still works
      // the next time they come in.
      if (this.seat(conn, seat) && !known) {
        this.host.roles.add(hello.userId, role);
      }
      return;
    }
    this.seat(conn, seat);
  }

  /**
   * The role of someone logged in: the role they had if they have been in before, the invite's role
   * on a first visit, and player when there is no invite or it is not for this room. known says
   * whether they have been in before.
   * A GM invite counts as none when whoever gave it is no longer GM. An invite given earlier by
   * someone who has since been removed as GM may not add GMs. The seat row of someone who deleted
   * their account stays in the room, so their invite still works as a GM's.
   */
  private roleOf(
    userId: string,
    invite: string | null,
    roomKey: string,
    secret: string
  ): { role: PeerRole; known: boolean } {
    const known = this.host.roles.roleOf(userId);
    if (known) return { role: known, known: true };
    const invited = invite ? readToken(invite, 'invite', secret) : null;
    if (invited?.room !== roomKey) return { role: 'pl', known: false };
    if (invited.role === 'gm' && invited.by !== undefined && this.host.roles.roleOf(invited.by) !== 'gm') {
      return { role: 'pl', known: false };
    }
    return { role: invited.role, known: false };
  }

  /**
   * A token to read and write this room's assets, and when it runs out (Unix milliseconds). The time
   * comes back under the name in expiresAt (welcome and asset-token name it differently). The role
   * goes in the token, so that only the GM and players can put assets.
   */
  /**
   * How assets are put. A room server that takes them with a PUT alone (the Cloudflare version)
   * leaves it out of welcome.
   */
  private uploadPolicy(): { assetUpload?: AssetUploadPolicy } {
    const policy = this.host.assetUploadPolicy();
    return policy ? { assetUpload: policy } : {};
  }

  private assetTokenFor<K extends string>(seat: Seat, expiresAt: K): { assetToken: string } & Record<K, number> {
    const secret = this.host.sessionSecret();
    // On a room server running without login, the asset routes take no token either, so it is left
    // empty.
    if (!secret) return { assetToken: '', [expiresAt]: 0 } as { assetToken: string } & Record<K, number>;
    // The account goes in too, so that the asset routes turn a banned account away at once.
    const assetToken = signToken<'asset'>(
      {
        aud: 'asset',
        room: seat.roomKey,
        role: seat.role,
        uid: seat.userId,
        ...(seat.accountKey === undefined ? {} : { sub: seat.accountKey }),
      },
      ASSET_TOKEN_SECONDS,
      secret
    );
    return { assetToken, [expiresAt]: Date.now() + ASSET_TOKEN_SECONDS * 1000 } as {
      assetToken: string;
    } & Record<K, number>;
  }

  /**
   * Makes an invite when a GM asks for one. For someone who is not GM, or on a room server running
   * without login, it answers with a null invite.
   */
  private invite(conn: C, seat: Seat, role: PeerRole): void {
    const secret = this.host.sessionSecret();
    if (seat.role !== 'gm' || !secret) {
      this.post(conn, { type: 'invite', role, invite: null, expiresAt: null });
      return;
    }
    const invite = signToken<'invite'>(
      { aud: 'invite', room: seat.roomKey, role, by: seat.userId },
      INVITE_SECONDS,
      secret
    );
    this.post(conn, {
      type: 'invite',
      role,
      invite,
      expiresAt: Date.now() + INVITE_SECONDS * 1000,
    });
  }

  /**
   * Takes a new access token while the connection stays open. When it is the same person's, the
   * seat's expiry is pushed back, and so is the check that would have come for the old one; otherwise
   * the seat is removed. A guest's seat has no expiry, so taking one does nothing.
   */
  private renew(conn: C, seat: Seat, accessToken: string): void {
    if (!seat.account) return;
    const claims = readToken(accessToken, 'access', this.host.sessionSecret() ?? '');
    if (!claims || claims.uid !== seat.userId) return this.refuse(conn, 'unauthorized');
    this.host.setSeat(conn, { ...seat, expiresAt: claims.exp * 1000 });
    this.host.recheckAt(this.nextCheckAt());
  }

  /** Seats a connection. True when it is seated, false when it is refused. */
  private seat(conn: C, seat: Seat): boolean {
    let others = this.seats(conn);
    let previous = others.find((other) => other.seat.peerId === seat.peerId);
    if (previous && !isSamePerson(previous.seat, seat)) {
      // One claiming someone else's peer id is not let in. Let in, it could push that person out and
      // take their place. But when a guest got a logged-in person's peer id first, the guest is the
      // one removed. A peer id is made from the user id, so only the logged-in person can have their
      // peer id.
      if (previous.seat.account || !seat.account) {
        this.refuse(conn, 'bad-message');
        return false;
      }
      this.refuse(previous.conn, 'bad-message');
      others = this.seats(conn);
      previous = undefined;
    }
    if (seat.account) {
      // A guest that claimed the logged-in person's user id without a token is removed. The view
      // follows the user id, so if the guest stayed, that person's hand and whispers would reach it
      // too.
      for (const other of others) {
        if (!other.seat.account && other.seat.userId === seat.userId) {
          this.refuse(other.conn, 'unauthorized');
        }
      }
      others = this.seats(conn);
      previous = others.find((other) => other.seat.peerId === seat.peerId);
    }
    if (!previous && others.length >= MAX_MEMBERS) {
      this.refuse(conn, 'room-full');
      return false;
    }
    if (previous) {
      // The same person has reconnected. The old connection is one already cut that still lingers.
      // Its cursor is kept: the same page comes back with it as it was, as on a server asking the
      // seat back on another link, and others would see it go and come back. A reloaded page's
      // cursor has another identifier, and the old one goes once it writes that (see update).
      this.refuse(previous.conn, 'replaced');
    }

    this.host.setSeat(conn, seat);
    // Cursors still left by those whose leaving never came through because the room server went
    // down are cleaned up here.
    this.dropCursors(this.removeStrayCursors(), conn);
    this.post(conn, {
      type: 'welcome',
      protocolVersion: PROTOCOL_VERSION,
      peerId: seat.peerId,
      authorityPeerId: AUTHORITY_PEER_ID,
      role: seat.role,
      ...this.keptRoleOf(seat),
      members: others.filter((other) => other !== previous).map((other) => memberOf(other.seat)),
      serverTime: Date.now(),
      ...this.assetTokenFor(seat, 'assetTokenExpiresAt'),
      ...this.uploadPolicy(),
      storage: this.storage,
    });
    this.post(conn, { type: 'data', from: AUTHORITY_PEER_ID, events: this.catalogEvents(seat) });
    // While someone is in, the room is checked on rather than deleted.
    this.host.occupied(this.nextCheckAt());
    if (previous) return true;
    this.broadcast(conn, { type: 'join', member: memberOf(seat) });
    this.host.lobbyChanged(seat.roomKey);
    this.host.record('join', seat.role, this.seats().length);
    return true;
  }

  /**
   * When the next check comes. Usually it is every OCCUPIED_CHECK_MS. When a logged-in seat's token
   * runs out sooner, it also looks at about TOKEN_GRACE_MS after the token runs out, and when a seat
   * would be left alone for IDLE_MS sooner, just after that. This is so that such seats are removed
   * even in a room where nobody sends anything.
   */
  nextCheckAt(): number {
    const expiries = this.seats().flatMap(({ seat }) => [
      seat.activeAt + IDLE_MS + 1000,
      ...(seat.expiresAt === undefined ? [] : [seat.expiresAt + TOKEN_GRACE_MS + 1000]),
    ]);
    return Math.min(Date.now() + OCCUPIED_CHECK_MS, ...expiries);
  }

  /** Deletes the cursors of those not in the room. Returns the identifiers deleted. */
  private removeStrayCursors(): string[] {
    const here = new Set(this.seats().map(({ seat }) => seat.peerId));
    return this.store
      .owners()
      .filter((owner) => !here.has(owner))
      .flatMap((owner) => this.store.removeOwnedBy(owner));
  }

  /** Has those who hold the deleted cursors delete them. exclude (someone who has just come in) holds none. */
  private dropCursors(identifiers: string[], exclude?: C): void {
    if (identifiers.length === 0) return;
    this.scheduleFlush(exclude);
    const events = identifiers.map((identifier) =>
      fromAuthority(SyncEvent.DELETE, { aliasName: PEER_CURSOR_ALIAS, identifier })
    );
    this.broadcast(exclude, { type: 'data', from: AUTHORITY_PEER_ID, events });
  }

  closed(conn: C): void {
    if (this.gone.has(conn)) return;
    this.gone.add(conn);
    const seat = this.host.seatOf(conn);
    if (seat && !seat.closed) this.leave(seat);
  }

  /** The seat has left. Deletes what was kept only while it was there, and tells the others. */
  private leave(seat: Seat): void {
    this.handedBack.delete(seat.peerId);
    this.toldGone.delete(seat.peerId);
    if (this.store.removeOwnedBy(seat.peerId).length > 0) this.scheduleFlush();
    this.broadcast(undefined, { type: 'leave', peerId: seat.peerId });
    if (this.seats().length === 0) this.host.emptied();
    this.host.lobbyChanged(seat.roomKey);
    this.host.record('leave', seat.role, (Date.now() - seat.joinedAt) / 1000);
  }

  /** Sends the reason, then closes. A connection that was in the room is treated as having left. */
  private refuse(conn: C, code: ErrorCode): void {
    const seat = this.host.seatOf(conn);
    this.refused.add(conn);
    if (seat && !seat.closed) {
      this.host.setSeat(conn, { ...seat, closed: true });
      if (code !== 'replaced') this.leave(seat);
    }
    this.post(conn, { type: 'error', code, protocolVersion: PROTOCOL_VERSION });
    this.host.record('refuse', code, 1);
    this.host.close(conn, CLOSE_CODE, code);
  }

  /** Those in the room, leaving out exclude. */
  /** When anything last came from a seat: a frame, a ping, or its hello. */
  private lastHeard({ conn, seat }: { conn: C; seat: Seat }): number {
    return Math.max(seat.joinedAt, this.heardAt.get(conn) ?? 0, this.host.pingedAt(conn) ?? 0);
  }

  seats(exclude?: C): { conn: C; seat: Seat }[] {
    return this.host.connections().flatMap((conn) => {
      const seat = this.host.seatOf(conn);
      return conn !== exclude && seat && !seat.closed && !this.gone.has(conn) ? [{ conn, seat }] : [];
    });
  }

  private rateOf(conn: C): { start: number; count: number; events: number; rolls: number; ownRoles: number } {
    const now = Date.now();
    let rate = this.rates.get(conn);
    if (!rate || now - rate.start >= RATE_WINDOW_MS) {
      rate = { start: now, count: 0, events: 0, rolls: 0, ownRoles: 0 };
      this.rates.set(conn, rate);
    }
    return rate;
  }

  private withinRate(conn: C): boolean {
    const rate = this.rateOf(conn);
    rate.count += 1;
    return rate.count <= MAX_FRAMES_PER_WINDOW;
  }

  /** Whether the events sent are within the limit. Events packed into one frame count one by one. */
  private withinEvents(conn: C, count: number): boolean {
    const rate = this.rateOf(conn);
    rate.events += count;
    return rate.events <= MAX_EVENTS_PER_WINDOW;
  }

  /** Whether a seat switching its own role is within the number of switches that may be made. */
  private withinOwnRoleChanges(conn: C): boolean {
    const rate = this.rateOf(conn);
    rate.ownRoles += 1;
    return rate.ownRoles <= MAX_OWN_ROLE_CHANGES_PER_WINDOW;
  }

  /** Whether the dice asked for are within the number that may be asked for. */
  private withinRolls(conn: C): boolean {
    const rate = this.rateOf(conn);
    rate.rolls += 1;
    return rate.rolls <= MAX_ROLLS_PER_WINDOW;
  }

  // ---- Relay and sync ----

  /** The object's view as that seat sees it. */
  private kindOf(identifier: string, seat: Seat, lookup: Lookup = this.store.lookup): ViewKind {
    return viewKind(identifier, seat, lookup);
  }

  /** The form shown to that seat, or null when it is not shown. */
  private viewOf(identifier: string, seat: Seat): ObjectContext | null {
    const context = this.store.get(identifier);
    return context && viewFor(context, this.kindOf(identifier, seat));
  }

  /**
   * Delivers the events sent to their addressees, reading first those the server reads. Nothing goes
   * back to the sender.
   *
   * For each receiver they stay in the order they were sent. Those without an addressee go to
   * everyone else, and those with one go to that one alone. UPDATE and DELETE, once they change the
   * server's state, go out to those who may see them, in the form they may see, whatever the
   * addressee. What the server puts in (handing over and taking back what changed view, replies to
   * an old version, answers to catalogs) gets AUTHORITY_PEER_ID as sendFrom and goes in the same
   * bundle.
   */
  private relay(sender: C, seat: Seat, to: string | undefined, events: { eventName: string; data: unknown }[]): void {
    const others = this.seats(sender);
    const target = to === undefined ? undefined : others.find((other) => other.seat.peerId === to);
    const forAuthority = to === undefined || to === AUTHORITY_PEER_ID;
    const outbox = new Map<C, EventContext[]>();
    const push: Push<C> = (conn, event) => {
      const list = outbox.get(conn) ?? [];
      list.push(event);
      outbox.set(conn, list);
    };
    const reply: Reply = (eventName, data) => push(sender, fromAuthority(eventName, data));

    for (const { eventName, data } of events) {
      const event: EventContext = { eventName, data, sendFrom: seat.peerId };
      const toAddressee = () => {
        if (to === undefined) for (const other of others) push(other.conn, event);
        else if (target) push(target.conn, event);
      };
      // What only the server sends is not delivered when it comes from a client.
      if (AUTHORITY_ONLY_EVENTS.includes(eventName)) continue;
      switch (eventName) {
        case SyncEvent.UPDATE:
          this.update(data, seat, sender, push);
          break;
        case SyncEvent.DELETE:
          this.remove(event, seat, sender, push);
          break;
        case SyncEvent.FORGET_DELETED:
          if (this.forget(data, seat)) for (const other of others) push(other.conn, event);
          break;
        case AuthorityEvent.ROLE_REQUEST:
          if (forAuthority) this.changeRole(data, sender, reply);
          else toAddressee();
          break;
        case AuthorityEvent.ROLL_REQUEST:
          if (forAuthority) this.requestRoll(data, seat, sender);
          else toAddressee();
          break;
        case SyncEvent.CATALOG:
          if (forAuthority) this.answerCatalog(data, seat, reply);
          else toAddressee();
          break;
        case SyncEvent.REQUEST:
          if (forAuthority) this.answerRequest(data, seat, reply);
          else toAddressee();
          break;
        case SyncEvent.REQUEST_CATALOG:
          if (forAuthority) for (const catalog of this.catalogEvents(seat)) push(sender, catalog);
          else toAddressee();
          break;
        default:
          toAddressee();
      }
    }

    this.deliver(outbox, (conn) => (conn === sender ? AUTHORITY_PEER_ID : seat.peerId));
    if (this.store.hasPending) this.scheduleFlush();
  }

  /**
   * Sends each receiver's bundle. For receivers who get the same run of events, it is encoded only
   * once.
   */
  private deliver(outbox: Map<C, EventContext[]>, fromOf: (conn: C) => string): void {
    const ids = new Map<EventContext, number>();
    const frames = new Map<string, Uint8Array>();
    for (const [conn, events] of outbox) {
      const from = fromOf(conn);
      const key = `${from}:${events.map((event) => ids.get(event) ?? ids.set(event, ids.size).get(event)).join(',')}`;
      let frame = frames.get(key);
      if (!frame) {
        frame = encodeFrame({ type: 'data', from, events });
        frames.set(key, frame);
      }
      this.sendFrame(conn, frame);
    }
  }

  /**
   * Applies an UPDATE to the state and sends it out to those who may see it, in the form they may
   * see.
   *
   * The sender may not write what it cannot see (WITHDRAW comes back). When someone holding the
   * masked form writes it back, the masked parts are put back to the stored contents. A
   * PeerCursor's role is overwritten with the role of that person's seat. A guest can write only its
   * own cursor and messages in tabs where guests may speak too. The GM's scenes and scenario texts
   * are written by the GM alone.
   */
  private update(data: unknown, seat: Seat, sender: C, push: Push<C>): void {
    const parsed = safeParse(objectContextSchema, data);
    if (!parsed.success) return;
    let context = parsed.output;
    const { identifier, aliasName } = context;
    const reply: Reply = (eventName, data) => push(sender, fromAuthority(eventName, data));

    // The kind of what is stored may not change, so that nothing else can be overwritten by passing
    // it off as a cursor.
    const existing = this.store.entryOf(identifier);
    if (existing && existing.alias !== aliasName) return this.refuseWrite(identifier, seat, reply);
    // The records of the room's pictures and sounds have their identifiers kept for them, and a player
    // writes them only as their rules let (a guest writes none, as below).
    if (
      takesRecordIdentifier(identifier, aliasName) ||
      (isRecordKind(aliasName) &&
        seat.role !== 'gm' &&
        !playerMayWriteRecord(context, this.store.get(identifier), seat.userId, (asset) => this.addedBy(asset)))
    )
      return this.refuseWrite(identifier, seat, reply);
    // The GM's scenes and scenario texts are the GM's to make and change.
    if (GAME_MASTER_KINDS.has(aliasName) && seat.role !== 'gm') return this.refuseWrite(identifier, seat, reply);
    // A view hint that is too big fits neither in the index nor in one row of the store. New objects
    // are limited in number too. A version may not jump far at once.
    if (
      !fitsIndex(context) ||
      (!existing && this.store.size >= MAX_OBJECTS) ||
      context.majorVersion > (existing?.majorVersion ?? 0) + MAX_VERSION_STEP
    )
      return this.refuseWrite(identifier, seat, reply);

    const seen = this.kindOf(identifier, seat);
    if (seen === 'hidden') return reply(AuthorityEvent.WITHDRAW, { identifier });
    if (seen === 'masked') context = unmasked(context, this.store.get(identifier) as ObjectContext);
    if (seen === 'shell') context = unshelled(context, this.store.get(identifier) as ObjectContext);
    // The masked form and the shell are held at a version lower than the real one.
    const partial = seen === 'masked' || seen === 'shell';
    if (
      existing &&
      seat.role !== 'gm' &&
      (!mayChangeView(existing.view, describe(context).view, seat, this.store.lookup) ||
        !this.mayRehold(existing, context, seat) ||
        this.uncovers(context, existing, seat) ||
        this.peeksIntoDeck(context, existing) ||
        movesTab(existing, context))
    )
      return this.refuseWrite(identifier, seat, reply);
    if (!existing && seat.role !== 'gm' && this.peeksIntoDeck(context, null))
      return this.refuseWrite(identifier, seat, reply);

    let owner: string | null = null;
    // Someone who holds the masked form keeps the masked form (the masked version) after the write is
    // taken, so that when it comes into view the difference in version gets it fetched again.
    let corrected = partial;
    if (aliasName === PEER_CURSOR_ALIAS) {
      // Only the person a cursor belongs to can write it. Writing someone else's user id into one
      // would turn the whispers and dealt cards meant for that person toward the writer.
      const named = String(context.syncData.peerId);
      if (existing ? existing.owner !== seat.peerId : named !== seat.peerId) {
        if (existing || this.seats().some((other) => other.seat.peerId === named))
          return this.refuseWrite(identifier, seat, reply);
        // The cursor of someone who has left is not stored. Clients clean it up themselves on leave.
        return;
      }
      owner = seat.peerId;
      const fixed = { peerId: seat.peerId, userId: seat.userId, role: seat.role };
      if (Object.entries(fixed).some(([field, value]) => context.syncData[field] !== value)) {
        context = { ...context, syncData: { ...context.syncData, ...fixed } };
        corrected = true;
      }
    } else if (seat.role === 'guest' && !this.guestMayWrite(context, seat)) {
      return this.refuseWrite(identifier, seat, reply);
    } else if (
      aliasName === CHAT_REACTION_ALIAS &&
      seat.role !== 'gm' &&
      !ownsReaction(this.store.get(identifier), context, seat.userId)
    ) {
      // Only the GM writes a record of someone else's stamps.
      return this.refuseWrite(identifier, seat, reply);
    }
    if (identifier === CONFIG_IDENTIFIER && seat.role !== 'gm') {
      const kept = keepPlayLimits(context, this.store.get(identifier));
      corrected ||= kept !== context;
      context = kept;
    }
    if (aliasName === CHAT_MESSAGE_ALIAS) {
      const kept = this.keepRolledFields(context, seat);
      corrected ||= kept !== context;
      context = kept;
    }

    const verdict = judgeUpdate(
      this.store.entryOf(identifier),
      context,
      owner === null && this.store.isDeleted(identifier)
    );
    if (verdict === 'stale') {
      const view = this.viewOf(identifier, seat);
      // What has no view yet (its parent has not come) cannot have its contents sent back, so it is
      // taken back from the sender.
      if (!view) return this.refuseWrite(identifier, seat, reply);
      // The masked form and the shell carry a version lower than the real one, so it can be lower
      // than the sender's. An UPDATE would then be thrown away and the losing change would stay on that
      // person's screen alone, so it is made to replace whatever the version.
      reply(partial ? AuthorityEvent.AUTHORITATIVE : SyncEvent.UPDATE, view);
      if (partial) this.noteHandedBack(seat.peerId, identifier);
    } else if (verdict === 'deleted') {
      reply(SyncEvent.DELETE, { aliasName, identifier });
    } else if (verdict === 'accept') {
      // A seat writing a cursor of another name, as a reloaded page does, leaves its old one behind.
      if (owner !== null && !existing) this.dropCursors(this.store.removeOwnedBy(seat.peerId), sender);
      const before = this.store.lookup(identifier);
      this.store.put(context, owner);
      // The settings are read again from the Config just written.
      if (identifier === CONFIG_IDENTIFIER) this.limits = null;
      const mine = this.kindOf(identifier, seat);
      if (mine === 'pending') this.pendingWriters.set(identifier, seat.peerId);
      else this.pendingWriters.delete(identifier);
      // What waits for its parent is handed back once the parent comes, as it is seen then.
      const again = delivered(mine) && this.madeAgain(seat.peerId, identifier);
      this.spread(context, before, seat, sender, push, corrected || again);
    }
  }

  /**
   * Whether a write leaves a card in a deck seen by someone who did not see it there before: by giving
   * a card in the deck an owner, or marking it as in someone's hand, or by moving into the deck a card
   * with either, or what holds such a card, or by making such a card there. A new object also counts
   * for the cards moved under it before it came. The owner and the one whose hand a card is in see
   * its face, which a deck keeps from everyone, so only the GM may. Axe takes the owner off a card it
   * puts in a deck and gives it the deck's place, and taking a card out of the deck, as into a hand,
   * is not this. Writes sent together are taken one by one, so drawing a card as its owner and
   * putting it back would otherwise go through.
   */
  private peeksIntoDeck(context: ObjectContext, existing: StoredEntry | null): boolean {
    const identifier = context.identifier;
    const next = describe(context);
    const written: DeckRow = { alias: context.aliasName, parent: next.parent, view: next.view };
    const after = (other: string) => (other === identifier ? written : this.store.lookup(other));
    const reached = existing?.parent === next.parent ? [] : this.store.descendantsOf(identifier);
    return [identifier, ...reached].some((other) => {
      const before = this.seersInDeck(other, this.store.lookup);
      return this.seersInDeck(other, after).some((seer) => !before.includes(seer));
    });
  }

  /**
   * Who sees the face of a card in a deck, as the rows `lookup` gives have it: its owner and the one
   * whose hand it is marked as in. None for a card in no deck and for anything but a card. Axe keeps
   * a deck's cards under a node of the deck's own, so every parent up is looked at, as far as
   * parents are followed anywhere.
   */
  private seersInDeck(identifier: string, lookup: (identifier: string) => DeckRow | null): string[] {
    const entry = lookup(identifier);
    if (entry?.view?.kind !== 'card') return [];
    let holder = lookup(entry.parent);
    for (let depth = 0; holder && depth < MAX_DEPTH; depth++) {
      if (holder.alias === CARD_STACK_ALIAS) {
        return [entry.view.owner, keeperOf(entry.view, lookup)].filter((seer) => seer !== '');
      }
      holder = lookup(holder.parent);
    }
    return [];
  }

  /**
   * Whether a write that changes the parent or the name (a data element's name decides where under a
   * card or note it sits) lets the writer itself see more of the object or its descendants than now.
   * The view follows the path of parents and names, so renaming, or moving out from under a parent
   * with rules, would hand over what is masked.
   */
  private uncovers(context: ObjectContext, existing: StoredEntry, seat: Seat): boolean {
    const next = describe(context);
    const renamed =
      existing.view?.kind === 'data' && next.view?.kind === 'data' && existing.view.name !== next.view.name;
    if (next.parent === existing.parent && !renamed) return false;
    const identifier = context.identifier;
    // Only the change of path is compared. State such as the card's facing and the hand is checked
    // by mayChangeView, so it is left as before here (drawing from the deck into one's own hand
    // changes the parent too, yet seeing the face is right).
    const moved = {
      parent: next.parent,
      view: next.view?.kind === 'data' ? next.view : existing.view,
    };
    const after: Lookup = (other) => (other === identifier ? { ...existing, ...moved } : this.store.lookup(other));
    // Under a parent not there yet, how it will look once the parent comes is unknown. It is compared
    // as the case that shows the most.
    const eventual = (kind: ViewKind): ViewKind => (kind === 'pending' ? 'full' : kind);
    const shows = (other: string, concealment: boolean) =>
      looser(
        eventual(viewKind(other, seat, after, concealment)),
        eventual(viewKind(other, seat, this.store.lookup, concealment))
      );
    // Anyone may take something out of a stash, as a switch a player presses does. That shows it to
    // all, so it is let through where nothing over it stays concealed and only the concealing changes.
    return [identifier, ...this.store.dependentsOf(identifier)].some(
      (other) => shows(other, true) && (concealedOnPath(other, after) || shows(other, false))
    );
  }

  /**
   * Whether the write keeps to how a player held to their own pieces (_plOwnPiecesOnly) may change a
   * character's owner and isNpc. Anyone else, and any other write, keeps to it.
   */
  private mayRehold(existing: StoredEntry, context: ObjectContext, seat: Seat): boolean {
    if (seat.role !== 'pl' || existing.view?.kind !== 'piece' || !this.playLimits.ownPiecesOnly) return true;
    return mayRehold(existing.view, describe(context).view as typeof existing.view, seat.userId);
  }

  /**
   * Sends out what was stored. The others get it in the form they may see (WITHDRAW for those who
   * can no longer see it), and the sender gets the corrected one back when its view or contents
   * differ from what it sent. When the view changes, what that view decides the view of
   * (descendants, reactions) is also handed to those who can now see it and taken back from those
   * who no longer can.
   */
  private spread(
    context: ObjectContext,
    before: StoredEntry | null,
    seat: Seat,
    sender: C,
    push: Push<C>,
    corrected: boolean
  ): void {
    const { identifier } = context;
    const was: Lookup = (other) => (other === identifier ? before : this.store.lookup(other));
    for (const { conn, seat: other } of this.seats(sender)) {
      const then = before ? this.kindOf(identifier, other, was) : 'hidden';
      const now = this.kindOf(identifier, other);
      // Coming to hold the shell, or to hold more than it, replaces what that seat holds whatever the
      // versions, so that nothing of what was concealed is left there.
      if (then !== now && (now === 'shell' || then === 'shell')) this.resend(conn, identifier, then, now, push);
      else if (delivered(now)) {
        push(conn, {
          eventName: SyncEvent.UPDATE,
          data: viewFor(context, now),
          sendFrom: seat.peerId,
        });
      } else if (delivered(then)) {
        push(conn, fromAuthority(AuthorityEvent.WITHDRAW, { identifier }));
      }
    }
    // What still waits for its parent (pending) stays as it is on the sender's side.
    const mine = this.kindOf(identifier, seat);
    if (mine === 'hidden') push(sender, fromAuthority(AuthorityEvent.WITHDRAW, { identifier }));
    else if (corrected && delivered(mine)) {
      push(sender, fromAuthority(AuthorityEvent.AUTHORITATIVE, viewFor(context, mine)));
      this.noteHandedBack(seat.peerId, identifier);
    }

    // When the view hint or the parent changed, or it is the first time it has come (its children
    // may have been waiting for it), the descendants' views are compared again.
    const after = this.store.lookup(identifier) as StoredEntry;
    if (!before || before.parent !== after.parent || JSON.stringify(before.view) !== JSON.stringify(after.view)) {
      this.revisit(this.store.dependentsOf(identifier), this.seats(), was, push, sender);
    }
  }

  /**
   * What decides their view has changed, so compares the view of each one again, seat by seat.
   * Those who can now see it get it in AUTHORITATIVE_OBJECT (which replaces it even at the same
   * version), and those who no longer can are made to take it back with WITHDRAW.
   *
   * When something that waited for its parent (pending) comes into view, it is not handed to writer.
   * Only someone who has the parent (the one who sent the parent) can make a child that waits for
   * it, so writer has it already. But what a catalog had taken back while it waited for its parent
   * is handed to writer too, and so is what writer was told had gone and made again before the
   * word came, which the word took from it, and what somebody else wrote while it waited.
   */
  private revisit(
    identifiers: string[],
    seats: { conn: C; seat: Viewer }[],
    was: Lookup,
    push: Push<C>,
    writer?: C
  ): void {
    // Who wrote what waited is minded no longer once it has its parent: it may wait again later,
    // moved under a parent not there yet, and what is taken back then is handed back to all.
    const arrived = new Set<string>();
    for (const { conn, seat } of seats) {
      for (const identifier of identifiers) {
        const then = viewKind(identifier, seat, was);
        const now = viewKind(identifier, seat, this.store.lookup);
        if (then === 'pending' && now !== 'pending') arrived.add(identifier);
        const withdrawn = then === 'pending' && !!this.withdrawnPending.get(seat.userId)?.has(identifier);
        const writerPeerId = conn === writer ? (this.host.seatOf(conn) as Seat).peerId : '';
        const remade = then === 'pending' && delivered(now) && this.madeAgain(writerPeerId, identifier);
        const own = this.pendingWriters.get(identifier) === writerPeerId;
        if (conn === writer && then === 'pending' && own && !withdrawn && !remade) continue;
        this.resend(conn, identifier, then, now, push);
        // While a parent one step further up has still not come, it has not been handed over yet, so
        // it stays remembered.
        if (withdrawn && now !== 'pending') this.withdrawnPending.get(seat.userId)?.delete(identifier);
      }
    }
    for (const identifier of arrived) this.pendingWriters.delete(identifier);
  }

  /**
   * Hands what changed view from then to now to that seat, or takes it back. Does nothing when the
   * view did not change.
   */
  private resend(conn: C, identifier: string, then: ViewKind, now: ViewKind, push: Push<C>): void {
    if (then === now) return;
    if (!delivered(now)) {
      if (delivered(then)) push(conn, fromAuthority(AuthorityEvent.WITHDRAW, { identifier }));
      return;
    }
    const context = this.store.get(identifier) as ObjectContext;
    push(conn, fromAuthority(AuthorityEvent.AUTHORITATIVE, viewFor(context, now)));
    this.noteHandedBack((this.host.seatOf(conn) as Seat).peerId, identifier);
  }

  /**
   * What a guest may write: new messages in tabs where guests may speak too (guestCanSpeak), and
   * rewrites of its own messages. Some messages, such as roll results, have a from that is not the
   * writer, so a new message may have any from. Of reactions, its own record, as guestMayReact says.
   */
  private guestMayWrite(context: ObjectContext, seat: Seat): boolean {
    if (context.aliasName === CHAT_REACTION_ALIAS) return this.guestMayReact(context, seat);
    if (context.aliasName !== CHAT_MESSAGE_ALIAS) return false;
    const tab = this.store.get(String(context.syncData.parentIdentifier));
    if (tab?.aliasName !== CHAT_TAB_ALIAS || attributesOf(tab).guestCanSpeak !== true) return false;
    const stored = this.store.get(context.identifier);
    if (stored === null) return true;
    const { from, originFrom } = attributesOf(stored);
    return from === seat.userId || originFrom === seat.userId;
  }

  /**
   * Whether a guest may write the record of its stamps on a line. While guests may react
   * (_guestReactions), it may make or rewrite its own for a line that reaches it, one for each line,
   * with stamps within MAX_REACTION_STAMPS and MAX_REACTION_STAMP_LENGTH. Otherwise it may only take
   * stamps off its own.
   */
  private guestMayReact(context: ObjectContext, seat: Seat): boolean {
    const stored = this.store.get(context.identifier);
    if (!ownsReaction(stored, context, seat.userId)) return false;
    if (!this.playLimits.guestReactions) return stored !== null && onlyTakesStamps(stored, context);
    const { message } = describe(context).view as { message: string };
    return (
      this.store.entryOf(message) !== null &&
      delivered(this.kindOf(message, seat)) &&
      stampsWithin(context) &&
      !this.store
        .followersOf(message)
        .some(
          (other) => other !== context.identifier && reactorOf(this.store.get(other) as ObjectContext) === seat.userId
        )
    );
  }

  /**
   * In a message with a result the server rolled, the result, the name and the sender may not be
   * rewritten. But the one who rolled and the GM may disclose a secret (only by taking the word
   * secret out of tag, as Axe's discloseMessage does). A message the server did not roll may not
   * carry the mark of one it rolled. When something is corrected, it returns the corrected contents
   * (and what it took in, as it was, otherwise).
   */
  private keepRolledFields(context: ObjectContext, seat: Seat): ObjectContext {
    const stored = this.store.get(context.identifier);
    const attributes = attributesOf(context);
    if (stored === null || attributesOf(stored)[SERVER_ROLL_FIELD] !== true) {
      if (attributes[SERVER_ROLL_FIELD] === undefined) return context;
      return {
        ...context,
        syncData: {
          ...context.syncData,
          attributes: Object.fromEntries(Object.entries(attributes).filter(([field]) => field !== SERVER_ROLL_FIELD)),
        },
      };
    }
    const original = attributesOf(stored);
    const disclosed =
      (original.originFrom === seat.userId || seat.role === 'gm') && isDisclosureOf(original.tag, attributes.tag);
    // A disclosed line moves to the end (Axe's discloseMessage). Its time may not be pushed far into
    // the past, and of its place in the order only the fraction is taken.
    const kept = disclosed
      ? {
          ...original,
          tag: attributes.tag,
          disclosedAt: attributes.disclosedAt === undefined ? undefined : notLongAgo(attributes.disclosedAt),
        }
      : original;
    const place = disclosed
      ? {
          majorIndex: stored.syncData.majorIndex,
          minorIndex: indexFraction(context.syncData.minorIndex),
        }
      : stored.syncData;
    const guarded = seat.role === 'gm' ? ROLLED_ATTRIBUTES : [...ROLLED_ATTRIBUTES, ...ROLLED_GM_ATTRIBUTES];
    const changed =
      context.syncData.value !== stored.syncData.value ||
      context.syncData.parentIdentifier !== stored.syncData.parentIdentifier ||
      ROLLED_PLACE.some((field) => context.syncData[field] !== place[field]) ||
      guarded.some((field) => attributes[field] !== kept[field]);
    if (!changed) return context;
    // Fields the original message did not have are dropped rather than set to undefined (which
    // arrives as null through MessagePack).
    const restored = Object.fromEntries(Object.entries(attributes).filter(([field]) => !guarded.includes(field)));
    for (const field of guarded) if (kept[field] !== undefined) restored[field] = kept[field];
    const syncData = Object.fromEntries(
      Object.entries(context.syncData).filter(
        ([field]) => field !== 'parentIdentifier' && !ROLLED_PLACE.includes(field)
      )
    );
    // A roll result always has its place in the order stored.
    for (const field of ROLLED_PLACE) syncData[field] = place[field];
    // A roll result is kept only in a tab right under the tab list.
    syncData.parentIdentifier = stored.syncData.parentIdentifier;
    return {
      ...context,
      syncData: { ...syncData, value: stored.syncData.value, attributes: restored },
    };
  }

  /**
   * Rolls the dice, makes the result messages and sends them out: the request's own line, then each
   * of its alike in turn, with the dice of the lines before it. Rolls go in the order they were
   * asked for, and wait for loading only when a system is used for the first time. A line that is
   * not a command is left out. A guest can roll only in a tab where it may speak.
   * The request is checked whole: when one of its lines does not pass, none is rolled, and each of
   * them is told why.
   * The results go out to those who may see them, in the form they may see (to a whisper's
   * addressees, and in the masked form for a secret).
   */
  private requestRoll(data: unknown, seat: Seat, sender: C): void {
    const parsed = safeParse(rollRequestSchema, data);
    const tell = (events: EventContext[]) => {
      if (events.length > 0) this.post(sender, { type: 'data', from: AUTHORITY_PEER_ID, events });
    };
    const reject = (identifiers: readonly string[], reason: RollRejectReason) =>
      tell([...new Set(identifiers)].map((identifier) => rollRejected(identifier, reason)));
    if (!parsed.success) return reject(askedIdentifiers(data), 'invalid');
    const request = parsed.output;
    const lines = [request, ...(request.alike ?? [])];
    const identifiers = lines.map(({ message }) => message.identifier);
    const taken = (identifier: string) => this.store.entryOf(identifier) !== null || this.store.isDeleted(identifier);
    // When the same one is asked for again (after reconnecting and so on), it has been rolled
    // already, so nothing is sent back. A line of it that was left out (not a command) is rolled
    // again, to be told again.
    if (identifiers.every(taken)) return;
    if (
      new Set(identifiers).size < identifiers.length ||
      this.store.size + lines.length > MAX_OBJECTS ||
      !lines.every(({ message }) => this.mayRollInto(message))
    ) {
      return reject(identifiers, 'invalid');
    }
    if (seat.role === 'guest' && !lines.every(({ message }) => this.guestMayWrite(message, seat))) {
      return reject(identifiers, 'not-allowed');
    }
    // Rolling is heavy, so how many may be asked for is limited. Those past the limit are not rolled.
    // A request counts once toward what one connection asks for, as Axe paces its requests, and
    // each of its lines counts toward what waits in the room.
    if (!this.withinRolls(sender)) return reject(identifiers, 'rate-limited');
    if (this.pendingRolls + lines.length > MAX_PENDING_ROLLS) return reject(identifiers, 'busy');

    this.pendingRolls += lines.length;
    const placed: ObjectContext[] = [];
    this.rollQueue = this.rollQueue
      .then(async () => {
        const faces = new SharedFaces();
        const rolls: (Rolled | null)[] = [];
        const started = Date.now();
        for (const line of lines) {
          // Each roll gives other messages their turn first.
          await new Promise((resolve) => setTimeout(resolve, 0));
          rolls.push(await rollLine(request.gameSystem, line.command, faces));
        }
        // When the room was deleted during the roll, there is nowhere to put the results.
        if (!this.host.room()) return;
        this.host.record('roll', request.gameSystem, Date.now() - started);
        const refused: EventContext[] = [];
        try {
          for (const [index, { message, suffix }] of lines.entries()) {
            const rolled = rolls[index];
            // When something with the same identifier was stored during the roll, nothing is made.
            if (taken(message.identifier)) continue;
            if (!rolled) {
              refused.push(rollRejected(message.identifier, 'not-a-command'));
            } else if (!this.isListedTab(String(message.syncData.parentIdentifier))) {
              // When the tab was deleted or moved during the roll, there is nowhere to put the result.
              refused.push(rollRejected(message.identifier, 'invalid'));
            } else {
              const result = this.rolledLine(message, rolled, `${rolled.text}${suffix ?? ''}`, request.speaker, seat);
              this.store.put(result, null);
              placed.push(result);
            }
          }
        } finally {
          this.handOutRolled(placed);
        }
        tell(refused);
      })
      .catch((err: unknown) => {
        console.error('Roll failed:', err);
        const made = new Set(placed.map(({ identifier }) => identifier));
        reject(
          identifiers.filter((identifier) => !made.has(identifier)),
          'failed'
        );
      })
      .finally(() => {
        this.pendingRolls -= lines.length;
      });
    this.host.defer(this.rollQueue);
  }

  /**
   * Whether a result line asked for may be rolled into the room: a chat line, of an identifier no
   * record takes, in the place in the order and of a version Axe gives a new line, in a tab right
   * under the tab list.
   */
  private mayRollInto(message: ObjectContext): boolean {
    return (
      message.aliasName === CHAT_MESSAGE_ALIAS &&
      !takesRecordIdentifier(message.identifier, message.aliasName) &&
      fitsIndex(message) &&
      message.majorVersion <= MAX_VERSION_STEP &&
      this.isListedTab(String(message.syncData.parentIdentifier ?? ''))
    );
  }

  /**
   * The result line asked for, filled in with what was rolled. The text goes in syncData.value, and
   * the rest in attributes, since they are SyncVars of ChatMessage. Of the place in the order only
   * the fraction within the tab asked for is taken, and the trimmings and marks the one who asked
   * added are removed.
   */
  private rolledLine(message: ObjectContext, rolled: Rolled, text: string, speaker: string, seat: Seat): ObjectContext {
    return withAttributes(
      {
        ...message,
        syncData: {
          ...message.syncData,
          value: text,
          majorIndex: 0,
          minorIndex: indexFraction(message.syncData.minorIndex),
          attributes: neutralRollAttributes(attributesOf(message)),
        },
      },
      {
        dicebot: rolled.dicebot,
        tag: rolled.secret ? 'system secret' : 'system',
        name: rolled.secret ? `<Secret-BCDice：${speaker}>` : `<BCDice：${speaker}>`,
        from: DICE_BOT_SENDER,
        originFrom: seat.userId,
        // The time of the one who asked may not be pushed far into the past to bury the line deep
        // in the order.
        timestamp: notLongAgo(attributesOf(message).timestamp),
        [SERVER_ROLL_FIELD]: true,
      }
    );
  }

  /**
   * Sends rolled lines out to everyone in the room, each in the form they may see, in one batch per
   * seat and in the order they were rolled.
   */
  private handOutRolled(results: readonly ObjectContext[]): void {
    if (results.length === 0) return;
    this.scheduleFlush();
    for (const { conn, seat } of this.seats()) {
      const events = results.flatMap((result) => {
        const view = viewFor(result, this.kindOf(result.identifier, seat));
        return view ? [fromAuthority(SyncEvent.UPDATE, view)] : [];
      });
      if (events.length > 0) this.post(conn, { type: 'data', from: AUTHORITY_PEER_ID, events });
    }
  }

  /**
   * Has the sender undo, on its side, a change it has no right to write. When the server holds the
   * object, it is put back to the form shown to that seat; when it was deleted, the sender deletes
   * it; when neither (something the sender tried to make), the sender withdraws it without leaving a
   * tombstone.
   */
  private refuseWrite(identifier: string, seat: Seat, reply: Reply): void {
    const view = this.viewOf(identifier, seat);
    if (view) {
      reply(AuthorityEvent.AUTHORITATIVE, view);
      this.noteHandedBack(seat.peerId, identifier);
    } else if (this.store.isDeleted(identifier)) reply(SyncEvent.DELETE, { aliasName: '', identifier });
    else reply(AuthorityEvent.WITHDRAW, { identifier });
  }

  /**
   * Applies a DELETE to the state. A guest can delete only its own cursor and its own records of
   * stamps, and nobody but the GM a record of someone else's. Nothing may be deleted by someone who
   * cannot see it, and the GM's scenes and scenario texts by nobody but the GM. Config is the GM's to
   * delete while it holds a setting only the GM may change, and with _plOwnPiecesOnly a player
   * deletes only the characters mayRemovePiece lets them.
   *
   * The descendants of what is deleted are deleted with it. Descendants the sender could not see
   * (such as the face of a face-down card) are not on the sender's side, so no delete for them comes
   * from the sender. The server sends a DELETE to those who hold them. What of it was handed back to
   * the sender lately is told back as gone, the sender having perhaps taken it back after deleting.
   */
  private remove(event: EventContext, seat: Seat, sender: C, push: Push<C>): void {
    const parsed = safeParse(deleteSchema, event.data);
    if (!parsed.success) return;
    const { aliasName, identifier } = parsed.output;
    const reply: Reply = (eventName, data) => push(sender, fromAuthority(eventName, data));
    const entry = this.store.entryOf(identifier);
    // Already deleted as a descendant.
    if (!entry && this.store.isDeleted(identifier)) return;
    if (this.kindOf(identifier, seat) === 'hidden') return;
    // The records of the room's pictures and sounds are the GM's to delete, and so are their
    // identifiers before they are there.
    if (deletesRecord(identifier, aliasName, entry?.alias) && seat.role !== 'gm')
      return this.refuseWrite(identifier, seat, reply);
    // So are the GM's scenes and scenario texts.
    if (GAME_MASTER_KINDS.has(entry?.alias ?? aliasName ?? '') && seat.role !== 'gm')
      return this.refuseWrite(identifier, seat, reply);
    const owner = entry?.owner ?? null;
    const reaction = entry?.alias === CHAT_REACTION_ALIAS;
    const ownReaction = reaction && reactorOf(this.store.get(identifier) as ObjectContext) === seat.userId;
    if (reaction && seat.role !== 'gm' && !ownReaction) return this.refuseWrite(identifier, seat, reply);
    // What is kept only while its person is there (a cursor) can be deleted only by that person.
    if ((owner !== null || (seat.role === 'guest' && !ownReaction)) && owner !== seat.peerId)
      return this.refuseWrite(identifier, seat, reply);
    const config = identifier === CONFIG_IDENTIFIER ? this.store.get(identifier) : null;
    if (config && seat.role !== 'gm' && holdsPlayLimits(config)) return this.refuseWrite(identifier, seat, reply);
    const kept = this.keptFromDeleting.get(seat.peerId);
    // What cannot be seen has dropped out above, and what is left are descendants with all their
    // parents there, so they have reached the sender. Each delete of them keeps the rest for longer:
    // Axe paces what it sends, and the lines of a long tab come over more than one window.
    if (kept && kept.until > Date.now() && kept.ids.has(identifier)) {
      kept.until = Date.now() + KEEP_FROM_DELETING_MS;
      this.keepAwake();
      return this.refuseWrite(identifier, seat, reply);
    }
    const doomed = [identifier, ...this.store.descendantsOf(identifier)];
    // Nobody but the GM may delete a result the server rolled, and the same goes for deleting the
    // whole tab, nor may a player held to their own pieces delete another's. It is gone from the
    // sender's side already, so everything it can see is sent back. What is inside, whose deletes
    // come next, is also kept from being deleted for a while.
    if (seat.role !== 'gm' && doomed.some((id) => this.isServerRoll(id) || this.keepsPiece(id, seat))) {
      for (const id of doomed) {
        if (delivered(this.kindOf(id, seat))) this.refuseWrite(id, seat, reply);
      }
      const ids = kept && kept.until > Date.now() ? kept.ids : new Set<string>();
      for (const id of doomed) ids.add(id);
      this.keptFromDeleting.set(seat.peerId, { ids, until: Date.now() + KEEP_FROM_DELETING_MS });
      this.keepAwake();
      return;
    }
    const others = this.seats(sender);
    const seen = new Map(others.map(({ conn, seat: other }) => [conn, doomed.map((id) => this.kindOf(id, other))]));
    // Whether to leave a tombstone is decided by the kind stored. Trusting the kind sent, anything
    // could be deleted without a tombstone by passing it off as a cursor, and it would come back from
    // someone holding an old copy.
    const cursor = entry ? entry.alias === PEER_CURSOR_ALIAS : aliasName === PEER_CURSOR_ALIAS;
    // The cards in the hands of the characters deleted are nobody's from now on, so their faces are
    // taken back from whoever saw them as the characters' owner.
    const pieces = doomed.filter((id) => this.store.entryOf(id)?.view?.kind === 'piece');
    const was = new Map(pieces.map((id) => [id, this.store.entryOf(id)]));
    const hands = pieces
      .flatMap((id) => this.store.followersOf(id))
      .flatMap((card) => [card, ...this.store.descendantsOf(card)])
      .filter((id) => !doomed.includes(id));
    for (const id of doomed) {
      this.store.delete(id, !cursor);
      this.pendingWriters.delete(id);
    }
    if (config) this.limits = null;
    this.revisit(
      hands,
      this.seats(),
      (id) => (was.has(id) ? (was.get(id) as StoredEntry) : this.store.lookup(id)),
      push
    );
    const handed = this.handedBackTo(seat.peerId);
    doomed.forEach((id, index) => {
      if (!handed?.ids.delete(id)) return;
      this.noteToldGone(seat.peerId, id);
      push(sender, fromAuthority(SyncEvent.DELETE, { aliasName: index === 0 ? aliasName : '', identifier: id }));
    });
    for (const { seat: other } of others) {
      const theirs = this.handedBack.get(other.peerId);
      for (const id of doomed) theirs?.ids.delete(id);
    }
    for (const { conn } of others) {
      doomed.forEach((id, index) => {
        if (!delivered((seen.get(conn) as ViewKind[])[index])) return;
        push(conn, id === identifier ? event : fromAuthority(SyncEvent.DELETE, { aliasName: '', identifier: id }));
      });
    }
  }

  /** Whether it is a tab for everyone, right under the chat tab list. Roll results are kept there alone. */
  private isListedTab(identifier: string): boolean {
    const tab = this.store.entryOf(identifier);
    return tab?.alias === CHAT_TAB_ALIAS && tab.parent === CHAT_TAB_LIST_IDENTIFIER;
  }

  /** Whether the seat is a player held to their own pieces (_plOwnPiecesOnly), and that is a character it may not delete. */
  private keepsPiece(identifier: string, seat: Seat): boolean {
    const view = this.store.entryOf(identifier)?.view;
    return (
      seat.role === 'pl' &&
      view?.kind === 'piece' &&
      this.playLimits.ownPiecesOnly &&
      !mayRemovePiece(view, seat.userId)
    );
  }

  private isServerRoll(identifier: string): boolean {
    const stored = this.store.entryOf(identifier)?.alias === CHAT_MESSAGE_ALIAS && this.store.get(identifier);
    return stored ? attributesOf(stored)[SERVER_ROLL_FIELD] === true : false;
  }

  /**
   * It is not taken from a guest. What one seat brings back reaches the others as it comes, so they
   * are no longer minded to be handed it once more on writing it: one only changing it would have
   * its change sent back.
   */
  private forget(data: unknown, seat: Seat): boolean {
    const parsed = safeParse(forgetSchema, data);
    if (!parsed.success || seat.role === 'guest') return false;
    const identifiers = parsed.output.identifiers ?? [];
    this.store.forget(identifiers);
    for (const [peerId, told] of this.toldGone) {
      if (peerId === seat.peerId) continue;
      for (const identifier of identifiers) told.delete(identifier);
    }
    return true;
  }

  /**
   * Changes the role of someone in the room when a GM asks: it updates the table of seats, then the
   * person's seats (reseat). When it refuses, it sends the reason back to the one who asked.
   *
   * Anybody logged in may also step out to watch as a guest, and come back to the role the room keeps
   * for them (watchesOrComesBack). Watching is kept beside the table, which keeps the role as it was
   * for them to come back to: a seat of theirs that comes in again comes in watching, until they come
   * back or a GM changes their role.
   */
  private changeRole(data: unknown, conn: C, reply: Reply): void {
    const parsed = safeParse(roleRequestSchema, data);
    if (!parsed.success) return;
    const { peerId, role } = parsed.output;
    const reject = (reason: RoleRejectReason) => reply(AuthorityEvent.ROLE_REJECTED, { peerId, role, reason });
    // Read afresh, as a request earlier in the same frame may have changed the seat already.
    const asker = this.host.seatOf(conn) as Seat;
    const target = this.seats().find((other) => other.seat.peerId === peerId)?.seat;
    if (target?.userId === asker.userId && this.watchesOrComesBack(asker, role)) {
      if (role === asker.role || !this.withinOwnRoleChanges(conn)) return;
      this.host.roles.setWatching(asker.userId, role === 'guest');
      this.reseat(asker.userId, role);
      return;
    }
    if (asker.role !== 'gm') return reject('not-game-master');
    if (!target) return reject('unknown-peer');
    if (!target.account) return reject('not-logged-in');
    const gameMasters = this.host.roles.gameMasterCount();
    if (target.role === 'gm' && role !== 'gm' && gameMasters <= 1) return reject('last-game-master');

    this.host.roles.set(target.userId, role);
    this.host.lobbyChanged(asker.roomKey);
    this.reseat(target.userId, role, role);
  }

  /** The role the room keeps for a seat logged in, which differs from its own while it watches. */
  private keptRoleOf(seat: Seat): { keptRole?: PeerRole } {
    return seat.keptRole ? { keptRole: seat.keptRole } : {};
  }

  /**
   * Whether someone asking for a role of their own only steps out to watch, as a guest, or back in
   * from watching to the role the room keeps for them. Only someone logged in whom the room keeps
   * above a guest may.
   */
  private watchesOrComesBack(seat: Seat, role: PeerRole): boolean {
    if (!seat.account) return false;
    const kept = this.host.roles.roleOf(seat.userId);
    return kept !== 'guest' && (role === 'guest' || role === kept);
  }

  /**
   * Seats every seat of a user in a role. It rewrites the role on their cursors, raises their versions
   * and sends them out to everyone. What changes view with the role (the faces of face-down cards,
   * secrets, a tab's messages and so on) is handed to them or taken back.
   */
  private reseat(userId: string, role: PeerRole, keptRole?: PeerRole): void {
    const outbox = new Map<C, EventContext[]>();
    const push: Push<C> = (conn, event) => outbox.set(conn, [...(outbox.get(conn) ?? []), event]);
    const updates: EventContext[] = [];
    for (const { conn, seat: other } of this.seats()) {
      if (other.userId !== userId) continue;
      this.host.setSeat(conn, { ...other, role, ...(keptRole ? { keptRole } : {}) });
      // Every object is compared between the old role and the new one.
      for (const identifier of this.store.identifiers()) {
        this.resend(
          conn,
          identifier,
          this.kindOf(identifier, other),
          this.kindOf(identifier, { ...other, role }),
          push
        );
      }
      for (const identifier of this.store.ownedBy(other.peerId)) {
        const cursor = this.store.get(identifier) as ObjectContext;
        const changed = {
          ...cursor,
          majorVersion: cursor.majorVersion + 1,
          minorVersion: Math.random(),
          syncData: { ...cursor.syncData, role },
        };
        this.store.put(changed, other.peerId);
        updates.push(fromAuthority(SyncEvent.UPDATE, changed));
      }
    }
    for (const { conn } of this.seats()) for (const update of updates) push(conn, update);
    this.deliver(outbox, () => AUTHORITY_PEER_ID);
    // Whether assets may be put depends on the role, so the token is swapped for one with the new
    // role.
    for (const { conn, seat: other } of this.seats()) {
      if (other.userId !== userId) continue;
      this.post(conn, {
        type: 'asset-token',
        ...this.assetTokenFor(other, 'expiresAt'),
        role: other.role,
        ...this.keptRoleOf(other),
      });
    }
  }

  /**
   * Answers a client's catalog. What the server lacks or holds an older version of, it asks to be
   * sent; what was deleted, the client is made to delete; and what the seat cannot see, the client is
   * made to take back.
   * What is newer on the server, the client comes to get after seeing the server's catalog.
   */
  private answerCatalog(data: unknown, seat: Seat, reply: Reply): void {
    const parsed = safeParse(catalogSchema, data);
    if (!parsed.success) return;
    for (const { identifier, version } of parsed.output) {
      if (this.store.isDeleted(identifier)) {
        reply(SyncEvent.DELETE, { aliasName: '', identifier });
        continue;
      }
      // What has no view yet (its parent has not come) is taken back too until it has one. Once it has
      // one and can be seen, it is handed over.
      const kind = this.kindOf(identifier, seat);
      if (kind === 'hidden' || (kind === 'pending' && seat.role !== 'gm')) {
        reply(AuthorityEvent.WITHDRAW, { identifier });
        if (kind === 'pending') {
          const withdrawn = this.withdrawnPending.get(seat.userId) ?? new Set<string>();
          this.withdrawnPending.set(seat.userId, withdrawn.add(identifier));
        }
        continue;
      }
      const stored = this.store.entryOf(identifier);
      if (!stored || stored.majorVersion + stored.minorVersion < version) {
        reply(SyncEvent.REQUEST, identifier);
      }
    }
  }

  /**
   * Sends back what was asked for, in the form shown to that seat. What was deleted is answered with
   * DELETE, and what is not here or not shown to the seat with WITHDRAW, so that the seat stops
   * waiting for it. What waits for its parent is handed over once the parent comes.
   */
  private answerRequest(data: unknown, seat: Seat, reply: Reply): void {
    const parsed = safeParse(requestSchema, data);
    if (!parsed.success) return;
    const identifier = parsed.output;
    if (this.store.isDeleted(identifier)) {
      this.noteToldGone(seat.peerId, identifier);
      reply(SyncEvent.DELETE, { aliasName: '', identifier });
      return;
    }
    const view = this.viewOf(identifier, seat);
    if (view) reply(SyncEvent.UPDATE, view);
    else if (!this.store.entryOf(identifier) || this.kindOf(identifier, seat) === 'hidden') {
      reply(AuthorityEvent.WITHDRAW, { identifier });
    }
  }

  /**
   * The catalog shown to that seat, leaving out what is not shown. At least one is sent even when it
   * is empty, so that the client can tell the catalog has all been sent.
   */
  private catalogEvents(seat: Seat): EventContext[] {
    const catalog = this.store.catalog().flatMap((item) => {
      const kind = this.kindOf(item.identifier, seat);
      if (!delivered(kind)) return [];
      if (kind === 'full') return [item];
      // It carries the version lower than the real one, the same as when the masked form is handed
      // over.
      const entry = this.store.entryOf(item.identifier) as StoredEntry;
      return [{ ...item, version: entry.majorVersion + maskedMinor(entry.minorVersion) }];
    });
    const events = [fromAuthority(SyncEvent.CATALOG, catalog.slice(0, CATALOG_BATCH))];
    for (let start = CATALOG_BATCH; start < catalog.length; start += CATALOG_BATCH) {
      events.push(fromAuthority(SyncEvent.CATALOG, catalog.slice(start, start + CATALOG_BATCH)));
    }
    return events;
  }

  // ---- Sending ----

  private post(conn: C, message: ServerMessage): void {
    this.sendFrame(conn, encodeFrame(message));
  }

  private broadcast(exclude: C | undefined, message: ServerMessage): void {
    const frame = encodeFrame(message);
    for (const { conn } of this.seats(exclude)) this.sendFrame(conn, frame);
  }

  private sendFrame(conn: C, frame: Uint8Array): void {
    this.host.send(conn, frame);
  }

  // ---- Store ----

  private scheduleFlush(exclude?: C): void {
    this.setStorage('pending', this.storage.savedAt, exclude);
    this.flushTimer ??= setTimeout(() => this.flushNow(), FLUSH_DELAY_MS);
  }

  private setStorage(state: RoomStorageStatus['state'], savedAt: number | null, exclude?: C): void {
    if (state === this.storage.state) return;
    this.storage = { state, savedAt };
    this.broadcast(exclude, { type: 'storage', ...this.storage });
  }

  private finishFlush(dropped: boolean): void {
    this.flushing--;
    if (dropped) this.setStorage('failed', this.storage.savedAt);
    else if (!this.flushing && !this.store.hasPending) this.setStorage('saved', Date.now());
  }

  /**
   * Writes the gathered changes without waiting. It is also called before the room server lets go
   * of the room (in the Vercel version, when the last one leaves). How many were written is logged
   * all together, at intervals.
   */
  flushNow(): void {
    this.stopFlushing();
    const now = Date.now();
    if (this.flushTally.count === 0) this.flushTally.since = now;
    const pending = this.store.hasPending;
    const { count, dropped } = this.store.flush();
    this.flushTally.count += count;
    if (pending) {
      this.flushing++;
      if (typeof dropped === 'boolean') this.finishFlush(dropped);
      else this.host.defer(dropped.then((failed) => this.finishFlush(failed)));
    }
    if (now - this.flushTally.since >= FLUSH_TALLY_MS || this.seats().length === 0) {
      this.host.record('flush', '', this.flushTally.count);
      this.flushTally = { count: 0, since: now };
    }
  }
}
