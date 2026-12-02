// Show me recipes for the Features drawer's Table data items (grid, filters, editing, keys, insights, inspector).
// Merged into RECIPES in recipes.ts; see that file for the Recipe contract.
//
// Each one opens a table, rings the control it is about, then (in `after`)
// uses it the way a visitor would — double-click a cell, right-click a row,
// pick an operator — ringing each thing that opens. Staged edits are never
// saved: the tour stops at the save bar or the review modal, and the tab (with
// its staged changes) is closed by the next Show me.

import { appFrame } from "../bridge";
import { app, BILLING, open, SHOP, sleep, store, waitFor, type Recipe } from "./recipes";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Bumped by every undo, so a still-running `after` stops acting. */
let gen = 0;

/** Sleep, then whether this tour is still the one showing. */
async function nap(ms: number, g: number): Promise<boolean> {
  await sleep(ms);
  return g === gen;
}

const ring = (target: string) => void app.spotlight(target);

/** Wait for a target to show (false after `ms`). */
const shows = (target: string, ms = 3000) =>
  waitFor(() => app.has(target), ms).catch(() => false as const);

/** Tabs and workspaces an `after` opened (the swap only tracks `run`'s). */
let extraTabs: [string, string][] = [];
let extraWorkspaces: string[] = [];

/** Run `fn`, remembering any tab or workspace it opens so undo can close it. */
function tracked(fn: () => void): void {
  const before = new Map(
    store().workspaces.map((w) => [w.id, new Set((w.ui.tabs ?? []).map((t) => t.id))]),
  );
  fn();
  for (const w of store().workspaces) {
    const had = before.get(w.id);
    if (!had) extraWorkspaces.push(w.id);
    else for (const t of w.ui.tabs ?? []) if (!had.has(t.id)) extraTabs.push([w.id, t.id]);
  }
}

/** Shared undo: stop the tour, close menus/dialogs and what `after` opened. */
function cleanup(): void {
  gen++;
  if (app.has(".tabmenu-overlay")) app.click(".tabmenu-overlay");
  if (app.hasOverlay()) app.dismissOverlays();
  const ws = () => store().workspaces;
  for (const [wsId, tabId] of extraTabs) {
    if (!ws().some((w) => w.id === wsId)) continue;
    store().setActive(wsId);
    store().closeTab(tabId);
  }
  for (const id of extraWorkspaces) {
    const w = ws().find((x) => x.id === id);
    if (!w) continue;
    store().closeWorkspace(id);
    app.forgetSession(w.saved.id);
  }
  extraTabs = [];
  extraWorkspaces = [];
}

const MARK = "data-demo-cell";
const MARKED = `[${MARK}="1"]`;

/**
 * Mark the visible grid's cell in column `col`, `row` rows down (counting
 * staged new rows only when `staged`), and return a target naming it. Grid
 * cells carry no column attribute, so this maps the header's position.
 */
function cell(col: string, row = 0, staged = false): string {
  const doc = appFrame()?.contentDocument;
  if (!doc) return MARKED;
  const seen = (e: Element) => e.getBoundingClientRect().width > 0;
  doc.querySelectorAll(`[${MARK}]`).forEach((e) => e.removeAttribute(MARK));
  const heads = [...doc.querySelectorAll(".dg-header .dg-th")].filter(seen);
  const ci = heads.findIndex((h) => h.querySelector(".dg-colname")?.textContent === col);
  const rows = [
    ...doc.querySelectorAll(`.datagrid-wrap .dg-tr${staged ? ".row-staged" : ":not(.row-staged)"}`),
  ]
    .filter(seen)
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  rows[row]?.querySelectorAll(":scope > .dg-td")[ci]?.setAttribute(MARK, "1");
  return MARKED;
}

const HOVER = "data-demo-hover";

/**
 * A header's insights button, which only shows while the header is hovered
 * (display: none, so it can't be ringed or clicked): hold `col`'s header in
 * that state and return a target naming its button.
 */
function insightBtn(col: string): string {
  const doc = appFrame()?.contentDocument;
  const target = `.dg-th[${HOVER}] .insight-btn`;
  if (!doc) return target;
  if (!doc.getElementById("demo-hover-style")) {
    const style = doc.createElement("style");
    style.id = "demo-hover-style";
    style.textContent = `${target} { display: inline-flex; }`;
    doc.head.appendChild(style);
  }
  doc.querySelectorAll(`[${HOVER}]`).forEach((e) => e.removeAttribute(HOVER));
  const head = [...doc.querySelectorAll(".dg-header .dg-th")].find(
    (h) =>
      h.getBoundingClientRect().width > 0 && h.querySelector(".dg-colname")?.textContent === col,
  );
  head?.setAttribute(HOVER, "");
  return target;
}

/** The grid has loaded rows (not just skeletons). */
const gridReady = () => shows(".datagrid-wrap .dg-td:not(.cell-loading)", 5000);

/** Type into a field a character at a time. */
async function typeSlowly(target: string, text: string): Promise<void> {
  for (let i = 1; i <= text.length; i++) {
    app.type(target, text.slice(0, i));
    await sleep(text[i - 1] === " " ? 45 : 30);
  }
}

/** Double-click a cell, type `value` into its editor and press Enter. */
async function editCell(target: string, value: string, g: number): Promise<boolean> {
  if (!app.mouse(target, "dblclick")) return false;
  if (!(await shows(".cell-input", 1500))) return false;
  ring(".cell-input");
  if (!(await nap(500, g))) return false;
  await typeSlowly(".cell-input", value);
  if (!(await nap(300, g))) return false;
  app.key(".cell-input", "Enter");
  return true;
}

const FILTER_TOGGLE = ".filter-toggle:not(.col-btn)";
const ROW2 = ".filter-rows > .filter-row:nth-child(2)";
const ADD_ROW = ".table-toolbar button|add_box";

/** Open the filter panel (the toolbar's Filters button). */
async function openFilterPanel(): Promise<boolean> {
  if (!app.has(".filter-panel:not(.hidden)")) app.click(FILTER_TOGGLE);
  return shows(".filter-panel:not(.hidden) .filter-foot", 2000);
}

/** Billing's invoices, filtered to the paid ones. */
async function paidInvoices(): Promise<void> {
  await open("mysql");
  store().openTableTabWithFilter(BILLING, "invoices", "status", "paid");
}

// ---------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------

async function openBillingMap(): Promise<void> {
  await open("mysql");
  store().openMapTab(BILLING);
  await waitFor(() => app.has(".map-card-head"));
}

/** Press on a schema-map card's header (what picks it in select mode). */
async function tapCard(table: string): Promise<void> {
  const r = app.rect(`.map-card-head|${table}`);
  if (r) await app.pointer(`.map-card-head|${table}`, [[r.x + r.w / 2, r.y + r.h / 2]]);
}

export const TABLE_RECIPES: Record<string, Recipe> = {
  // The filter builder: open it, stack a second condition (amount ≥ 100),
  // pick its operator from the 13, apply, then flip to the raw WHERE input.
  filterBuilder: {
    ring: FILTER_TOGGLE,
    run: () => paidInvoices(),
    after: async () => {
      const g = gen;
      if (!(await openFilterPanel())) return;
      ring(".filter-panel");
      if (!(await nap(1200, g))) return;
      app.click(".filter-add");
      if (!(await shows(ROW2, 1500))) return;
      ring(ROW2);
      if (!(await nap(900, g))) return;
      app.click(`${ROW2} .filter-select:not(.filter-op) .sel-trigger`);
      if (!(await shows(".sel-pop", 1500))) return;
      if (!(await nap(700, g))) return;
      app.click(".sel-opt|amount");
      if (!(await nap(500, g))) return;
      app.click(`${ROW2} .filter-op .sel-trigger`);
      if (!(await shows(".sel-pop", 1500))) return;
      ring(".sel-pop");
      if (!(await nap(1600, g))) return;
      app.click(".sel-opt|≥");
      if (!(await nap(400, g))) return;
      await typeSlowly(`${ROW2} .filter-value`, "100");
      if (!(await nap(400, g))) return;
      app.key(`${ROW2} .filter-value`, "Enter");
      if (!(await nap(500, g))) return;
      ring(".applied-where");
      if (!(await nap(1500, g))) return;
      // The escape hatch: the same filter as a raw WHERE clause.
      app.click(".filter-rawtoggle|code");
      if (!(await shows(".filter-raw-row", 1500))) return;
      ring(".filter-raw-row");
    },
    undo: cleanup,
  },
  // Show query: the generated SELECT updates as the draft changes, before
  // anything runs; Enter then applies it.
  filterPreview: {
    ring: FILTER_TOGGLE,
    run: () => paidInvoices(),
    after: async () => {
      const g = gen;
      if (!(await openFilterPanel())) return;
      app.click(".filter-rawtoggle|preview");
      if (!(await shows(".filter-sqlpeek", 1500))) return;
      ring(".filter-sqlpeek");
      if (!(await nap(1600, g))) return;
      const value = ".filter-rows > .filter-row .filter-value";
      ring(value);
      if (!(await nap(500, g))) return;
      app.type(value, "");
      await typeSlowly(value, "open");
      // The preview already shows the new WHERE; the grid hasn't run it yet.
      ring(".filter-sqlpeek");
      if (!(await nap(1600, g))) return;
      app.key(value, "Enter");
      if (!(await nap(500, g))) return;
      ring(".applied-where");
    },
    undo: cleanup,
  },
  // Double-click a cell, type a new value, Enter: the cell is staged (marked)
  // rather than written.
  inlineEdit: {
    ring: ".datagrid-wrap .dg-td|ByteTable Mug",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "products");
    },
    after: async () => {
      const g = gen;
      if (!(await editCell(".datagrid-wrap .dg-td|ByteTable Mug", "ByteTable Mug XL", g))) return;
      if (!(await nap(400, g))) return;
      ring(".dg-td.cell-edited");
    },
    undo: cleanup,
  },
  // Edit a price, add a row and fill it in: both wait in one staged batch,
  // counted in the save bar.
  stagedBatch: {
    ring: ".datagrid-wrap",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "products");
    },
    after: async () => {
      const g = gen;
      if (!(await gridReady())) return;
      if (!(await editCell(cell("price"), "13.5", g))) return;
      if (!(await nap(500, g))) return;
      ring(".save-bar");
      if (!(await nap(1300, g))) return;
      ring(ADD_ROW);
      if (!(await nap(700, g))) return;
      app.click(ADD_ROW);
      if (!(await shows(".dg-tr.row-staged", 1500))) return;
      if (!(await editCell(cell("sku", 0, true), "CAP-01", g))) return;
      if (!(await nap(300, g))) return;
      if (!(await editCell(cell("name", 0, true), "ByteTable Cap", g))) return;
      if (!(await nap(300, g))) return;
      if (!(await editCell(cell("price", 0, true), "18", g))) return;
      if (!(await nap(500, g))) return;
      ring(".save-bar-count");
    },
    undo: cleanup,
  },
  // Billing is a production connection: saving staged changes first shows the
  // exact batch SQL to confirm. The tour stops there; nothing is written.
  reviewBatch: {
    ring: ".datagrid-wrap",
    run: async () => {
      await open("mysql");
      store().openTableTab(BILLING, "customers");
    },
    after: async () => {
      const g = gen;
      if (!(await gridReady())) return;
      if (!(await editCell(cell("country"), "DE", g))) return;
      if (!(await nap(400, g))) return;
      app.click(ADD_ROW);
      if (!(await shows(".dg-tr.row-staged", 1500))) return;
      if (!(await editCell(cell("company", 0, true), "Initech", g))) return;
      if (!(await nap(300, g))) return;
      if (!(await editCell(cell("email", 0, true), "ops@initech.io", g))) return;
      if (!(await nap(500, g))) return;
      ring(".save-bar .btn-filled");
      if (!(await nap(1100, g))) return;
      app.click(".save-bar .btn-filled");
      if (!(await shows(".dg-confirm-sql", 1500))) return;
      ring(".dg-confirm-sql");
    },
    undo: cleanup,
  },
  // Stage an edit in two tabs: both get the unsaved dot, and the strip's
  // discard tool drops every tab's staged changes at once.
  discardAll: {
    ring: ".tab|products",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "users");
      store().openTableTab(SHOP, "products");
    },
    after: async () => {
      const g = gen;
      if (!(await gridReady())) return;
      if (!(await editCell(cell("price"), "9.99", g))) return;
      if (!(await nap(500, g))) return;
      app.click(".tab|users");
      if (!(await nap(400, g))) return;
      if (!(await gridReady())) return;
      if (!(await editCell(cell("country"), "NL", g))) return;
      if (!(await nap(500, g))) return;
      ring(".tab.unsaved*");
      if (!(await nap(1600, g))) return;
      ring(".tabbar-tool-warn");
      if (!(await nap(1100, g))) return;
      app.click(".tabbar-tool-warn");
      if (!(await shows(".unsaved-tabs-list", 1500))) return;
      ring(".unsaved-tabs-list");
      if (!(await nap(1600, g))) return;
      app.click(".truncate-modal .btn-danger");
      if (!(await nap(500, g))) return;
      ring(".tabbar .tab|users");
    },
    undo: cleanup,
  },
  // Click a foreign key: a peek of the customer it points at; then open it
  // as a filtered tab.
  fkPeek: {
    ring: ".fk-link",
    run: async () => {
      await open("mysql");
      store().openTableTab(BILLING, "subscriptions");
    },
    after: async () => {
      const g = gen;
      app.click(".fk-link");
      if (!(await shows(".fk-peek .fk-fields", 2500))) return;
      ring(".fk-peek");
      if (!(await nap(1800, g))) return;
      const openBtn = ".fk-peek .fk-open-btn:not(.fk-trace-btn)";
      ring(openBtn);
      if (!(await nap(1000, g))) return;
      tracked(() => app.click(openBtn));
      if (!(await shows(".applied-where", 2500))) return;
      ring(".applied-where");
    },
    undo: cleanup,
  },
  // Insights from a header: a number column (min / max / avg), then a text
  // one (top 5).
  insights: {
    ring: ".dg-th|total",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "orders");
    },
    after: async () => {
      const g = gen;
      if (!(await gridReady())) return;
      const total = insightBtn("total");
      ring(total);
      if (!(await nap(900, g))) return;
      app.click(total);
      if (!(await shows(".insight-pop .insight-stats", 2500))) return;
      ring(".insight-pop");
      if (!(await nap(2000, g))) return;
      const status = insightBtn("status");
      ring(status);
      if (!(await nap(900, g))) return;
      app.click(status);
      if (!(await shows(".insight-pop .insight-bars", 2500))) return;
      ring(".insight-pop");
    },
    undo: cleanup,
  },
  // With status = paid applied, the status column's insights count only paid
  // invoices, and amount's stats cover just those rows.
  insightsFiltered: {
    ring: ".applied-where",
    run: () => paidInvoices(),
    after: async () => {
      const g = gen;
      if (!(await gridReady())) return;
      const status = insightBtn("status");
      ring(status);
      if (!(await nap(900, g))) return;
      app.click(status);
      if (!(await shows(".insight-pop .insight-stats", 2500))) return;
      ring(".insight-pop");
      if (!(await nap(2000, g))) return;
      app.click(insightBtn("amount"));
      if (!(await shows(".insight-pop .insight-stats", 2500))) return;
      ring(".insight-pop");
    },
    undo: cleanup,
  },
  // A BINARY(16) key shown as a UUID, a JSON cell opened in the tree editor,
  // then (on Billing) a datetime field's calendar picker in the inspector.
  formats: {
    ring: ".datagrid-wrap .bin-cell",
    run: async () => {
      await open("mysql");
      store().openTableTab(BILLING, "invoices");
      await open("sqlite");
      store().openTableTab(SHOP, "accounts");
    },
    after: async () => {
      const g = gen;
      ring(".datagrid-wrap .json-cell");
      if (!(await nap(1000, g))) return;
      app.click(".datagrid-wrap .json-cell");
      if (!(await shows(".json-modal", 2000))) return;
      app.click(".json-seg-btn|account_tree");
      if (!(await shows(".json-tree-wrap", 1500))) return;
      ring(".json-tree-wrap");
      if (!(await nap(2000, g))) return;
      app.dismissOverlays();
      if (!(await nap(400, g))) return;
      await open("mysql");
      if (!(await gridReady())) return;
      if (!(await nap(300, g))) return;
      const issued = cell("issued_at");
      ring(issued);
      if (!(await nap(900, g))) return;
      app.click(issued);
      if (!(await shows(".ri-drawer.open .ri-dt-display", 2000))) return;
      if (!(await nap(400, g))) return;
      app.click(".ri-drawer.open .ri-dt-display");
      if (!(await shows(".ri-dt-panel", 1500))) return;
      ring(".ri-dt-panel");
    },
    undo: cleanup,
  },
  // The row number opens the inspector (every field, with copy buttons and
  // copy-row formats); then a cell's own hover copy button.
  inspector: {
    ring: ".datagrid-wrap .dg-rownum",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "users");
    },
    after: async () => {
      const g = gen;
      app.click(".datagrid-wrap .dg-rownum");
      if (!(await shows(".ri-drawer.open .ri-field", 2000))) return;
      ring(".ri-drawer.open");
      if (!(await nap(1600, g))) return;
      ring(".ri-drawer.open .ri-copy");
      if (!(await nap(900, g))) return;
      app.click(".ri-drawer.open .ri-copy");
      if (!(await nap(700, g))) return;
      app.click(".ri-drawer.open .ri-copyrow .ri-close");
      if (await shows(".ri-copyrow-menu", 1500)) {
        ring(".ri-copyrow-menu");
        if (!(await nap(1600, g))) return;
        app.click(".ri-drawer.open .ri-copyrow .ri-close");
      }
      if (!(await nap(300, g))) return;
      app.click(".ri-drawer.open .ri-close|close");
      if (!(await nap(500, g))) return;
      const copy = `${cell("email", 1)} .dg-copy`;
      ring(copy);
      if (!(await nap(1000, g))) return;
      app.click(copy);
    },
    undo: cleanup,
  },
  // Right-click a row: duplicate, copy (CSV / JSON / INSERT / value), export
  // just that row. Then duplicate it, which stages a copy.
  rowMenu: {
    ring: ".datagrid-wrap .dg-tr",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "orders");
    },
    after: async () => {
      const g = gen;
      if (!(await gridReady())) return;
      app.mouse(cell("status"), "contextmenu");
      if (!(await shows(".tabmenu", 1500))) return;
      ring(".tabmenu");
      if (!(await nap(1500, g))) return;
      app.click(".tabmenu-parent .tabmenu-item|content_copy");
      if (await shows(".tabmenu-sub", 1200)) ring(".tabmenu-sub");
      if (!(await nap(1500, g))) return;
      app.click(".tabmenu-parent .tabmenu-item|download");
      // Let the copy flyout give way to the export one before ringing it.
      await sleep(200);
      if (await shows(".tabmenu-sub", 1200)) ring(".tabmenu-sub");
      if (!(await nap(1500, g))) return;
      app.click(".tabmenu-item:not([aria-haspopup])|content_copy");
      if (!(await shows(".dg-tr.row-staged", 1500))) return;
      ring(".dg-tr.row-staged");
    },
    undo: cleanup,
  },
  // Add a row: an integer key comes prefilled with the next id; on a BLOB /
  // BINARY(16) key, a fresh UUID (v7).
  prekeyed: {
    ring: ADD_ROW,
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "products");
    },
    after: async () => {
      const g = gen;
      app.click(ADD_ROW);
      if (!(await shows(".dg-tr.row-staged", 1500))) return;
      ring(cell("id", 0, true));
      if (!(await nap(1800, g))) return;
      tracked(() => store().openTableTab(SHOP, "accounts"));
      if (!(await gridReady())) return;
      if (!(await nap(500, g))) return;
      app.click(ADD_ROW);
      if (!(await shows(".dg-tr.row-staged", 1500))) return;
      ring(cell("id", 0, true));
    },
    undo: cleanup,
  },
  // Right-click a table in the sidebar → Open in new tab; sort the copy, and
  // the first tab keeps its own (unsorted) view.
  secondTab: {
    ring: ".table-item|orders",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "orders");
    },
    after: async () => {
      const g = gen;
      app.mouse(".table-item|orders", "contextmenu");
      if (!(await shows(".ctx-menu .ctx-item|open_in_new", 1500))) return;
      ring(".ctx-menu");
      if (!(await nap(1200, g))) return;
      tracked(() => app.click(".ctx-menu .ctx-item|open_in_new"));
      if (!(await gridReady())) return;
      ring(".tab*|orders");
      if (!(await nap(1300, g))) return;
      app.click(".dg-th.sortable|total");
      if (!(await shows(".dg-th.sortable|arrow_upward", 3000))) return;
      ring(".dg-th.sortable|arrow_upward");
      if (!(await nap(1500, g))) return;
      app.click(".tab|orders");
      if (!(await nap(500, g))) return;
      ring(".datagrid-wrap");
    },
    undo: cleanup,
  },
  // Alter a table in the Structure view: add a column, rename another, then
  // open Review SQL on the staged batch. Stops before Apply.
  alterTable: {
    ring: ".add-col-btn",
    run: async () => {
      await open("mysql");
      store().openTableTab(BILLING, "invoices", "structure");
      await waitFor(() => app.has(".add-col-btn"));
    },
    after: async () => {
      app.click(".add-col-btn");
      if (!(await waitFor(() => app.has(".st-edit-input"), 2000).catch(() => false))) return;
      await sleep(400);
      app.type(".st-edit-input", "reminder_sent_at");
      await sleep(500);
      app.key(".st-edit-input", "Enter");
      await sleep(300);
      void app.spotlight(".structure-table tr|reminder_sent_at");
      await sleep(1400);
      // Rename an existing column in place.
      // Ring it first: that also scrolls the row into view for the click.
      void app.spotlight(".st-name .st-editable|meta");
      await sleep(1000);
      app.mouse(".st-name .st-editable|meta", "dblclick");
      if (await waitFor(() => app.has(".st-edit-input"), 2000).catch(() => false)) {
        app.type(".st-edit-input", "metadata");
        await sleep(500);
        app.key(".st-edit-input", "Enter");
        await sleep(300);
        void app.spotlight(".structure-table tr|metadata");
        await sleep(1400);
      }
      void app.spotlight(".pending-bar-row");
      await sleep(1300);
      app.click(".pending-review");
      if (await waitFor(() => app.has(".pending-sql"), 3000).catch(() => false)) {
        void app.spotlight(".pending-sql");
      }
    },
  },
  // Bulk-drop from the Object explorer: tick two objects, the action bar
  // appears, Drop… opens one confirm with the DROP statements; on production
  // it wants the count typed. Stops before the final Drop.
  bulkDrop: {
    ring: ".oe-row .oe-check",
    run: async () => {
      await open("mysql");
      store().openObjExplorer(BILLING, "all");
      await waitFor(() => app.has(".oe-row .oe-check"));
    },
    after: async () => {
      for (const n of [0, 1]) {
        const target = `.oe-row:nth-child(${n + 1}) .oe-check input`;
        if (!app.click(target)) app.click(".oe-row:not(.checked) .oe-check input");
        await sleep(450);
      }
      void app.spotlight(".oe-row.checked*");
      await sleep(1300);
      void app.spotlight(".oe-actionbar");
      await sleep(1300);
      app.click(".oe-actionbar .obj-drop-btn");
      if (!(await waitFor(() => app.has(".obj-drop-confirm"), 2000).catch(() => false))) return;
      void app.spotlight(".modal .truncate-body");
      await sleep(1500);
      if (app.has(".modal .truncate-prod input")) {
        void app.spotlight(".modal .truncate-prod");
        await sleep(900);
        app.type(".modal .truncate-prod input", "drop 2");
        await sleep(400);
      }
      void app.spotlight(".modal .obj-drop-confirm");
    },
  },
  // The schema map's minimap: click a corner to jump there, drag the view
  // rectangle to pan, then hide it and bring it back.
  minimap: {
    ring: ".bt-minimap",
    run: async () => {
      await open("mysql");
      store().openMapTab(BILLING);
      await waitFor(() => app.has(".bt-minimap-view"));
    },
    after: async () => {
      // The whole diagram fits at first; zoom in so there is somewhere to go.
      for (let k = 0; k < 4; k++) {
        app.click('[aria-label="Zoom in"]');
        await sleep(160);
      }
      await sleep(500);
      const map = app.rect(".bt-minimap svg");
      if (!map) return;
      // Click: jump to the bottom-right of the diagram.
      const at = (fx: number, fy: number): [number, number] => [
        map.x + map.w * fx,
        map.y + map.h * fy,
      ];
      await app.pointer(".bt-minimap svg", [at(0.85, 0.8)]);
      await sleep(250);
      void app.spotlight(".bt-minimap-view");
      await sleep(1400);
      // Drag: grab the view rectangle and sweep it across to the left.
      const view = app.rect(".bt-minimap-view");
      if (view) {
        const from: [number, number] = [view.x + view.w / 2, view.y + view.h / 2];
        const to = at(0.2, 0.3);
        const steps = 36;
        const path = Array.from({ length: steps + 1 }, (_, k): [number, number] => {
          const t = k / steps;
          const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
          return [from[0] + (to[0] - from[0]) * e, from[1] + (to[1] - from[1]) * e];
        });
        await app.pointer(".bt-minimap svg", path, 22);
        void app.spotlight(".bt-minimap");
        await sleep(1400);
      }
      // Hide it, then bring it back.
      void app.spotlight(".bt-minimap-hide");
      await sleep(1000);
      app.click(".bt-minimap-hide");
      if (await waitFor(() => app.has(".bt-minimap-show"), 1500).catch(() => false)) {
        void app.spotlight(".bt-minimap-show");
        await sleep(1300);
        app.click(".bt-minimap-show");
        await sleep(300);
        void app.spotlight(".bt-minimap");
      }
    },
  },
  // Groups on the schema map: pick tables, frame them as a named group,
  // recolour it, make a second group, then draw an arrow between the two.
  mapGroups: {
    ring: '[aria-label="Select tables to group"]',
    run: () => openBillingMap(),
    after: async () => {
      const makeGroup = async (tables: string[], name: string) => {
        app.click('[aria-label="Select tables to group"]');
        await sleep(400);
        for (const t of tables) {
          await tapCard(t);
          await sleep(350);
        }
        void app.spotlight(".map-selection");
        await sleep(1100);
        app.click(".map-sel-btn.primary");
        if (await waitFor(() => app.has(".map-group-input"), 1500).catch(() => false)) {
          app.type(".map-group-input", name);
          await sleep(500);
          app.key(".map-group-input", "Enter");
        }
        await sleep(300);
      };
      await makeGroup(["customers", "subscriptions", "plans"], "Accounts");
      void app.spotlight(".map-group.is-selected");
      await sleep(1300);
      // Recolour: the selected group's swatches.
      void app.spotlight(".map-swatches");
      await sleep(900);
      app.click(".map-swatches .map-swatch:nth-child(4)");
      await sleep(250);
      void app.spotlight(".map-group.is-selected");
      await sleep(1300);
      await makeGroup(["invoices", "payments"], "Money");
      await sleep(900);
      // An arrow between the two groups.
      const tool = '[aria-label="Draw an arrow between groups or tables"]';
      void app.spotlight(tool);
      await sleep(900);
      app.click(tool);
      await sleep(400);
      await app.pointer(".map-glink-pick|from this group", [[0, 0]]);
      await sleep(600);
      await app.pointer(".map-glink-pick|to this group", [[0, 0]]);
      await sleep(300);
      app.click(tool);
      if (await waitFor(() => app.has(".map-glink:not(.is-preview)"), 1500).catch(() => false)) {
        void app.spotlight(".map-glink:not(.is-preview)");
      }
    },
  },
  // Fit and zoom: ⌘+ twice, ⌘− once (the zoom readout follows), then Fit.
  mapFit: {
    ring: ".map-zoom",
    run: () => openBillingMap(),
    after: async () => {
      for (const [code, key] of [
        ["Equal", "+"],
        ["Equal", "+"],
        ["Minus", "-"],
      ] as const) {
        app.press(code, key);
        await sleep(150);
        void app.spotlight(".map-zoom");
        await sleep(800);
      }
      const fit = '[aria-label="Fit the whole schema in the window"]';
      void app.spotlight(fit);
      await sleep(1000);
      app.click(fit);
      await sleep(400);
      void app.spotlight(".map-zoom");
    },
  },
};
