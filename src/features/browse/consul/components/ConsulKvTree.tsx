// The key tree in the Consul sidebar. Drawn from key names alone, so it costs
// no value read: a key's icon reflects its value only once that value has been
// read for some other reason.

import { useMemo, useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { useSettingsStore } from "../../../settings/state";
import type { KvEntry } from "../api";
import { dirOf, foldersAbove, keyIcon, kvTree, leafOf, type TreeNode } from "../kv";

/** How many keys one folder lists in the tree before "show more". A folder
 *  can hold thousands; the folder view is the place to read those. */
const LEAF_PAGE = 200;

export function ConsulKvTree({
  keys,
  values,
  path,
  sel,
  filter,
  onNav,
}: {
  keys: readonly string[];
  values: ReadonlyMap<string, KvEntry>;
  /** The open folder, or null when the key-value tab is not showing. */
  path: string | null;
  sel: string | null;
  filter: string;
  onNav: (path: string, key: string | null) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [more, setMore] = useState<ReadonlyMap<string, number>>(new Map());
  // In the columns layout the folders open as columns, so the tree is the level
  // before the first one and does not unfold. A filter still shows every match.
  const flat = useSettingsStore((s) => s.settings.kvLayout) === "columns" && !filter.trim();
  const tree = useMemo(() => kvTree(keys, filter), [keys, filter]);

  // Keep the folders above the open folder and the open key expanded. Adjusted
  // while rendering, when the target changes, rather than in an effect: the
  // tree then never paints once with the target still hidden.
  const target = sel ?? path;
  const [shownFor, setShownFor] = useState<string | null>(null);
  if (target !== shownFor) {
    setShownFor(target);
    if (target) {
      const next = new Set(open);
      foldersAbove(target).forEach((f) => next.add(f));
      setOpen(next);
    }
  }

  const toggle = (folder: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return next;
    });

  const renderLeaf = (key: string, depth: number) => {
    const icon = keyIcon(key, values.get(key));
    return (
      <div
        key={key}
        role="treeitem"
        aria-label={leafOf(key)}
        aria-selected={sel === key}
        aria-level={depth + 1}
        className={"ckv-t-row leaf" + (sel === key ? " cur" : "")}
        style={{ paddingLeft: flat ? 8 : depth * 12 + 22 }}
      >
        <button className="ckv-t-main" onClick={() => onNav(dirOf(key), key)} title={key}>
          <Icon
            name={icon.name}
            size={12}
            style={icon.lock ? { color: "var(--warn)" } : undefined}
          />
          <span>{leafOf(key)}</span>
        </button>
      </div>
    );
  };

  const renderDir = (node: TreeNode, depth: number) => {
    // While filtering, every folder that still has a match is shown open.
    const isOpen = !flat && (open.has(node.path) || !!filter.trim());
    const cur = flat ? !!path?.startsWith(node.path) : path === node.path && !sel;
    const limit = more.get(node.path) ?? LEAF_PAGE;
    return (
      <div key={node.path} role="none">
        <div
          role="treeitem"
          aria-label={t("consul.kv.tree.folder", { name: node.name, count: node.keys })}
          aria-expanded={flat ? undefined : isOpen}
          aria-selected={cur}
          aria-level={depth + 1}
          className={"ckv-t-row dir" + (cur ? " cur" : "")}
          style={{ paddingLeft: flat ? 8 : depth * 12 + 4 }}
        >
          {flat ? null : (
            <button
              className="ckv-t-tw"
              onClick={() => toggle(node.path)}
              aria-label={t(isOpen ? "consul.kv.tree.collapse" : "consul.kv.tree.expand", {
                name: node.name,
              })}
              tabIndex={-1}
            >
              <Icon name={isOpen ? "expand_more" : "chevron_right"} size={14} />
            </button>
          )}
          <button
            className="ckv-t-main"
            onClick={() => {
              if (!isOpen && !flat) toggle(node.path);
              onNav(node.path, null);
            }}
            onKeyDown={(e) => {
              if (flat) return;
              if (e.key === "ArrowRight" && !isOpen) toggle(node.path);
              if (e.key === "ArrowLeft" && isOpen) toggle(node.path);
            }}
            title={node.path}
          >
            <Icon
              name={isOpen ? "folder_open" : "folder"}
              size={13}
              style={{ color: "var(--accent)" }}
            />
            <span>{node.name}</span>
            <em>{node.keys}</em>
          </button>
        </div>
        {isOpen ? (
          <div role="group">
            {node.dirs.map((d) => renderDir(d, depth + 1))}
            {node.leaves.slice(0, limit).map((l) => renderLeaf(l, depth + 1))}
            {node.leaves.length > limit ? (
              <div className="ckv-tree-more" style={{ paddingLeft: (depth + 1) * 12 + 22 }}>
                <button
                  onClick={() => setMore((prev) => new Map(prev).set(node.path, limit + LEAF_PAGE))}
                >
                  {t("consul.kv.tree.more", { count: node.leaves.length - limit })}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const rootLimit = more.get("") ?? LEAF_PAGE;
  return (
    <div className="sidebar-tables ckv-tree" role="tree" aria-label={t("consul.kv.tree.label")}>
      {tree.dirs.map((d) => renderDir(d, 0))}
      {tree.leaves.slice(0, rootLimit).map((l) => renderLeaf(l, 0))}
      {tree.leaves.length > rootLimit ? (
        <div className="ckv-tree-more">
          <button onClick={() => setMore((prev) => new Map(prev).set("", rootLimit + LEAF_PAGE))}>
            {t("consul.kv.tree.more", { count: tree.leaves.length - rootLimit })}
          </button>
        </div>
      ) : null}
      {tree.keys === 0 && tree.dirs.length === 0 ? (
        <div className="sidebar-nomatch">
          {filter.trim()
            ? t("consul.kv.tree.noMatch", { text: filter.trim() })
            : t("consul.kv.tree.empty")}
        </div>
      ) : null}
    </div>
  );
}
