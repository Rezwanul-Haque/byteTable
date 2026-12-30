// What a search of the whole bucket found, each file with the folder it is in.
// Opening one shows it beside the list, so the results stay.

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { ago, useMn } from "../context";
import type { FindView } from "../hooks/useFind";
import { dirOf, fmtBytes, isArchived, KIND_LABEL, kindOf, leaf, splitMatch } from "../objects";
import { MnKindIcon } from "./MnBits";

function Marked({ text, find }: { text: string; find: string }) {
  const m = splitMatch(text, find);
  return m ? (
    <>
      {m[0]}
      <mark>{m[1]}</mark>
      {m[2]}
    </>
  ) : (
    <>{text}</>
  );
}

export function MnResults({
  bucket,
  text,
  view,
  sel,
  onOpen,
  onGoTo,
  onDownload,
}: {
  bucket: string;
  text: string;
  view: FindView;
  sel: string | null;
  onOpen: (key: string) => void;
  /** Leave the search and show the file where it is. */
  onGoTo: (key: string) => void;
  onDownload: (objects: { key: string; size: number }[]) => void;
}) {
  const t = useT();
  const { store } = useMn();
  const { found, scanned, error } = view;
  const objects = found?.objects ?? [];
  return (
    <div className="mn-list" role="table" aria-label={t("minio.hits.aria", { bucket, q: text })}>
      <div className="mn-hits-h" role="status">
        <Icon name="manage_search" size={15} />
        {error ? (
          <span className="bad">{error}</span>
        ) : found ? (
          <span>
            <b>{t("minio.hits.found", { count: found.count })}</b> ·{" "}
            {t("minio.con.looked", { count: found.scanned })}
            {objects.length < found.count
              ? " · " + t("minio.con.shown", { count: objects.length })
              : ""}
            {found.stopped ? " · " + t("minio.con.stopped") : ""}
          </span>
        ) : (
          <>
            <span>{t("minio.con.looking", { count: scanned })}</span>
            <button type="button" className="mn-link" onClick={view.stop}>
              {t("minio.stop")}
            </button>
          </>
        )}
      </div>
      {objects.map((o) => {
        const name = leaf(o.key);
        return (
          <div key={o.key} className={"mn-row" + (sel === o.key ? " sel" : "")} role="row">
            <span role="cell" />
            <span role="cell" className="ckv-ic">
              <MnKindIcon name={o.key} />
            </span>
            <span role="cell" className="mn-hit">
              <button
                type="button"
                className="ckv-open ckv-name"
                aria-current={sel === o.key ? "true" : undefined}
                onClick={() => onOpen(o.key)}
                title={o.key}
              >
                <Marked text={name} find={text} />
              </button>
              <small>
                <Marked text={dirOf(o.key) || t("minio.hits.top")} find={text} />
              </small>
            </span>
            <span role="cell" className="mn-c">
              {fmtBytes(o.size)}
            </span>
            <span role="cell" className="mn-c dim">
              {t(KIND_LABEL[kindOf(o.key)])}
            </span>
            <span role="cell" className="mn-c dim">
              {ago(o.modified)}
            </span>
            <span role="cell" className="ckv-acts">
              <button
                type="button"
                onClick={() => onGoTo(o.key)}
                title={t("minio.hits.goTo")}
                aria-label={t("minio.hits.goToName", { name })}
              >
                <Icon name="folder_open" size={13} />
              </button>
              {isArchived(store.archived, o) ? null : (
                <button
                  type="button"
                  onClick={() => onDownload([o])}
                  title={t("minio.obj.download")}
                  aria-label={t("minio.list.download", { name })}
                >
                  <Icon name="download" size={13} />
                </button>
              )}
            </span>
          </div>
        );
      })}
      {found && !objects.length ? (
        <div className="ckv-empty">
          <Icon name="search_off" size={28} />
          <b>{t("minio.hits.none", { q: text })}</b>
          <span>{t("minio.hits.noneWhy")}</span>
        </div>
      ) : null}
    </div>
  );
}
