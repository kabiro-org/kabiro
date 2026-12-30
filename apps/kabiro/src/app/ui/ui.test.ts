import { describe, expect, test } from "bun:test";
import { type InboxToastCandidate, selectNewInboxNotifications } from "./client";
import { type IconName, iconPaths } from "./icon-glyphs";
import { base64UrlToUint8Array, resolveKabiroProtocolPath } from "./pwa";

const item = (
  id: string,
  ticketId: string | null,
  target: InboxToastCandidate["target"],
): InboxToastCandidate => ({
  id,
  eventId: `ev-${id}`,
  ticketId,
  ticketTitle: id,
  title: id,
  preview: id,
  target,
});

describe("UI notifications and icons", () => {
  test.each([
    [
      "filters seen and keeps new review + orchestrator items",
      [
        item("seen", "t1", "review"),
        item("rev", "t2", "review"),
        item("orch", null, "conversation"),
      ],
      ["seen:ev-seen"],
      { chatOpen: false, assistantTicketID: undefined },
      ["rev", "orch"],
    ],
    [
      "suppresses notifications for open ticket thread",
      [item("cur", "t2", "coding"), item("other", "t3", "review")],
      [],
      { chatOpen: true, assistantTicketID: "t2" },
      ["other"],
    ],
    [
      "suppresses main orchestrator toast when open",
      [item("orch", null, "conversation")],
      [],
      { chatOpen: true, assistantTicketID: undefined },
      [],
    ],
  ] as const)("selectNewInboxNotifications: %s", (_label, items, seen, focus, expected) => {
    expect(selectNewInboxNotifications(items, new Set(seen), focus).map((i) => i.id)).toEqual([
      ...expected,
    ]);
  });

  test.each([
    ["agent", false],
    ["agent-panel", true],
    ["system", true],
    ["ticket", true],
    ["check", false],
    ["chevron-right", false],
    ["alert-circle", false],
  ] as const)("iconPaths provides non-empty path for %s", (name: IconName, hasFill) => {
    const [regular, fill] = iconPaths(name);
    expect(regular.length).toBeGreaterThan(0);
    expect(Boolean(fill)).toBe(hasFill);
  });

  test.each([
    ["web+kabiro://projects/p1/tickets/t1", "/projects/p1/tickets/t1"],
    ["web+kabiro:///projects/p1?beside=ide", "/projects/p1?beside=ide"],
    ["web+kabiro://settings", "/settings"],
    ["/projects/p1/wiki", "/projects/p1/wiki"],
    ["https://evil.example/projects/p1", undefined],
    ["javascript:alert(1)", undefined],
    ["web+kabiro://api/events/invalidation", undefined],
    ["", undefined],
  ] as const)("resolveKabiroProtocolPath(%s) -> %s", (raw, expected) => {
    expect(resolveKabiroProtocolPath(raw)).toBe(expected);
  });

  test("base64UrlToUint8Array decodes unpadded URL-safe base64 keys", () => {
    const decoded = base64UrlToUint8Array("AQID-_8");
    expect([...decoded]).toEqual([1, 2, 3, 251, 255]);
  });
});
