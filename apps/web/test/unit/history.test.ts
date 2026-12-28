import { expect, test } from "vitest";
import { describeHistory } from "../../lib/history.ts";

const KNOWN = [
  "community_created",
  "server_connected",
  "group_connected",
  "settings_changed",
  "went_live",
  "paused",
  "resumed",
  "place_claimed",
  "personal_data_erased",
];

test("every line is a sentence, without inner names", () => {
  for (const action of [...KNOWN, "something_new"]) {
    const line = describeHistory({ action, reason: null, detail: {} });
    expect(line).toMatch(/^[A-Z].*\.$/);
    expect(line).not.toMatch(/_|undefined|null|NaN/);
  }
});
