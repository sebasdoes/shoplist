// T010 — IndexedDB per data-model.md client sync_state.
// Stores: items, history, outbox (mutations with client uuids),
// state (watermark, tokens, pending flags).
// Wave-2 (schema v3): never-queried indexes retired (v3 upgrade deleteIndex's
// them); per-store CRUD via one typed factory instead of ~25 wrappers.
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { WireItemMutation, WireTrip, WireCreateList, WireOutcome } from './wire-types';
import { logBreadcrumb } from './log';

export type ItemStatus = 'active' | 'completed' | 'dropped';

export interface Item {
  id: string;
  name: string;
  name_key: string;
  quantity: string | null;
  note: string | null;
  status: ItemStatus;
  staple: boolean;
  tombstone: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
  rev: number;
  /** Owning list (schema v2). Required for every push mutation. */
  list_id: string;
  /** feature-004 (schema v4): display order for the list's active queue,
   * lower renders first. Server-assigned on reorder; new items get min−1.
   * Rides the row — no structural IDB change; missing values read as 0. */
  sort_order: number;
  /**
   * Tick state (schema v6: `items.ticked` / `ticked_at` server columns + wire
   * fields). Still feeds Trip done, but the pair now ALSO rides the
   * upsert_item field-set so ticks sync cross-device.
   */
  ticked: boolean;
  ticked_at: string | null;
  /** Local-only: client-side creation timestamp for fresher() ordering. */
  local_created_at: string;
}

/** T006 — lists store (schema v2), mirroring the server `lists` table. */
export interface List {
  id: string;
  name: string; // trimmed, ≤100 chars, NOT unique
  created_by: string | null;
  created_at: string;
  tombstone: boolean;
  rev: number;
  sort_order: number;
}

/** Fixed uuid of the migration-seeded default list (data-model.md). */
export const DEFAULT_LIST_ID = '00000000-0000-4000-8000-000000000001';

export interface HistoryEntry {
  id: string;
  item_id: string | null;
  name: string;
  quantity: string | null;
  note: string | null;
  outcome: 'bought' | 'not_bought';
  staple_snapshot: boolean;
  actor: string;
  occurred_at: string;
  rev: number;
}

export type TripOutcome = WireOutcome;
export interface TripDecision {
  item_id: string;
  outcome: TripOutcome;
}
/** Shared with api.ts via wire-types.ts. */
export type PushTrip = WireTrip;
export type OutboxItemMutation = WireItemMutation;
export type CreateListPayload = WireCreateList;

interface OutboxCommon {
  ts: string;
  seq?: number;
}

export type OutboxEntry =
  | ({ op: 'upsert_item'; item: OutboxItemMutation; fields: string[] } & OutboxCommon) // research D2
  | ({ op: 'trip'; trip: PushTrip } & OutboxCommon)
  // T011 — list ops ride the SAME outbox (FR-022)
  | ({ op: 'create_list'; list: CreateListPayload } & OutboxCommon)
  | ({ op: 'delete_list'; list_id: string } & OutboxCommon)
  // feature-003 — full household-wide ordering, one op (schema v3)
  | ({ op: 'reorder_lists'; order: string[] } & OutboxCommon)
  // feature-004 — FLAT wire shape: order is a COMPLETE unticked active set;
  // ticked rows keep their sort_order.
  | ({ op: 'reorder_items'; list_id: string; order: string[] } & OutboxCommon);

export type OutboxStored = OutboxEntry & { seq: number };

interface ShoplistDB extends DBSchema {
  items: { key: string; value: Item };
  history: { key: string; value: HistoryEntry };
  lists: { key: string; value: List };
  outbox: { key: number; value: OutboxStored }; // auto-increment seq == queue order
  state: { key: string; value: unknown };
}

const DB_NAME = 'shoplist';
const DB_VERSION = 3;
/** Retired in schema v3 — no consumer ever queried them. */
const RETIRED_INDEXES: { store: 'items' | 'history'; name: string }[] = [
  { store: 'items', name: 'by_rev' },
  { store: 'items', name: 'by_status' },
  { store: 'history', name: 'by_occurred_at' },
  { store: 'history', name: 'by_rev' },
];

let dbp: Promise<IDBPDatabase<ShoplistDB>> | null = null;

/** A4 — one delayed retry after a failed open (e.g. a transiently blocked
 * upgrade); re-arms `dbp` so later operations connect on their own. */
let retryPending = false;
const DB_RETRY_MS = 1000;

function openShoplistDb(): Promise<IDBPDatabase<ShoplistDB>> {
  return openDB<ShoplistDB>(DB_NAME, DB_VERSION, {
    upgrade(db, oldVersion, _newVersion, tx) {
      if (oldVersion < 1) {
        db.createObjectStore('items', { keyPath: 'id' });
        db.createObjectStore('history', { keyPath: 'id' });
        db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        db.createObjectStore('state');
      }
      // T006 — v1→v2: add `lists` (guarded: a later bump must not ConstraintError).
      // Existing DBs only hold mirrored subsets, so item/history mirrors are
      // cleared and the watermark keys reset → full watermark-0 snapshot,
      // forcing one (lists included). The OUTBOX is NOT cleared — queued
      // FR-022 mutations survive every upgrade (per-field overlay in
      // pullChanges leaves locally-pending edits intact).
      // A7 — state is NOT wiped wholesale: 'session' and
      // 'pending_history_deletes' are preserved across the upgrade.
      if (!db.objectStoreNames.contains('lists')) {
        db.createObjectStore('lists', { keyPath: 'id' });
      }
      if (oldVersion >= 1 && oldVersion < 2) {
        tx.objectStore('items').clear();
        tx.objectStore('history').clear();
        const state = tx.objectStore('state');
        state.delete('watermark');
        state.delete('upstream_watermark'); // legacy key name, if ever written
        state.delete('active_list'); // stale pointer — re-resolve (FR-020)
      }
      // schema v3 — retire indexes off every DB that may carry them
      // (v1-created stores had them too; guarded for safety).
      if (oldVersion >= 1) {
        for (const { store, name } of RETIRED_INDEXES) {
          const os = tx.objectStore(store);
          if (Array.from(os.indexNames as ArrayLike<string>).includes(name)) os.deleteIndex(name);
        }
      }
    },
  });
}

export function initDb(): Promise<IDBPDatabase<ShoplistDB>> {
  if (!dbp) {
    dbp = openShoplistDb().catch((err) => {
      dbp = null;
      void logBreadcrumb(
        `db-open-failed ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
      );
      if (!retryPending) {
        retryPending = true;
        setTimeout(() => {
          retryPending = false;
          dbp = openShoplistDb();
        }, DB_RETRY_MS);
      }
      throw err;
    });
  }
  return dbp;
}

// ---- per-store CRUD factory (items / history / lists share one shape) ----

function crud<S extends 'items' | 'history' | 'lists'>(store: S) {
  type Value = ShoplistDB[S]['value'];
  return {
    getAll: async (): Promise<Value[]> => (await initDb()).getAll(store),
    getOne: async (id: string): Promise<Value | undefined> => (await initDb()).get(store, id),
    put: async (value: Value): Promise<void> => {
      await (await initDb()).put(store, value);
    },
    putMany: async (values: Value[]): Promise<void> => {
      const db = await initDb();
      const tx = db.transaction(store, 'readwrite');
      for (const value of values) tx.store.put(value);
      await tx.done;
    },
    remove: async (id: string): Promise<void> => {
      await (await initDb()).delete(store, id);
    },
  };
}

const itemsCrud = crud('items');
const historyCrud = crud('history');
const listsCrud = crud('lists');

// ---- items ----
export const getAllItems = itemsCrud.getAll;
export const getItem = itemsCrud.getOne;
export const putItem = itemsCrud.put;
export const putItems = itemsCrud.putMany;
export const deleteItemDoc = itemsCrud.remove;
// ---- history ----
export const getAllHistory = historyCrud.getAll;
export const getHistoryEntry = historyCrud.getOne;
export const putHistory = historyCrud.put;
export const deleteHistory = historyCrud.remove;
// ---- lists ----
export const getAllLists = listsCrud.getAll;
export const getList = listsCrud.getOne;
export const putList = listsCrud.put;
export const putLists = listsCrud.putMany;

// ---- outbox (queue order = seq order; mutations persist BEFORE network) ----

export async function enqueueOutbox(entry: OutboxEntry): Promise<OutboxStored> {
  // feature-009 hotfix: callers may hand in Svelte 5 $state values (reactive
  // proxies from component state, e.g. the trip sheet's decisions array).
  // Proxies are NOT structured-cloneable — IDBObjectStore.add throws
  // DataCloneError and the mutation is silently lost (trip done on-device,
  // verified by breadcrumb trap). The entry shape is strings/numbers/arrays
  // only, so a JSON round-trip is lossless and yields plain objects.
  const plain = JSON.parse(JSON.stringify(entry)) as OutboxEntry;
  const db = await initDb();
  const seq = await db.add('outbox', plain as OutboxStored);
  return { ...plain, seq } as OutboxStored;
}

/** All queued entries in enqueue order. */
export async function getOutbox(): Promise<OutboxStored[]> {
  const all = await (await initDb()).getAll('outbox');
  return all.sort((a, b) => a.seq - b.seq);
}

export async function updateOutboxEntry(entry: OutboxStored): Promise<void> {
  await (await initDb()).put('outbox', entry);
}

export async function deleteOutboxSeqs(seqs: number[]): Promise<void> {
  if (seqs.length === 0) return;
  const db = await initDb();
  const tx = db.transaction('outbox', 'readwrite');
  for (const seq of seqs) tx.store.delete(seq);
  await tx.done;
}

// ---- state (watermark, tokens, pending flags) ----

export async function getState<T>(key: string): Promise<T | null> {
  const value = await (await initDb()).get('state', key);
  return (value ?? null) as T | null;
}

export async function setState(key: string, value: unknown): Promise<void> {
  await (await initDb()).put('state', value as never, key);
}

// ---- test helpers ----

export async function clearStores(): Promise<void> {
  const db = await initDb();
  const stores = ['items', 'history', 'lists', 'outbox', 'state'] as const;
  const tx = db.transaction([...stores], 'readwrite');
  for (const store of stores) tx.objectStore(store).clear();
  await tx.done;
}

export async function resetForTests(): Promise<void> {
  await deleteDatabaseForTests();
  await initDb();
}

/** Closes the module connection and deletes the whole DB (no re-open). */
export async function deleteDatabaseForTests(): Promise<void> {
  if (dbp) {
    await dbp.then((db) => db.close());
    dbp = null;
  }
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('deleteDatabase blocked — leaked connection'));
  });
}
