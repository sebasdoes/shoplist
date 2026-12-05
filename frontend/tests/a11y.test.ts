// Wave-3 a11y: SSR markup assertions (vitest env is node — actions and
// keyboard handlers run client-side only, so these pin the static dialog
// semantics present in the initial HTML).
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AddBar from '../src/components/AddBar.svelte';
import HistoryDrawer from '../src/components/HistoryDrawer.svelte';
import ItemEditSheet from '../src/components/ItemEditSheet.svelte';
import ItemRow from '../src/components/ItemRow.svelte';
import ListMenu from '../src/components/ListMenu.svelte';
import TripDoneSheet from '../src/components/TripDoneSheet.svelte';
import type { Item } from '../src/lib/db';
import { configureTestApi, seedItem } from './helpers';

beforeEach(configureTestApi);

const item = (): Item =>
  seedItem({ id: 'i-1', name: 'koffie', quantity: '2x', note: null, staple: false });

describe('dialog a11y (wave 3)', () => {
  it('ItemEditSheet renders a modal dialog root', () => {
    const { html } = render(ItemEditSheet, {
      props: {
        item: item(),
        onsave: vi.fn(),
        ondelete: vi.fn(),
        onclose: vi.fn(),
      },
    });
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Edit item"');
  });

  it('TripDoneSheet renders a modal dialog root', () => {
    const { html } = render(TripDoneSheet, {
      props: { ticked: [], unticked: [], onconfirm: vi.fn(), onclose: vi.fn() },
    });
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
  });

  it('HistoryDrawer renders a modal dialog root', () => {
    const { html } = render(HistoryDrawer, { props: { onclose: vi.fn() } });
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
  });

  it('ListMenu renders a modal drawer + closing backdrop button', () => {
    const { html } = render(ListMenu, {
      props: { onclose: vi.fn(), onsignout: vi.fn(), onhistory: vi.fn() },
    });
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('menu-backdrop');
    expect(html).toContain('aria-label="Close lists menu"');
  });
});

describe('small a11y fixes (wave 3)', () => {
  it('ItemRow quantity is a plain labeled span — no phantom spinbutton role', () => {
    const { html } = render(ItemRow, {
      props: { item: item(), ontoggle: vi.fn(), onedit: vi.fn(), onqty: vi.fn() },
    });
    expect(html).not.toContain('role="spinbutton"');
    expect(html).toContain('aria-label="Amount of koffie"');
  });

  it('AddBar wires the name input to the typeahead listbox options', () => {
    // the listbox itself renders once the user has typed (client-side state);
    // SSR pins the input→listbox wiring that lives in the static markup
    const { html } = render(AddBar, { props: { onadd: vi.fn() } });
    expect(html).toContain('aria-controls="add-typeahead"');
  });
});
