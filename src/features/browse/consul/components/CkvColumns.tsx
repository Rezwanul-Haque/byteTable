// The key-value folder as columns: one per folder level, then the open key.
// The top level is the sidebar, so the first column is a folder picked there;
// with the sidebar collapsed the top level is a column too.
// Drawn from key names alone, like the tree, so it reads no values.

import { useMemo } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { useSidebarCollapsed } from "../../../../shared/ui/sidebarCollapse";
import { ColumnList } from "../../shared/components/ColumnBrowser";
import type { KvEntry } from "../api";
import { foldersAbove, keyIcon, kvList, leafOf } from "../kv";

function KeyColumn({
  keys,
  values,
  prefix,
  title,
  next,
  sel,
  onNav,
}: {
  keys: readonly string[];
  values: ReadonlyMap<string, KvEntry>;
  prefix: string;
  title: string;
  /** The folder open in the next column. */
  next: string | undefined;
  sel: string | null;
  onNav: (path: string, key: string | null) => void;
}) {
  const t = useT();
  const { dirs, leaves } = useMemo(() => kvList(keys, prefix), [keys, prefix]);
  const count = dirs.length + leaves.length;
  const current = useMemo(() => {
    if (next) return dirs.findIndex((d) => d.path === next);
    const at = sel ? leaves.indexOf(sel) : -1;
    return at < 0 ? -1 : dirs.length + at;
  }, [dirs, leaves, next, sel]);
  return (
    <ColumnList
      label={prefix || title}
      title={title}
      total={String(count)}
      count={count}
      current={current}
      row={(i) => {
        const dir = dirs[i];
        if (dir) {
          return {
            icon: <Icon name="folder" size={15} style={{ color: "var(--accent)" }} />,
            name: dir.name,
            meta: dir.keys,
            title: dir.path,
            folder: true,
            on: i === current,
            open: () => onNav(dir.path, null),
          };
        }
        const key = leaves[i - dirs.length]!;
        const icon = keyIcon(key, values.get(key));
        const on = i === current;
        return {
          icon: (
            <Icon
              name={icon.name}
              size={14}
              style={icon.lock && !on ? { color: "var(--warn)" } : undefined}
            />
          ),
          name: leafOf(key),
          title: key,
          on,
          open: () => onNav(prefix, key),
        };
      }}
    >
      {count ? null : t("consul.kv.cols.empty")}
    </ColumnList>
  );
}

export function CkvColumns({
  keys,
  values,
  path,
  sel,
  top,
  onNav,
}: {
  keys: readonly string[];
  values: ReadonlyMap<string, KvEntry>;
  path: string;
  sel: string | null;
  /** The heading of the top level: the datacenter. */
  top: string;
  onNav: (path: string, key: string | null) => void;
}) {
  const above = foldersAbove(path);
  const levels = useSidebarCollapsed() ? ["", ...above] : above;
  return levels.map((prefix, i) => (
    <KeyColumn
      key={prefix}
      keys={keys}
      values={values}
      prefix={prefix}
      title={prefix ? leafOf(prefix.slice(0, -1)) + "/" : top}
      next={levels[i + 1]}
      sel={sel}
      onNav={onNav}
    />
  ));
}

/** Beside the columns while no key is open. */
export function CkvFolderPanel({
  path,
  top,
  keys,
  canWrite,
  onNew,
  onDelete,
}: {
  path: string;
  top: string;
  /** Keys under the folder, at any depth. */
  keys: number;
  canWrite: boolean;
  onNew: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const collapsed = useSidebarCollapsed();
  return (
    <div className="ckv-empty ckv-folder">
      <Icon name={path ? "folder_open" : "key"} size={26} />
      <b>{path || top}</b>
      <span>{t("consul.kv.count.keys", { count: keys })}</span>
      {keys ? (
        <span>{t(path || collapsed ? "consul.kv.cols.pick" : "consul.kv.cols.pickTop")}</span>
      ) : null}
      {canWrite ? (
        <div className="ckv-folder-acts">
          <Btn variant="tonal" icon="add" onClick={onNew}>
            {t("consul.kv.bar.newKey")}
          </Btn>
          {path ? (
            <Btn
              variant="text"
              icon="delete"
              onClick={onDelete}
              title={t("consul.kv.list.deleteFolder")}
            >
              {t("consul.kv.cols.deleteFolder")}
            </Btn>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
