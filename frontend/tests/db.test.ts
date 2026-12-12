import { beforeEach, describe, expect, it } from 'vitest';
import * as db from '../src/lib/db';
import type { Item, HistoryEntry } from '../src/lib/db';

function makeItem(overrides: Partial<Item> = {}): Item {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? crypto.randomUUID(),
    name: overrides.name ?? 'koffie',
    name_key: overrides.name_key ?? 'koffie',
    quantity: overrides.quantity ?? null,
    note: overrides.note ?? null,
    status: overrides.status ?? 'active',
    staple: overrides.staple ?? false,
    tombstone: overrides.tombstone ?? false,
    created_by: 'test',
    created_at: now,
    updated_at: now,
    rev: overrides.rev ?? 1,
    ticked: overrides.ticked ?? false,
    ticked_at: null,
    local_created_at: now,
    ...overrides,
  } as Item;
}

describe('enqueueOutbox reactive-entry clone guard (DataCloneError hotfix)', () => {
  it('accepts a Proxy-wrapped entry ($state value) and stores a plain row', async () => {
    const entry = {
      op: 'trip',
      trip: { id: 't-1', list_id: 'default', decisions: [{ item_id: 'i-1', outcome: 'bought' }] },
      ts: '2026-12-12T10:00:00.000Z',
    };
    // Svelte 5 exposes $state values as deep Proxies; IDB cannot
    // structured-clone Proxies (DataCloneError) — enqueueOutbox must sanitize.
    const proxied = new Proxy(entry, {}) as Parameters<typeof db.enqueueOutbox>[0];
    const stored = await db.enqueueOutbox(proxied);
    expect(stored.seq).toBe(1);
    const rows = await db.getOutbox();
    expect(rows).toHaveLength(1);
    expect(rows[0].op).toBe('trip');
  });
});

describe('db (T010)', () => {
  beforeEach(async () => {
    await db.resetForTests();
  });

  it('initializes and round-trips an item', async () => {
    await db.initDb();
    const item = makeItem();
    await db.putItem(item);
    const got = await db.getItem(item.id);
    expect(got?.name).toBe('koffie');
    expect(got?.staple).toBe(false);
  });

  it('keeps outbox entries in enqueue order (queue order == seq order)', async () => {
    await db.initDb();
    const e1 = await db.enqueueOutbox({
      op: 'upsert_item',
      item: { id: 'a', name: 'melk', list_id: 'list-1' },
      fields: ['name'],
      ts: new Date().toISOString(),
    });
    const e2 = await db.enqueueOutbox({
      op: 'upsert_item',
      item: { id: 'b', name: 'brood', list_id: 'list-1' },
      fields: ['name'],
      ts: new Date().toISOString(),
    });
    const e3 = await db.enqueueOutbox({
      op: 'trip',
      trip: { id: 't1', list_id: 'list-1', decisions: [] },
      ts: new Date().toISOString(),
    });

    const outbox = await db.getOutbox();
    expect(outbox.map((e) => e.seq)).toEqual([e1.seq, e2.seq, e3.seq]);
    expect(outbox[0].op).toBe('upsert_item');
    expect(outbox[2].op).toBe('trip');
  });

  it('deletes confirmed outbox seqs only', async () => {
    await db.initDb();
    const e1 = await db.enqueueOutbox({
      op: 'upsert_item',
      item: { id: 'a', list_id: 'list-1' },
      fields: [],
      ts: new Date().toISOString(),
    });
    await db.enqueueOutbox({
      op: 'upsert_item',
      item: { id: 'b', list_id: 'list-1' },
      fields: [],
      ts: new Date().toISOString(),
    });
    await db.deleteOutboxSeqs([e1.seq!]);
    const left = await db.getOutbox();
    expect(left).toHaveLength(1);
    expect((left[0] as { item: { id: string } }).item.id).toBe('b');
  });

  it('updates queued entries (used for merged_into remapping)', async () => {
    await db.initDb();
    const e = await db.enqueueOutbox({
      op: 'upsert_item',
      item: { id: 'old', name: 'melk', list_id: 'list-1' },
      fields: ['name'],
      ts: new Date().toISOString(),
    });
    await db.updateOutboxEntry({
      ...e,
      item: { ...(e as unknown as { item: Record<string, unknown> }).item, id: 'survivor' },
    } as typeof e);
    const outbox = await db.getOutbox();
    expect(outbox).toHaveLength(1);
    expect((outbox[0] as { item: { id: string } }).item.id).toBe('survivor');
    expect(outbox[0].seq).toBe(e.seq);
  });

  it('gets and sets arbitrary state (watermark, tokens)', async () => {
    await db.initDb();
    await db.setState('watermark', 142);
    await db.setState('session', { access_token: 'tok', sub: 'u1' });
    const wGot = await db.getState<number>('watermark');
    const sGot = await db.getState<{ sub: string }>('session');
    expect(wGot).toBe(142);
    expect(sGot?.sub).toBe('u1');
    expect(await db.getState('missing')).toBeNull();
  });

  it('stores and deletes history entries', async () => {
    await db.initDb();
    const h: HistoryEntry = {
      id: 'h1',
      item_id: 'i1',
      name: 'koffie',
      quantity: '2x',
      note: null,
      outcome: 'bought',
      staple_snapshot: true,
      actor: 'sub',
      occurred_at: new Date().toISOString(),
      rev: 10,
    };
    await db.putHistory(h);
    expect((await db.getAllHistory()).map((x) => x.id)).toEqual(['h1']);
    await db.deleteHistory('h1');
    expect(await db.getAllHistory()).toHaveLength(0);
  });

  it('clears everything (test isolation helper)', async () => {
    await db.initDb();
    await db.putItem(makeItem());
    await db.setState('watermark', 9);
    await db.clearStores();
    expect(await db.getAllItems()).toHaveLength(0);
    expect(await db.getState<number>('watermark')).toBeNull();
  });

  it('v1→v2 upgrade keeps queued outbox entries and adds the lists store once', async () => {
    // Start from a REAL v1 database (pre-lists schema), seeded with a queued
    // mutation, the way an app updated from the single-list build looks.
    await db.deleteDatabaseForTests();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('shoplist', 1);
      req.onupgradeneeded = () => {
        const v1 = req.result;
        const items = v1.createObjectStore('items', { keyPath: 'id' });
        items.createIndex('by_rev', 'rev');
        items.createIndex('by_status', 'status');
        const history = v1.createObjectStore('history', { keyPath: 'id' });
        history.createIndex('by_occurred_at', 'occurred_at');
        history.createIndex('by_rev', 'rev');
        v1.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        v1.createObjectStore('state');
      };
      req.onsuccess = () => {
        const v1 = req.result;
        const tx = v1.transaction(['outbox', 'state'], 'readwrite');
        tx.objectStore('outbox').add({
          op: 'upsert_item',
          item: { id: 'queued-a', name: 'melk', list_id: 'legacy-list' },
          fields: ['name'],
          ts: new Date().toISOString(),
        });
        // A7 — state rows a v1 device could be carrying: watermark, an
        // in-flight session, queued history X-deletes, a list pointer.
        tx.objectStore('state').put(777, 'watermark');
        tx.objectStore('state').put({ access_token: 'tok', sub: 'u1' }, 'session');
        tx.objectStore('state').put(['h-del-1'], 'pending_history_deletes');
        tx.objectStore('state').put('legacy-list', 'active_list');
        tx.oncomplete = () => {
          v1.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    // initDb opens at DB_VERSION=3 → the v1→v2 migration runs (plus the v3
    // index retirement below).
    await db.initDb();

    // 1. the queued mutation SURVIVED the migration (never dropped by an upgrade)
    const outbox = await db.getOutbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0].seq).toBe(1);
    expect((outbox[0] as { item: { id: string } }).item.id).toBe('queued-a');

    // 2. the lists store now exists exactly once (empty, usable)
    expect(await db.getAllLists()).toEqual([]);
    await db.putList({
      id: 'l1',
      name: 'Boodschappen',
      created_by: null,
      created_at: new Date().toISOString(),
      tombstone: false,
      rev: 0,
      sort_order: 0,
    });
    expect(await db.getAllLists()).toHaveLength(1);

    // 3. A7 — the watermark is gone (full watermark-0 resync next pull)…
    expect(await db.getState('watermark')).toBeNull();
    expect(await db.getState('upstream_watermark')).toBeNull();
    expect(await db.getState('active_list')).toBeNull();
    // …but 'session' and 'pending_history_deletes' SURVIVED the upgrade
    const session = await db.getState<{ sub: string }>('session');
    expect(session?.sub).toBe('u1');
    expect(await db.getState<string[]>('pending_history_deletes')).toEqual(['h-del-1']);

    // 4. the outbox keeps accepting new entries after the upgrade
    const e2 = await db.enqueueOutbox({
      op: 'upsert_item',
      item: { id: 'queued-b', name: 'brood', list_id: 'legacy-list' },
      fields: ['name'],
      ts: new Date().toISOString(),
    });
    expect(await db.getOutbox()).toHaveLength(2);
    expect(e2.seq).toBe(2);
  });

  it('v2→v3 upgrade retires the never-queried indexes and keeps every store and row', async () => {
    // Start from a REAL v2 database (the pre-v3 schema: stores WITH the query
    // indexes + the lists store), seeded the way an app at wave-1 looks.
    await db.deleteDatabaseForTests();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('shoplist', 2);
      req.onupgradeneeded = () => {
        const v2 = req.result;
        const items = v2.createObjectStore('items', { keyPath: 'id' });
        items.createIndex('by_rev', 'rev');
        items.createIndex('by_status', 'status');
        const history = v2.createObjectStore('history', { keyPath: 'id' });
        history.createIndex('by_occurred_at', 'occurred_at');
        history.createIndex('by_rev', 'rev');
        v2.createObjectStore('lists', { keyPath: 'id' });
        v2.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        v2.createObjectStore('state');
      };
      req.onsuccess = () => {
        const v2 = req.result;
        const tx = v2.transaction(['items', 'lists', 'outbox', 'state'], 'readwrite');
        tx.objectStore('items').put({
          id: 'i-1',
          name: 'koffie',
          name_key: 'koffie',
          quantity: null,
          note: null,
          status: 'active',
          staple: false,
          tombstone: false,
          created_by: 'test',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          rev: 3,
          list_id: 'l1',
          sort_order: 0,
          ticked: false,
          ticked_at: null,
          local_created_at: new Date().toISOString(),
        });
        tx.objectStore('lists').put({
          id: 'l1',
          name: 'Boodschappen',
          created_by: null,
          created_at: new Date().toISOString(),
          tombstone: false,
          rev: 1,
          sort_order: 0,
        });
        tx.objectStore('outbox').add({
          op: 'trip',
          trip: { id: 't1', list_id: 'l1', decisions: [] },
          ts: new Date().toISOString(),
        });
        tx.objectStore('state').put(42, 'watermark');
        tx.oncomplete = () => {
          v2.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    // initDb opens at DB_VERSION=3 → the v2→v3 index retirement runs
    await db.initDb();

    // 1. data in EVERY store survived untouched
    expect((await db.getItem('i-1'))?.name).toBe('koffie');
    expect((await db.getItem('i-1'))?.rev).toBe(3);
    expect((await db.getAllLists()).map((l) => l.id)).toEqual(['l1']);
    const outbox = await db.getOutbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0].seq).toBe(1);
    expect(await db.getState<number>('watermark')).toBe(42);

    // 2. the stores still work read-write after the retirement
    await db.putItem(makeItem({ id: 'i-2', name: 'thee', rev: 4 }));
    expect((await db.getAllItems()).map((i) => i.id).sort()).toEqual(['i-1', 'i-2']);

    // 3. the retired indexes are GONE (raw schema check on a second connection
    // to the same, now-v3 database)
    const raw = await new Promise<{ items: string[]; history: string[] }>((resolve, reject) => {
      const req = indexedDB.open('shoplist'); // open existing at its current version
      req.onsuccess = () => {
        const d = req.result;
        const names = (store: string) =>
          Array.from(d.transaction(store, 'readonly').objectStore(store).indexNames).map(String);
        const res = { items: names('items'), history: names('history') };
        d.close();
        resolve(res);
      };
      req.onerror = () => reject(req.error);
    });
    expect(raw.items).toEqual([]);
    expect(raw.history).toEqual([]);
  });
});
