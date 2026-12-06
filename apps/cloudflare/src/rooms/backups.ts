import { decode, encode } from '@msgpack/msgpack';

import type { BackupFailure, BackupKind, RoomBackup, RoomBackupsResponse } from '../../contracts/protocol';
import { roomAssetKey } from '../core/assets/keys';
import { migrate } from './store';

export const BACKUPS_PREFIX = 'backups/';
export const backupPrefix = (roomKey: string) => `${BACKUPS_PREFIX}${roomKey}/`;
export const backupKey = ({ roomKey, id }: RestoreSource) => backupPrefix(roomKey) + id;

/** A restore alarm spends two R2 operations per asset, leaving room for its other work. */
export const RESTORE_BATCH = 16;
/** Leave heap space for the room engine, SQL rows and temporary MessagePack buffers. */
const MAX_SNAPSHOT_BYTES = 12 * 1024 * 1024;
const DELETE_BATCH = 1000;

export interface RestoreSource {
  roomKey: string;
  id: string;
}

interface SnapshotRoom {
  name: string;
  password_salt: ArrayBuffer | null;
  password_hash: ArrayBuffer | null;
}

interface SnapshotAsset extends Record<string, SqlStorageValue> {
  id: string;
  size: number;
}

type SnapshotValue = Exclude<SqlStorageValue, ArrayBuffer> | Uint8Array;
type TableRows = SnapshotValue[][];

const ROOM_TABLES = [
  ['seats', 'user_id, role', 'user_id'],
  ['pages', 'id, entries, data', 'id'],
  ['blobs', 'id, data', 'id'],
  ['marks', 'id, entries', 'id'],
  ['objects', 'identifier, alias, major, minor, owner, parent, view, chunks, data', 'identifier'],
  ['object_chunks', 'identifier, seq, data', 'identifier, seq'],
  ['tombstones', 'identifier, deleted_at', 'identifier'],
] as const;

interface SnapshotState {
  room: { name: string; passwordSalt: Uint8Array | null; passwordHash: Uint8Array | null };
  seats: TableRows;
  store: { variant: 'pages' | 'legacy'; rows: TableRows[] };
  assets: SnapshotAsset[];
}

type Snapshot = SnapshotState & { format: 1; takenAt: number; kind: BackupKind };

const asBinary = (value: ArrayBuffer | null) => (value === null ? null : new Uint8Array(value));
const sqlValue = (value: SnapshotValue): SqlStorageValue =>
  value instanceof Uint8Array ? new Uint8Array(value).buffer : value;

export class SnapshotTooLarge extends Error {}

function readState(sql: SqlStorage, room: SnapshotRoom): SnapshotState {
  let bytes = 4096; // Snapshot metadata, password hash and room name.
  const addBytes = (size: number): void => {
    bytes += size;
    if (bytes > MAX_SNAPSHOT_BYTES) throw new SnapshotTooLarge();
  };
  const read = ([table, columns, order]: (typeof ROOM_TABLES)[number]): TableRows => {
    const rows: TableRows = [];
    for (const row of sql.exec(`SELECT ${columns} FROM ${table} ORDER BY ${order}`).raw()) {
      addBytes(
        row.reduce<number>(
          (size, value) =>
            size +
            (typeof value === 'string'
              ? value.length * 3 + 5
              : value instanceof ArrayBuffer
                ? value.byteLength + 5
                : 9),
          5
        )
      );
      rows.push(row.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)));
    }
    return rows;
  };
  const legacy = tableExists(sql, 'objects');
  const assets: SnapshotAsset[] = [];
  for (const asset of sql.exec<SnapshotAsset>('SELECT id, size FROM asset_sizes ORDER BY id')) {
    addBytes(96); // SHA-256 identifier, size, and MessagePack map overhead.
    assets.push(asset);
  }
  return {
    room: { name: room.name, passwordSalt: asBinary(room.password_salt), passwordHash: asBinary(room.password_hash) },
    seats: read(ROOM_TABLES[0]),
    store: { variant: legacy ? 'legacy' : 'pages', rows: ROOM_TABLES.slice(legacy ? 4 : 1, legacy ? 7 : 4).map(read) },
    assets,
  };
}

export const tableExists = (sql: SqlStorage, name: string): boolean =>
  sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;

export function installSnapshot(sql: SqlStorage, bytes: ArrayBuffer): SnapshotAsset[] {
  const snapshot = decode(bytes) as Snapshot;
  if (snapshot.format !== 1) throw new Error('Unsupported room snapshot format');
  const { store } = snapshot;
  const legacy = store.variant === 'legacy';
  if (legacy) {
    sql.exec(`CREATE TABLE objects (
      identifier TEXT PRIMARY KEY, alias TEXT NOT NULL, major REAL NOT NULL, minor REAL NOT NULL,
      owner TEXT, parent TEXT NOT NULL, view TEXT, chunks INTEGER NOT NULL, data BLOB
    )`);
    sql.exec(
      'CREATE TABLE object_chunks (identifier TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (identifier, seq))'
    );
    sql.exec('CREATE TABLE tombstones (identifier TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL)');
  } else {
    migrate(sql);
  }
  const write = ([table, columns]: (typeof ROOM_TABLES)[number], rows: TableRows): void => {
    const bindings = columns
      .split(', ')
      .map(() => '?')
      .join(', ');
    for (const row of rows) sql.exec(`INSERT INTO ${table} (${columns}) VALUES (${bindings})`, ...row.map(sqlValue));
  };
  sql.exec('DELETE FROM seats');
  write(ROOM_TABLES[0], snapshot.seats);
  ROOM_TABLES.slice(legacy ? 4 : 1, legacy ? 7 : 4).forEach((table, index) => write(table, store.rows[index]));
  const { passwordSalt, passwordHash } = snapshot.room;
  sql.exec('UPDATE room SET password_salt = ?, password_hash = ?', sqlValue(passwordSalt), sqlValue(passwordHash));
  return snapshot.assets;
}

interface BackupRow extends Record<string, SqlStorageValue> {
  id: string;
  taken_at: number;
  kind: BackupKind;
  bytes: number;
}

export class RoomBackups {
  private readonly sql: SqlStorage;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly bucket: R2Bucket
  ) {
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS backups (
      id TEXT PRIMARY KEY, taken_at INTEGER NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL,
      deleting INTEGER NOT NULL DEFAULT 0
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS backup_assets (
      backup_id TEXT NOT NULL REFERENCES backups(id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL, PRIMARY KEY (backup_id, asset_id)
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS backup_assets_by_asset ON backup_assets (asset_id)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS retired_assets (id TEXT PRIMARY KEY, size INTEGER NOT NULL)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS backup_state (
      id INTEGER PRIMARY KEY CHECK (id = 1), fingerprint TEXT, pending TEXT,
      failed_at INTEGER, failure TEXT
    )`);
    this.sql.exec('INSERT OR IGNORE INTO backup_state (id) VALUES (1)');
  }

  list(): RoomBackupsResponse {
    const backups = this.sql
      .exec<BackupRow>(
        'SELECT id, taken_at, kind, bytes FROM backups WHERE deleting = 0 ORDER BY taken_at DESC, rowid DESC'
      )
      .toArray()
      .map(({ id, taken_at, kind, bytes }) => ({ id, takenAt: taken_at, kind, bytes }));
    const retiredBytes = this.sql
      .exec<{ bytes: number }>('SELECT COALESCE(SUM(size), 0) AS bytes FROM retired_assets')
      .one().bytes;
    const { failed_at, failure } = this.sql
      .exec<{ failed_at: number | null; failure: BackupFailure['reason'] | null }>(
        'SELECT failed_at, failure FROM backup_state'
      )
      .one();
    return {
      backups,
      bytes: backups.reduce((sum, backup) => sum + backup.bytes, retiredBytes),
      retiredBytes,
      ...(failed_at !== null && failure !== null ? { autoFailure: { at: failed_at, reason: failure } } : {}),
    };
  }

  /** Remembers that an automatic backup failed (null: one succeeded), for the owner to see. */
  noteAutoFailure(failure: BackupFailure | null): void {
    this.sql.exec('UPDATE backup_state SET failed_at = ?, failure = ?', failure?.at ?? null, failure?.reason ?? null);
  }

  has(id: string): boolean {
    return this.sql.exec('SELECT 1 FROM backups WHERE id = ? AND deleting = 0', id).toArray().length > 0;
  }

  manualCount(): number {
    return this.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM backups WHERE kind = 'manual' AND deleting = 0")
      .one().count;
  }

  references(id: string): boolean {
    return this.sql.exec('SELECT 1 FROM backup_assets WHERE asset_id = ? LIMIT 1', id).toArray().length > 0;
  }

  take(roomKey: string, room: SnapshotRoom, kind: 'manual'): Promise<RoomBackup>;
  take(roomKey: string, room: SnapshotRoom, kind: 'auto'): Promise<RoomBackup | null>;
  async take(roomKey: string, room: SnapshotRoom, kind: BackupKind): Promise<RoomBackup | null> {
    const data = readState(this.sql, room);
    // For automatic backups, the fingerprint excludes the kind and the date.
    const encoded = encode(data);
    const hash = await crypto.subtle.digest('SHA-256', encoded as Uint8Array<ArrayBuffer>);
    const fingerprint = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const previous = this.sql
      .exec<{ fingerprint: string | null; pending: string | null }>('SELECT fingerprint, pending FROM backup_state')
      .one();
    if (previous.pending !== null) {
      await this.bucket.delete(backupKey({ roomKey, id: previous.pending }));
      this.sql.exec('UPDATE backup_state SET pending = NULL');
    }
    if (kind === 'auto' && previous.fingerprint === fingerprint) return null;

    const id = crypto.randomUUID().replaceAll('-', '');
    const takenAt = Date.now();
    const snapshot = encode({ format: 1, takenAt, kind, ...data } satisfies Snapshot);
    const bytes = snapshot.byteLength;
    this.sql.exec('UPDATE backup_state SET pending = ?', id);
    await this.bucket.put(backupKey({ roomKey, id }), snapshot);
    this.storage.transactionSync(() => {
      this.sql.exec('INSERT INTO backups (id, taken_at, kind, bytes) VALUES (?, ?, ?, ?)', id, takenAt, kind, bytes);
      for (const { id: assetId } of data.assets) {
        this.sql.exec('INSERT INTO backup_assets VALUES (?, ?)', id, assetId);
      }
      this.sql.exec('UPDATE backup_state SET fingerprint = ?, pending = NULL', fingerprint);
    });
    return { id, takenAt, kind, bytes };
  }

  remove(ids: string[]): void {
    this.storage.transactionSync(() => {
      for (const id of ids) this.sql.exec('UPDATE backups SET deleting = 1 WHERE id = ?', id);
    });
  }

  private async collectSnapshots(roomKey: string): Promise<boolean> {
    const ids = this.sql
      .exec<{ id: string }>('SELECT id FROM backups WHERE deleting = 1 LIMIT ?', DELETE_BATCH)
      .toArray()
      .map(({ id }) => id);
    if (ids.length !== 0) {
      await this.bucket.delete(ids.map((id) => backupKey({ roomKey, id })));
      this.storage.transactionSync(() => {
        for (const id of ids) this.sql.exec('DELETE FROM backups WHERE id = ?', id);
      });
    }
    return ids.length === DELETE_BATCH;
  }

  prune(keep: number, pinned: string[]): boolean {
    const ids = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM backups WHERE kind = 'auto' AND deleting = 0 ORDER BY taken_at DESC, rowid DESC LIMIT ? OFFSET ?",
        DELETE_BATCH,
        keep
      )
      .toArray()
      .map(({ id }) => id);
    const deletable = ids.filter((id) => !pinned.includes(id));
    this.remove(deletable);
    return ids.length !== deletable.length || ids.length === DELETE_BATCH;
  }

  async collect(roomKey: string): Promise<boolean> {
    const moreSnapshots = await this.collectSnapshots(roomKey);
    const assets = this.sql
      .exec<{ id: string }>(
        'SELECT id FROM retired_assets WHERE NOT EXISTS (SELECT 1 FROM backup_assets WHERE asset_id = id) LIMIT ?',
        DELETE_BATCH
      )
      .toArray();
    if (assets.length === 0) return moreSnapshots;
    await this.bucket.delete(assets.map(({ id }) => roomAssetKey(roomKey, id)));
    this.storage.transactionSync(() => {
      for (const { id } of assets) this.sql.exec('DELETE FROM retired_assets WHERE id = ?', id);
    });
    return moreSnapshots || assets.length === DELETE_BATCH;
  }
}
