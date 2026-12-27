import { describe, expect, test } from "bun:test";
import { type InboxToastCandidate, selectNewInboxNotifications } from "./client";
import { type IconName, type IconWeight, iconSvgMarkup } from "./icon-glyphs";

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
    ["agent", "regular", false],
    ["agent-panel", "duotone", true],
    ["system", "duotone", true],
    ["ticket", "duotone", true],
    ["check", "regular", false],
    ["check", "duotone", false],
    ["chevron-right", "regular", false],
    ["alert-circle", "regular", false],
  ] as const)("iconSvgMarkup renders %s (%s)", (name: IconName, weight: IconWeight, duotone) => {
    const svg = iconSvgMarkup(name, weight);
    expect(svg).toContain('viewBox="0 0 256 256"');
    expect(svg).not.toContain('d=""');
    expect(svg.includes('opacity="0.2"')).toBe(duotone);
  });
});
