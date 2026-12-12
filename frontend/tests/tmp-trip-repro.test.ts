// TMP repro: completeTrip + flushOutbox against the real modules (fake IDB).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as db from '../src/lib/db';
import type { Item } from '../src/lib/db';
import { completeTrip, loadStoresFromDb } from '../src/lib/stores';
import { configureTestApi } from './helpers';

beforeEach(configureTestApi);

function seed(overrides: Partial<Item> & { id: string }): Item {
  const now = '2026-12-12T10:00:00.000Z';
  return {
    id: overrides.id,
    list_id: 'default',
    name: overrides.name ?? 'x',
    name_key: overrides.name ?? 'x',
    quantity: overrides.quantity ?? null,
    note: overrides.note ?? null,
    status: overrides.status ?? 'active',
    staple: overrides.staple ?? false,
    tombstone: 0,
    created_by: 'x',
    created_at: now,
    local_created_at: now,
    updated_at: now,
    rev: 1,
    sort_order: 0,
    ticked: overrides.ticked ?? false,
    ticked_at: overrides.ticked_at ?? null,
  } as Item;
}

describe('tmp trip repro', () => {
  it('completeTrip enqueues the trip and runSync pushes it', async () => {
    await db.putItem(seed({ id: 'i-a', name: 'Koffie', ticked: true, ticked_at: '2026-12-12T10:01:00Z' }));
    await db.putItem(seed({ id: 'i-b', name: 'Thee' }));
    await loadStoresFromDb();

    const tripId = await completeTrip([
      { item_id: 'i-a', outcome: 'bought' },
      { item_id: 'i-b', outcome: 'kept' },
    ]);
    console.log('TRIPID', tripId);
    const outbox = await db.getOutbox();
    console.log('OUTBOX length', outbox.length, JSON.stringify(outbox));
    expect(outbox).toHaveLength(1);
  });
});
