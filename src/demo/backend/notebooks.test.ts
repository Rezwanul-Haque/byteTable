import { describe, expect, it } from "vitest";
import { classify } from "./notebooks";

describe("notebook classify", () => {
  it("matches the desktop's read / write / transaction split", () => {
    expect(classify("SELECT * FROM orders")).toBe("read");
    expect(classify("  -- note\nWITH x AS (SELECT 1) SELECT * FROM x")).toBe("read");
    expect(classify("UPDATE orders SET status = 'x'")).toBe("write");
    expect(classify("DELETE FROM t")).toBe("write");
    expect(classify("CREATE TABLE t (id int)")).toBe("write");
    expect(classify("SELECT 1; DROP TABLE t")).toBe("write");
    for (const sql of ["BEGIN", "commit", "ROLLBACK TO x", "/* c */ savepoint a"]) {
      expect(classify(sql)).toBe("transaction");
    }
  });
});
