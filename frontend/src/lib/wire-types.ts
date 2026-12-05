// Canonical wire shapes shared by db.ts (outbox entries) and api.ts (push /
// pull payloads) — one definition per contract shape instead of parallel
// Outbox*/Push* interfaces that must be kept in sync by hand.
export type WireOutcome = 'bought' | 'kept' | 'not_bought';

/** Item payload shaped exactly for POST /sync/push `upsert_item` (docs/api.md).
 * v6: the ticked/ticked_at pair rides the per-field LWW field-set like every
 * other item field — ticking is synced cross-device. */
export interface WireItemMutation {
  id: string;
  /** Owning list — REQUIRED by the v2 contract on every upsert_item. */
  list_id: string;
  name?: string;
  quantity?: string | null;
  note?: string | null;
  staple?: boolean;
  tombstone?: boolean;
  ticked?: boolean;
  /** LWW timestamp of the tick; null once the row is unticked. */
  ticked_at?: string | null;
}

/** One whole-trip mutation (T026): purchases scoped to ONE list (FR-017). */
export interface WireTrip {
  id: string;
  list_id: string;
  decisions: { item_id: string; outcome: WireOutcome }[];
}

/** create_list payload: the full list row minus server-stamped fields. */
export interface WireCreateList {
  id: string;
  name: string;
}
