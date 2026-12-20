import { describe, expect, test } from "bun:test";
import { type InboxToastCandidate, selectNewInboxNotifications } from "./client";
import { type IconName, type IconWeight, iconSvgMarkup } from "./icon-glyphs";

describe("UI notifications and icons", () => {
  const inboxNotificationCases: ReadonlyArray<{
    readonly label: string;
    readonly items: readonly InboxToastCandidate[];
    readonly seen: readonly string[];
    readonly focus: { readonly chatOpen: boolean; readonly assistantTicketID: string | undefined };
    readonly expectedIDs: readonly string[];
  }> = [
    {
      label: "filters baseline seen items and keeps newly arrived review + input items",
      items: [
        {
          id: "seen-1",
          eventId: "ev-1",
          ticketId: "t1",
          ticketTitle: "Old ticket",
          title: "Old",
          preview: "Already seen",
          target: "review",
        },
        {
          id: "new-review",
          eventId: "ev-2",
          ticketId: "t2",
          ticketTitle: "Auth refactor",
          title: "Ready for review",
          preview: "Checks passed",
          target: "review",
        },
        {
          id: "new-orch",
          eventId: "ev-3",
          ticketId: null,
          ticketTitle: "",
          title: "Orchestrator question",
          preview: "Choose target region",
          target: "conversation",
        },
      ],
      seen: ["seen-1:ev-1"],
      focus: { chatOpen: false, assistantTicketID: undefined },
      expectedIDs: ["new-review", "new-orch"],
    },
    {
      label: "suppresses notifications for the exact open chat thread",
      items: [
        {
          id: "ticket-input",
          eventId: "ev-4",
          ticketId: "t2",
          ticketTitle: "Auth refactor",
          title: "Agent needs input",
          preview: "Confirm migration",
          target: "coding",
        },
        {
          id: "other-ticket",
          eventId: "ev-5",
          ticketId: "t3",
          ticketTitle: "Billing fix",
          title: "Ready for review",
          preview: "Diff ready",
          target: "review",
        },
      ],
      seen: [],
      focus: { chatOpen: true, assistantTicketID: "t2" },
      expectedIDs: ["other-ticket"],
    },
    {
      label: "suppresses main orchestrator toast while main orchestrator chat is open",
      items: [
        {
          id: "orch-open",
          eventId: "ev-6",
          ticketId: null,
          ticketTitle: "",
          title: "Orchestrator waiting",
          preview: "Answer question",
          target: "conversation",
        },
      ],
      seen: [],
      focus: { chatOpen: true, assistantTicketID: undefined },
      expectedIDs: [],
    },
  ];

  test.each(inboxNotificationCases)(
    "selectNewInboxNotifications: $label",
    ({ items, seen, focus, expectedIDs }) => {
      const result = selectNewInboxNotifications(items, new Set(seen), focus);
      expect(result.map((item) => item.id)).toEqual([...expectedIDs]);
    },
  );

  const iconCases: ReadonlyArray<{
    readonly name: IconName;
    readonly weight: IconWeight;
    readonly expectDuotoneLayer: boolean;
  }> = [
    { name: "agent", weight: "regular", expectDuotoneLayer: false },
    { name: "agent-panel", weight: "duotone", expectDuotoneLayer: true },
    { name: "system", weight: "duotone", expectDuotoneLayer: true },
    { name: "ticket", weight: "duotone", expectDuotoneLayer: true },
    { name: "check", weight: "regular", expectDuotoneLayer: false },
    { name: "check", weight: "duotone", expectDuotoneLayer: false },
    { name: "toggle", weight: "regular", expectDuotoneLayer: false },
    { name: "minus-circle", weight: "regular", expectDuotoneLayer: false },
    { name: "tablet", weight: "regular", expectDuotoneLayer: false },
    { name: "smartphone", weight: "regular", expectDuotoneLayer: false },
  ];

  test.each(iconCases)(
    "iconSvgMarkup renders Phosphor $weight glyph for $name",
    ({ name, weight, expectDuotoneLayer }) => {
      const svg = iconSvgMarkup(name, weight);
      expect(svg).toContain('viewBox="0 0 256 256"');
      expect(svg).toContain('fill="currentColor"');
      expect(svg).not.toContain('d=""');
      expect(svg.includes('opacity="0.2"')).toBe(expectDuotoneLayer);
    },
  );
});
