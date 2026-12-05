// Validation + name normalization mirroring data-model.md (identical client/server).
// quantity.ts (stepper) folded in here — same "pure, unit-tested" concern.

export const MAX_NAME = 200;
export const MAX_QUANTITY = 50;
export const MAX_NOTE = 200;

/** research D6: casefold + trim + collapse whitespace + NFKD diacritic strip. */
export function nameKey(name: string): string {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ');
}

export function validateItem(fields: {
  name: string;
  quantity: string | null;
  note: string | null;
}): string | null {
  const name = fields.name.trim();
  if (!name) return 'Name is required';
  if (name.length > MAX_NAME) return `Name must be at most ${MAX_NAME} characters`;
  if ((fields.quantity ?? '').length > MAX_QUANTITY)
    return `Quantity must be at most ${MAX_QUANTITY} characters`;
  if ((fields.note ?? '').length > MAX_NOTE) return `Note must be at most ${MAX_NOTE} characters`;
  return null;
}

/** Quantity stepper logic (pure, unit-tested): the row +/- buttons bump the
 * FIRST integer inside the free-text quantity, preserving any surrounding text
 * ("2x" -> "3x", "500g" -> "501g"). Non-numeric or already-1 quantities won't
 * go below 1 — free-form editing stays in the edit sheet. */
export function bumpQuantityText(quantity: string | null, delta: number): string | null {
  const cur = (quantity ?? '1').trim() || '1';
  const m = cur.match(/-?\d+/);
  if (!m) return cur; // no number to bump (e.g. "a lot"): edit sheet territory
  const n = Math.max(1, Number(m[0]) + delta);
  if (Number(m[0]) === n) return cur; // clamped at 1, nothing changed
  return cur.replace(m[0], String(n));
}

export function uuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  throw new Error('crypto.randomUUID unavailable');
}
