// Show me recipes for Copy to local. They run on Billing, the demo's production
// database, which is the case the feature is for.

import { app, open, sleep, store, waitFor, type Recipe } from "./recipes";

/** Billing's Copy to local tab, once it has worked out the rows. */
async function openCopy(start: { table?: string; whole?: boolean }): Promise<void> {
  await open("mysql");
  store().openSubsetTab("billing", start);
  await waitFor(() => app.has(".sb-tables"), 5000).catch(() => undefined);
}

/** Press Copy to local and ring the outcome. */
async function copyAndRing(): Promise<void> {
  const ready = ".sb-foot .btn-filled:not([disabled])";
  if (!(await waitFor(() => app.has(ready), 3000).catch(() => false))) return;
  void app.spotlight(ready);
  await sleep(1100);
  if (!app.click(ready)) return;
  if (await waitFor(() => app.has(".sb-verdict"), 8000).catch(() => false)) {
    await sleep(400);
    void app.spotlight(".sb-report");
  }
}

export const COPY_RECIPES: Record<string, Recipe> = {
  // The newest invoices, the rows they need, then the copy itself.
  copyRows: {
    ring: ".sb-tables",
    run: () => openCopy({ table: "invoices" }),
    after: copyAndRing,
  },
  // Every table at so many rows each, and where it can go.
  copyWhole: {
    ring: ".sb-start",
    run: () => openCopy({ whole: true }),
    after: async () => {
      void app.spotlight(".sb-tables");
      await sleep(1500);
      void app.spotlight(".sb-dest");
    },
  },
  // Each sensitive column with a real value and what it becomes.
  copyMasked: {
    ring: ".sb-cols",
    run: () => openCopy({ table: "invoices" }),
  },
};
