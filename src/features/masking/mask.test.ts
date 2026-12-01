import { describe, expect, it } from "vitest";

import {
  kindOf,
  leafName,
  maskedOf,
  maskFreeText,
  maskSqlText,
  maskTree,
  render,
  tagMasked,
  type MaskConfig,
} from "./mask";

const ALL: MaskConfig = {
  maskEmail: true,
  maskPhone: true,
  maskSecret: true,
  maskPerson: true,
  maskCustom: "",
};
const DEFAULTS: MaskConfig = { ...ALL, maskPerson: false };

describe("kindOf · column names", () => {
  it.each([
    ["email", "email"],
    ["u.email", "email"],
    ["billing_mail", "email"],
    ["customer_phone", "phone"],
    ["mobile", "phone"],
    ["msisdn", "phone"],
    ["whatsapp_no", "phone"],
    ["tel", "phone"],
    ["fax", "phone"],
    ["home_cell", "phone"],
    ["api_token", "secret"],
    ["client_secret", "secret"],
    ["password_hash", "secret"],
    ["pwd", "secret"],
    ["api_key", "secret"],
    ["private_key", "secret"],
    ["credentials", "secret"],
    ["salt", "secret"],
    ["hash", "secret"],
    ["otp_code", "secret"],
    ["session_id", "secret"],
    ["ssn", "secret"],
    ["iban", "secret"],
    ["card_number", "secret"],
    ["card_no", "secret"],
    ["cvv", "secret"],
    ["cvc", "secret"],
    ["txn_id", "secret"],
    ["full_name", "person"],
    ["first_name", "person"],
    ["last_name", "person"],
    ["surname", "person"],
    ["customer_name", "person"],
    ["ship_name", "person"],
    ["bill_name", "person"],
    ["address", "person"],
    ["line1", "person"],
    ["line2", "person"],
    ["postcode", "person"],
    ["zip", "person"],
    ["vat_id", "person"],
    ["birth_date", "person"],
  ])("%s → %s", (col, kind) => {
    expect(kindOf(null, col, ALL)).toBe(kind);
  });

  it("respects the category switches, the custom list and its * patterns", () => {
    expect(kindOf(null, "full_name", DEFAULTS)).toBeNull();
    expect(kindOf(null, "email", { ...ALL, maskEmail: false })).toBeNull();
    expect(kindOf(null, "salary", { ...ALL, maskCustom: "salary, *_note" })).toBe("custom");
    expect(kindOf(null, "staff_note", { ...ALL, maskCustom: "salary, *_note" })).toBe("custom");
    // Custom wins over the built-in categories.
    expect(kindOf(null, "email", { ...ALL, maskCustom: "email" })).toBe("custom");
  });
});

describe("kindOf · values", () => {
  it.each([
    ["grace.rossi@fastmail.com", "email"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-DEF_123", "secret"],
    ["sk_live_9fQ2xLr8TzB1mVe7", "secret"],
    ["ghp_abcdefghijklmnop", "secret"],
    ["xoxb-123456789012345", "secret"],
    ["AKIAABCDEFGHIJKLMNOP", "secret"],
    ["key-abcdefghijklmn", "secret"],
    ["0123456789abcdef0123456789abcdef", "secret"],
    ["QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZn", "secret"],
    ["+31 20 555 0142", "phone"],
    ["(020) 555-0142", "phone"],
  ])("%s → %s", (value, kind) => {
    expect(kindOf(value, "e", ALL)).toBe(kind);
  });

  it.each([
    ["2025-12-11 14:45:25"],
    ["ORD-2025-00012"],
    [
      "the quick brown fox jumps over the lazy dog while the cat sleeps on a warm mat near the old door",
    ],
    [12],
    [true],
    [null],
    [""],
  ])("never masks %s", (value) => {
    expect(kindOf(value, "note", ALL)).toBeNull();
  });

  it("does not mask a plain column like country", () => {
    expect(kindOf("DE", "country", ALL)).toBeNull();
  });
});

describe("render", () => {
  it("draws each category", () => {
    expect(render("grace@fastmail.com", "email")).toBe("g••••@•••••.com");
    expect(render("+31 20 555 0142", "phone")).toBe("+•• ••• ••• •42");
    expect(render("Grace Rossi", "person")).toBe("G•••• R••••");
    expect(render("sk_live_123", "secret")).toBe("••••••••••••");
    expect(render("x", "custom")).toBe("••••••••••••");
  });

  it("never reveals the original's length", () => {
    expect(render("a@b.io", "email").length).toBe(
      render("bartholomew.longname@example.io", "email").length,
    );
    expect(render("+1 555 0100 123", "phone").length).toBe(
      render("+44 20 7946 0958 42", "phone").length,
    );
  });
});

describe("maskSqlText", () => {
  it("masks literals that look sensitive, or that the caller names", () => {
    const sql = "UPDATE t SET email = 'g@x.com', note = 'hi', pw = 'abc' WHERE id = 1";
    expect(maskSqlText(sql, DEFAULTS, new Map([["abc", "••••••••••••"]]))).toBe(
      "UPDATE t SET email = 'g••••@•••••.com', note = 'hi', pw = '••••••••••••' WHERE id = 1",
    );
    expect(maskSqlText("SELECT N'a@b.com'", DEFAULTS)).toBe("SELECT N'a••••@•••••.com'");
  });
});

describe("maskTree · documents", () => {
  const none = () => false;
  const doc = {
    _id: { $oid: "65a1b2c3d4e5f60718293a4b" },
    name: "Widget",
    email: "ann@example.com",
    props: { contact: { phone: "+44 20 7946 0958" }, note: "hi" },
    address: { line1: "1 High St", city: "Leeds" },
    tags: ["a", "b"],
    emails: ["x@example.com", "plain text"],
    blob: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
    ts: { $date: "2026-06-11T20:51:10.074Z" },
  };

  it("masks sensitive fields at any depth and leaves the rest", () => {
    const { value, masked } = maskTree(doc, null, ALL, none);
    const v = value as typeof doc;
    expect(masked).toBe(true);
    expect(v.name).toBe("Widget");
    expect(v.email).toBe(render("ann@example.com", "email"));
    expect(v.props.contact.phone).toBe(render("+44 20 7946 0958", "phone"));
    expect(v.props.note).toBe("hi");
    expect(v._id).toEqual(doc._id);
    expect(v.ts).toEqual(doc.ts);
    expect(v.tags).toEqual(["a", "b"]);
  });

  it("masks a sensitive field whole, whatever it holds", () => {
    const v = maskTree(doc, null, ALL, none).value as Record<string, unknown>;
    expect(typeof v.address).toBe("string");
    expect(JSON.stringify(v)).not.toContain("High St");
  });

  it("judges array items by value, and masks a sensitive-named array whole", () => {
    const v = maskTree(doc, null, ALL, none).value as Record<string, unknown>;
    expect(v.emails).toEqual([render("x@example.com", "email"), "plain text"]);
    expect(maskTree(["+44 20 7946 0958"], "phone", ALL, none).value).toBe(
      render(["+44 20 7946 0958"], "phone"),
    );
    expect(v.blob).toBe(render(doc.blob, "secret"));
  });

  it("never lets a real sensitive value through", () => {
    const text = JSON.stringify(maskTree(doc, null, ALL, none).value);
    for (const raw of ["ann@example.com", "7946", "eyJhbGci", "x@example.com"]) {
      expect(text).not.toContain(raw);
    }
  });

  it("shows a revealed field in the clear, down its whole subtree", () => {
    const v = maskTree(doc, null, ALL, (k) => k === "props").value as typeof doc;
    expect(v.props.contact.phone).toBe("+44 20 7946 0958");
    expect(v.email).not.toBe("ann@example.com");
  });

  it("reports nothing masked for a harmless document", () => {
    const r = maskTree({ a: 1, b: { c: "x" } }, null, ALL, none);
    expect(r).toEqual({ value: { a: 1, b: { c: "x" } }, masked: false });
  });

  it("masks a scalar by the key it sits under", () => {
    expect(maskTree("secret-ish", "api_token", ALL, none).masked).toBe(true);
    expect(maskTree("plain", "title", ALL, none).masked).toBe(false);
  });
});

describe("maskTree · tagged", () => {
  it("tags each masked part so a typed view can draw it as masked", () => {
    const v = maskTree({ email: "ann@example.com", n: 1 }, null, ALL, () => false, tagMasked)
      .value as Record<string, unknown>;
    expect(maskedOf(v.email)).toBe(render("ann@example.com", "email"));
    expect(maskedOf(v.n)).toBeNull();
    expect(maskedOf({ $oid: "x" })).toBeNull();
  });
});

describe("maskFreeText · shell replies", () => {
  it("masks sensitive-looking words and keeps the rest", () => {
    const out = maskFreeText(
      '1) "email"\n2) "ann@example.com" token=sk_live_abcdef1234567890',
      ALL,
    );
    expect(out).toContain('1) "email"');
    expect(out).not.toContain("ann@example.com");
    expect(out).not.toContain("sk_live_abcdef1234567890");
    expect(out).toContain("token=");
  });

  it("leaves ordinary text alone", () => {
    expect(maskFreeText("OK (integer) 42 hello world", ALL)).toBe("OK (integer) 42 hello world");
  });
});

describe("leafName", () => {
  it("is the key's last segment", () => {
    expect(leafName("user:42:email")).toBe("email");
    expect(leafName("cfg/api_key")).toBe("api_key");
    expect(leafName("plain")).toBe("plain");
  });
});
