import { describe, expect, test } from "bun:test";
import {
  computeTooltipPlacement,
  defaultTooltipTiming,
  type InboxToastCandidate,
  resolveTooltipDelay,
  selectNewInboxNotifications,
} from "./client";
import { type IconName, type IconWeight, iconSvgMarkup } from "./icon-glyphs";

describe("UI tooltip timing/placement, feedback states, and icons", () => {
  test("tooltip timing warm-up window and viewport clamping", () => {
    const cold = { active: false, lastHiddenAt: 0 };
    expect(resolveTooltipDelay(cold, "normal", 1_000)).toBe(defaultTooltipTiming.normalDelayMs);
    expect(resolveTooltipDelay(cold, "quick", 1_000)).toBe(defaultTooltipTiming.quickDelayMs);
    expect(resolveTooltipDelay({ active: true, lastHiddenAt: 0 }, "normal", 1_000)).toBe(0);
    expect(resolveTooltipDelay({ active: false, lastHiddenAt: 1_000 }, "normal", 1_250)).toBe(0);
    expect(resolveTooltipDelay({ active: false, lastHiddenAt: 1_000 }, "normal", 2_000)).toBe(
      defaultTooltipTiming.normalDelayMs,
    );

    expect(
      computeTooltipPlacement(
        { left: 200, top: 20, right: 240, bottom: 56, width: 40, height: 36 },
        { width: 120, height: 28 },
        { width: 1280, height: 800 },
      ),
    ).toMatchObject({ side: "bottom", top: 64, left: 160 });
    expect(
      computeTooltipPlacement(
        { left: 1220, top: 750, right: 1260, bottom: 786, width: 40, height: 36 },
        { width: 140, height: 28 },
        { width: 1280, height: 800 },
      ),
    ).toMatchObject({ side: "top", top: 714, left: 1132 });

    // Tall vertical resize divider uses pointer-anchored placement so the tooltip stays at the divider
    expect(
      computeTooltipPlacement(
        { left: 635, top: 64, right: 645, bottom: 890, width: 10, height: 826 },
        { width: 220, height: 28 },
        { width: 1280, height: 900 },
        8,
        8,
        { anchorMode: "pointer", pointerY: 440 },
      ),
    ).toMatchObject({ side: "top", top: 398, left: 530 });
    expect(
      computeTooltipPlacement(
        { left: 635, top: 64, right: 645, bottom: 890, width: 10, height: 826 },
        { width: 220, height: 28 },
        { width: 1280, height: 900 },
        8,
        8,
        { anchorMode: "pointer", pointerY: 70 },
      ),
    ).toMatchObject({ side: "bottom", top: 88, left: 530 });
    expect(
      computeTooltipPlacement(
        { left: 635, top: 64, right: 645, bottom: 890, width: 10, height: 826 },
        { width: 220, height: 28 },
        { width: 1280, height: 900 },
        8,
        8,
        { anchorMode: "pointer" },
      ),
    ).toMatchObject({ side: "top", top: 435, left: 530 });
  });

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
    { name: "agent", weight: "duotone", expectDuotoneLayer: true },
    { name: "system", weight: "duotone", expectDuotoneLayer: true },
    { name: "check", weight: "regular", expectDuotoneLayer: false },
    { name: "check", weight: "duotone", expectDuotoneLayer: true },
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
