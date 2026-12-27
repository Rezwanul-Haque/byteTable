import { useEffect, useState } from "react";

import { appErrorMessage, isAppErrorPayload } from "../../../../shared/api/error";
import { t } from "../../../../shared/i18n";
import { minioHead, minioVersions, type ObjectHead, type ObjectVersion } from "../api";
import { useMn } from "../context";

export type ObjectView =
  | { state: "loading" }
  | { state: "error"; message: string }
  | {
      state: "ready";
      /** Null when it is deleted and only its versions are left. */
      head: ObjectHead | null;
      versions: ObjectVersion[];
      deletedAt: number | null;
    };

/** One object: what it is, and in a versioned bucket its history. */
export function useObject(bucket: string, key: string, versioned: boolean): ObjectView {
  const { handleId, revOf } = useMn();
  const rev = revOf(bucket);
  const [view, setView] = useState<ObjectView>({ state: "loading" });
  useEffect(() => {
    let live = true;
    void (async () => {
      const [head, versions] = await Promise.all([
        minioHead(handleId, bucket, key).catch((e: unknown) => e),
        versioned ? minioVersions(handleId, bucket, key).catch(() => []) : [],
      ]);
      if (!live) return;
      const top = versions[0];
      if (isHead(head)) {
        setView({ state: "ready", head, versions, deletedAt: null });
      } else if (top?.marker) {
        setView({ state: "ready", head: null, versions, deletedAt: top.modified });
      } else {
        setView({ state: "error", message: appErrorMessage(head, t("minio.err.object")) });
      }
    })();
    return () => {
      live = false;
    };
  }, [handleId, bucket, key, versioned, rev]);
  return view;
}

const isHead = (v: unknown): v is ObjectHead =>
  typeof v === "object" && v !== null && !isAppErrorPayload(v) && "contentType" in v;
