import { expect, it } from "vitest";

import {
  closeMnTab,
  forgetBucket,
  initialMnState,
  OBJECTS_TAB_ID,
  openMnTab,
  type MnState,
} from "./workspaceTabs";

const after = (s: MnState, p: Partial<MnState>): MnState => ({ ...s, ...p });

it("opens one settings tab per bucket and shows it again", () => {
  let s = initialMnState();
  s = after(s, openMnTab(s, "bucket", "media"));
  s = after(s, openMnTab(s, "bucket", "logs"));
  s = after(s, openMnTab(s, "bucket", "media"));
  expect(s.tabs).toHaveLength(3);
  expect(s.tabs.find((t) => t.id === s.activeId)?.bucket).toBe("media");
});

it("never closes Objects, and falls back to the tab before", () => {
  let s = initialMnState();
  expect(closeMnTab(s, OBJECTS_TAB_ID)).toEqual({});
  s = after(s, openMnTab(s, "bucket", "media"));
  s = after(s, openMnTab(s, "usage"));
  s = after(s, closeMnTab(s, s.activeId));
  expect(s.tabs.find((t) => t.id === s.activeId)?.bucket).toBe("media");
});

it("forgets a deleted bucket's tab and location", () => {
  let s = after(initialMnState(), { bucket: "media", folder: "a/", sel: "a/b" });
  s = after(s, openMnTab(s, "bucket", "media"));
  s = after(s, forgetBucket(s, "media", "logs"));
  expect(s).toMatchObject({ bucket: "logs", folder: "", sel: null, activeId: OBJECTS_TAB_ID });
});
