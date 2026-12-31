import { cloneColumns, type BoardDoc } from "../brainstorm_board/model";
import { emptyBoard } from "../brainstorm_board/seed";
import type { AdhocSchema } from "./core";

/**
 * What a file's board starts as: its one table as a draft card, which is what
 * there is to plan from (splitting it up, giving it a key).
 */
export function fileBoard(schema: AdhocSchema): BoardDoc {
  return {
    ...emptyBoard(schema.name),
    objects: {
      file: {
        id: "file",
        type: "table",
        layer: "schema",
        origin: "draft",
        x: 80,
        y: 60,
        name: schema.name,
        columns: cloneColumns(
          schema.columns.map((c) => ({
            name: c.name,
            type: c.type.toLowerCase(),
            nullable: c.nullable,
          })),
        ),
      },
    },
    order: ["file"],
  };
}
