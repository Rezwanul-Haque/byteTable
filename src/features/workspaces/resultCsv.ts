import type { CellValue } from "../../shared/api/engine";

function csvField(v: CellValue | undefined): string {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** Result rows as CSV text with a header line, in the order given. */
export function resultCsv(columns: string[], rows: CellValue[][]): string {
  return [columns.join(",")]
    .concat(rows.map((r) => columns.map((_, ci) => csvField(r[ci])).join(",")))
    .join("\n");
}
