// Rail reordering — pure list logic behind dragging a workspace tile (or
// ⌥↑/⌥↓ on it). The store's flat `workspaces` array IS the rail order, and it
// carries one invariant: a schema sub-workspace sits directly under its parent.
// Everything here therefore moves "blocks" — a top-level workspace together
// with its children — or a child among its own siblings, never across parents.

/** The two fields ordering depends on. */
export interface RailItem {
  id: string;
  parentId?: string | null;
}

/** The parent an item nests under, or null when it is (or acts as) top level. */
function parentOf(items: readonly RailItem[], item: RailItem): string | null {
  return item.parentId && items.some((w) => w.id === item.parentId) ? item.parentId : null;
}

/** Ids `id` can trade places with, itself included, in rail order. */
export function railSiblings(items: readonly RailItem[], id: string): string[] {
  const item = items.find((w) => w.id === id);
  if (!item) return [];
  const parent = parentOf(items, item);
  return items.filter((w) => parentOf(items, w) === parent).map((w) => w.id);
}

/**
 * Move `id` to position `to` among its siblings (clamped). Returns the same
 * array when nothing changes, so a store update can be skipped.
 */
export function moveInRail<T extends RailItem>(items: T[], id: string, to: number): T[] {
  const order = railSiblings(items, id);
  const from = order.indexOf(id);
  const target = Math.max(0, Math.min(to, order.length - 1));
  if (from < 0 || from === target) return items;
  order.splice(from, 1);
  order.splice(target, 0, id);

  const parent = parentOf(items, items.find((w) => w.id === id)!);
  const top = parent
    ? items.filter((w) => parentOf(items, w) === null)
    : order.map((o) => items.find((w) => w.id === o)!);
  return top.flatMap((w) => [
    w,
    ...(w.id === parent
      ? order.map((o) => items.find((c) => c.id === o)!)
      : items.filter((c) => parentOf(items, c) === w.id)),
  ]);
}

/** Vertical extent of one sibling: its tile, plus its children's if it has any. */
export interface RailSpan {
  top: number;
  bottom: number;
}

/**
 * Where a drop at `y` lands: `to` is the final sibling position and `lineY`
 * where the insertion line goes. Null when the drop would change nothing.
 */
export function railDrop(
  spans: readonly RailSpan[],
  from: number,
  y: number,
): { to: number; lineY: number } | null {
  // The slot is a gap: 0 is above the first sibling, spans.length below the last.
  const slot = spans.filter((s) => (s.top + s.bottom) / 2 < y).length;
  const to = slot > from ? slot - 1 : slot;
  if (to === from) return null;
  const above = spans[slot - 1];
  const below = spans[slot];
  const lineY =
    above && below ? (above.bottom + below.top) / 2 : above ? above.bottom + 4 : below!.top - 4;
  return { to, lineY };
}
