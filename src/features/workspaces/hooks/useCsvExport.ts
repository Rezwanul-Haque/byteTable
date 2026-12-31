import { save } from "@tauri-apps/plugin-dialog";

import { exportSave, type CellValue } from "../../../shared/api/engine";
import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { useToast } from "../../../shared/ui/toastContext";
import { resultCsv } from "../resultCsv";

/**
 * Write rows already in memory to a CSV file the user picks, and toast the
 * outcome. Used by the result grid's selection bar and by an owner that offers
 * the whole set from its own toolbar.
 */
export function useCsvExport() {
  const toast = useToast();
  const t = useT();
  return async (columns: string[], rows: CellValue[][], defaultName: string) => {
    if (!rows.length) return;
    try {
      const path = await save({
        defaultPath: defaultName,
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!path) return;
      await exportSave(path, resultCsv(columns, rows));
      toast(t("ws.grid.exported", { count: rows.length }), "ok");
    } catch (e) {
      toast(appErrorMessage(e, t("ws.grid.exportFail")), "err");
    }
  };
}
