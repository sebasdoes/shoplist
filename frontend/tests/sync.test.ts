import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as db from '../src/lib/db';
import { loadStoresFromDb, addItem } from '../src/lib/stores';
import { pullChanges, initSyncTriggers, requestHistoryReconcile } from '../src/lib/sync';
import { routeFetch, seedItem, apiItemOf, configureTestApi, runSyncNow } from './helpers';

beforeEach(configureTestApi);

describe('sync loop (T020/T021)', () => {
  it('flushes the outbox in order, adopts applied, persists the watermark', async () => {
    const a = await addItem({ name: 'Melk', quantity: '2x' });
    const b = await addItem({ name: 'Brood' });
    const c = await addItem({ name: 'Eieren 6x' });

    let pushBody: unknown;
    vi.stubGlobal(
      'fetch',
      routeFetch({
        push: (body) => {
          pushBody = body;
          const items = [a, b, c];
          return Response.json({
            applied: items.map((it, i) => ({
              id: it.id,
              rev: 100 + i,
              updated_at: '2026-11-21T00:00:00Z',
              merged_into: null,
            })),
          });
        },
        pull: () => Response.json({ watermark: 103, items: [], history: [] }),
      }),
    );

    const status = await runSyncNow('test');
    expect(status).toBe('idle');

    const mutations = (pushBody as { mutations: { op: string; item?: { id: string } }[] })
      .mutations;
    expect(mutations.map((m) => (m as { item: { id: string } }).item.id)).toEqual([
      a.id,
      b.id,
      c.id,
    ]);
    // all outbox entries cleared after confirmation
    expect(await db.getOutbox()).toHaveLength(0);
    expect(await db.getState<number>('watermark')).toBe(103);
  });

  it('retains the outbox and reports a quiet error when the push fails offline (FR-014)', async () => {
    await addItem({ name: 'Melk' });
    await addItem({ name: 'Brood' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down');
      }),
    );

    const status = await runSyncNow('test');
    expect(status).toBe('error');
    expect(await db.getOutbox()).toHaveLength(2); // retained for retry
  });

  it('recovers a retained queue on the next successful sync', async () => {
    await addItem({ name: 'Melk' });

    let ok = false;
    vi.stubGlobal(
      'fetch',
      routeFetch({
        push: (body) => {
          if (!ok) throw new TypeError('still offline');
          const muts = (body as { mutations: { item: { id: string } }[] }).mutations;
          return Response.json({
            applied: muts.map((m, i) => ({
              id: m.item.id,
              rev: 50 + i,
              updated_at: '2026-11-21T00:00:00Z',
              merged_into: null,
            })),
          });
        },
        pull: () => Response.json({ watermark: 51, items: [], history: [] }),
      }),
    );

    expect(await runSyncNow('first')).toBe('error');
    expect(await db.getOutbox()).toHaveLength(1);

    ok = true;
    expect(await runSyncNow('second')).toBe('idle');
    expect(await db.getOutbox()).toHaveLength(0);
  });

  it('gates the full history reconcile (A2): skipped inside the window, forced by our own trip', async () => {
    let historyGets = 0;
    vi.stubGlobal(
      'fetch',
      routeFetch({
        push: () => Response.json({ applied: { items: [], lists: [] } }),
        pull: () => Response.json({ watermark: 1, items: [], history: [] }),
        getHistory: () => {
          historyGets++;
          return Response.json([]);
        },
      }),
    );

    // round 1: reconcile happens whenever the gate says due (first-ever or
    // >10 min since the last one — module state may already be warm here)
    expect(await runSyncNow('a')).toBe('idle');
    const afterFirst = historyGets;

    // round 2 seconds later: well inside the 10-minute window → no new GET /history
    expect(await runSyncNow('b')).toBe('idle');
    expect(historyGets).toBe(afterFirst);

    // our own trip requests an immediate reconcile (flag from completeTrip)
    requestHistoryReconcile();
    expect(await runSyncNow('c')).toBe('idle');
    expect(historyGets).toBe(afterFirst + 1);
  });

  it('confirms reorder_lists on an EXPLICIT empty applied.lists echo (A3/A5)', async () => {
    // any live list op is enough — enqueue a no-op-shaped reorder manually
    await db.enqueueOutbox({
      op: 'reorder_lists',
      order: ['l-1', 'l-2'],
      ts: new Date().toISOString(),
    });
    let pushBody: unknown;
    vi.stubGlobal(
      'fetch',
      routeFetch({
        push: (body) => {
          pushBody = body;
          // explicit `lists: []` — the authoritative-confirmation case
          return Response.json({ applied: { items: [], lists: [] } });
        },
        pull: () => Response.json({ watermark: 5, items: [], history: [] }),
      }),
    );

    expect(await runSyncNow('test')).toBe('idle');
    expect((pushBody as { mutations: { op: string }[] }).mutations.map((m) => m.op)).toContain(
      'reorder_lists',
    );
    expect(await db.getOutbox()).toHaveLength(0); // confirmed + cleared
  });

  it('pull upserts rows into IndexedDB and keeps local tick state on known rows', async () => {
    const existing = seedItem({ id: 'srv-1', name: 'koffie', ticked: true });
    await db.putItem(existing);
    await loadStoresFromDb();

    vi.stubGlobal(
      'fetch',
      routeFetch({
        pull: () =>
          Response.json({
            watermark: 30,
            items: [apiItemOf(seedItem({ id: 'srv-1', name: 'koffie', rev: 30 }))],
            history: [],
          }),
      }),
    );

    await pullChanges();
    const row = await db.getItem('srv-1');
    expect(row?.rev).toBe(30);
    expect(row?.ticked).toBe(true); // local tick survives the pull
    expect(await db.getState<number>('watermark')).toBe(30);
  });

  it('skips clobbering items covered by a locally queued trip decision', async () => {
    const item = seedItem({ id: 'srv-2', name: 'thee' });
    await db.putItem(item);
    // queue a trip "bought" for srv-2 (as completeTrip would)
    await db.enqueueOutbox({
      op: 'trip',
      trip: {
        id: crypto.randomUUID(),
        list_id: 'list-1',
        decisions: [{ item_id: 'srv-2', outcome: 'bought' }],
      },
      ts: new Date().toISOString(),
    });
    await db.putItem({ ...item, status: 'completed' }); // local transition

    vi.stubGlobal(
      'fetch',
      routeFetch({
        pull: () =>
          Response.json({ watermark: 40, items: [apiItemOf({ ...item, rev: 40 })], history: [] }),
      }),
    );

    await pullChanges();
    // local persisted transition is preserved until the server confirms the trip
    expect((await db.getItem('srv-2'))?.status).toBe('completed');
    expect((await db.getItem('srv-2'))?.rev).toBe(10);
  });

  it('registers the documented sync triggers without throwing in a bare environment', () => {
    expect(() => initSyncTriggers()).not.toThrow();
  });
});
