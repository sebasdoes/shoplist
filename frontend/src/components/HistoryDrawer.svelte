<script lang="ts">
  import { onDestroy } from 'svelte';
  import { historyVisible, deleteHistoryEntry, undoHistoryDelete } from '../lib/stores';
  import { historySorted, activeItems, reAddFromHistory } from '../lib/stores';
  import { rankSuggestions, type Suggestion } from '../lib/rank';
  import type { HistoryEntry } from '../lib/db';
  import { useUndoToast } from '../lib/undo-toast';
  import { dialog } from '../lib/dialog';

  let { onclose }: { onclose: () => void } = $props();

  // G11 — one shared undo snackbar (5 s window, one timing source).
  const toast = useUndoToast();
  const toastMessage = toast.message;
  onDestroy(() => toast.destroy());

  // T033: X → optimistic remove + undo snackbar → DELETE (single tap, no dialog).
  function removeEntry(h: HistoryEntry) {
    void deleteHistoryEntry(h.id);
    toast.show('Entry removed', () => void undoHistoryDelete(h.id));
  }

  // ---- Quick add (QuickAdd.svelte inlined, G11/G12) ----
  // T033 — decayed-frequency ranking over the history store; not_bought and
  // names already on the list are excluded.
  const activeNameKeys = $derived(new Set($activeItems.map((i) => i.name_key)));
  const suggestions = $derived(rankSuggestions($historySorted, Date.now(), activeNameKeys));

  // ✕ tap: remove ALL history rows behind the suggestion (the chip is an
  // aggregate of every purchase with that name) — optimistic, undo via toast.
  async function removeSuggestion(s: Suggestion) {
    const ids = [...s.historyIds];
    if (ids.length === 0) return;
    for (const id of ids) {
      await deleteHistoryEntry(id);
    }
    toast.show(`Removed “${s.name}” from history`, () => {
      for (const id of ids) {
        void undoHistoryDelete(id);
      }
    });
  }
</script>

<div class="drawer" role="dialog" aria-modal="true" aria-label="History" use:dialog={{ onclose }}>
  <header class="drawer-head">
    <h2>History</h2>
    <button class="btn-ghost" onclick={onclose}>Close</button>
  </header>

  <section class="quick-add">
    <h3>Quick add</h3>
    {#if suggestions.length === 0}
      <p class="empty-hint">Suggestions appear after your first trip.</p>
    {:else}
      <ul>
        {#each suggestions as s (s.nameKey)}
          <li class="suggestion-item">
            <!-- ✕ on the left: drops the purchase from history (with undo). -->
            <button
              class="sug-del"
              aria-label="Remove {s.name} from history"
              onclick={() => void removeSuggestion(s)}>✕</button
            >
            <button class="suggestion" onclick={() => void reAddFromHistory(s)}>
              <span class="chip-name">
                {s.name}
                {#if s.staple}<span class="staple" title="Staple">★</span>{/if}
              </span>
              {#if s.quantity}<span class="qty">{s.quantity}</span>{/if}
              {#if s.note}<span class="note">{s.note}</span>{/if}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section>
    <h3 class="all">All purchases</h3>
    <ul class="history-list">
      {#each $historyVisible as entry (entry.id)}
        <li>
          <div class="entry-main">
            <span class="name">
              {entry.name}
              {#if entry.outcome === 'not_bought'}<span class="badge">not bought</span>{/if}
            </span>
            {#if entry.quantity}<span class="qty">{entry.quantity}</span>{/if}
            {#if entry.note}<span class="note">{entry.note}</span>{/if}
            <span class="when">
              {new Date(entry.occurred_at).toLocaleDateString()}
            </span>
          </div>
          <button
            class="del"
            aria-label="Delete {entry.name} from history"
            onclick={() => removeEntry(entry)}>✕</button
          >
        </li>
      {:else}
        <li class="empty-hint">No purchases yet.</li>
      {/each}
    </ul>
  </section>

  {#if $toastMessage}
    <div class="snackbar" role="status">
      {$toastMessage.text}
      <button onclick={() => toast.undo()}>Undo</button>
    </div>
  {/if}
</div>

<style>
  .drawer-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  h2 {
    margin: 0;
    font-size: 1.15rem;
  }
  h3 {
    font-size: 0.9rem;
    color: var(--muted);
    margin: 0.5rem 0 0.5rem 0;
  }
  section h3.all {
    margin-top: 1.5rem;
  }
  /* ---- quick-add chips (former QuickAdd.svelte styles) ---- */
  .quick-add ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .suggestion-item {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
  }
  .sug-del {
    background: none;
    border: 1px solid var(--line);
    border-radius: 999px;
    color: var(--muted);
    width: 1.35rem;
    height: 1.35rem;
    flex: 0 0 auto;
    padding: 0;
    line-height: 1;
    font-size: 0.75rem;
  }
  .suggestion {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.4rem;
    background: var(--surface-2);
    border: 1px solid var(--line);
    color: var(--ink);
    border-radius: 999px;
    padding: 0.4rem 0.9rem;
  }
  .chip-name {
    font-weight: 600;
  }
  .quick-add .qty {
    color: var(--brand);
    font-size: 0.8rem;
  }
  .quick-add .note {
    color: var(--muted);
    font-size: 0.8rem;
  }
  .quick-add .staple {
    color: var(--warn);
    font-size: 0.8rem;
  }
  /* ---- purchase list ---- */
  .history-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .history-list li {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    border-bottom: 1px solid var(--line);
    padding: 0.6rem 0;
  }
  .entry-main {
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.4rem;
    min-width: 0;
  }
  .name {
    font-weight: 600;
  }
  .badge {
    font-size: 0.7rem;
    color: var(--muted);
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 0 0.4rem;
  }
  .history-list .qty {
    color: var(--brand);
    font-size: 0.85rem;
  }
  .history-list .note {
    color: var(--muted);
    font-size: 0.85rem;
  }
  .when {
    color: var(--muted);
    font-size: 0.75rem;
    margin-left: auto;
  }
  .del {
    background: none;
    border: 1px solid var(--line);
    border-radius: 999px;
    color: var(--danger);
    width: 2rem;
    height: 2rem;
    flex: 0 0 auto;
  }
  .empty-hint {
    color: var(--muted);
    padding: 0.5rem 0;
  }
  /* ---- shared undo snackbar ---- */
  .snackbar {
    margin-top: 0.75rem;
    display: flex;
    align-items: center;
    gap: 1rem;
    background: var(--surface-2);
    color: var(--ink);
    border-radius: 999px;
    padding: 0.5rem 1rem;
    font-size: 0.85rem;
  }
  .snackbar button {
    background: none;
    border: none;
    color: var(--brand);
    font-weight: 600;
    padding: 0;
  }
</style>
