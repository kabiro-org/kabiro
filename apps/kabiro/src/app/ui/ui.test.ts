import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  computeTooltipPlacement,
  copyFeedbackLabel,
  defaultTooltipTiming,
  type InboxToastCandidate,
  resolveTooltipDelay,
  saveFeedback,
  selectNewInboxNotifications,
} from "./client";
import { computeGlassPointerState } from "./theme";

describe("UI motion, tooltip timing/placement, and feedback states", () => {
  test("computeGlassPointerState tracks lift magnet, wide pill attenuation, sheen/highlight, and clamping", () => {
    expect(
      computeGlassPointerState({ left: 100, top: 40, width: 36, height: 36 }, 118, 58, "lift"),
    ).toEqual({
      px: 18,
      py: 18,
      mx: 0,
      my: 0,
    });
    const pulled = computeGlassPointerState(
      { left: 100, top: 40, width: 36, height: 36 },
      136,
      76,
      "lift",
      2.5,
    );
    expect({ px: pulled.px, py: pulled.py }).toEqual({ px: 36, py: 36 });
    expect(pulled.mx).toBeGreaterThan(0);
    expect(pulled.mx).toBeLessThanOrEqual(2.5);
    expect(pulled.my).toBeGreaterThan(0);
    expect(pulled.my).toBeLessThanOrEqual(2.5);

    const compact = computeGlassPointerState(
      { left: 0, top: 0, width: 36, height: 36 },
      36,
      18,
      "lift",
      2.5,
    );
    const wide = computeGlassPointerState(
      { left: 0, top: 0, width: 180, height: 36 },
      180,
      18,
      "lift",
      2.5,
    );
    expect(wide.mx).toBeLessThan(compact.mx);
    expect(wide.mx).toBe(2);

    expect(
      computeGlassPointerState({ left: 50, top: 20, width: 240, height: 120 }, 170, 60, "sheen"),
    ).toEqual({
      px: 120,
      py: 40,
      mx: 0,
      my: 0,
    });
    expect(
      computeGlassPointerState({ left: 50, top: 20, width: 300, height: 40 }, 80, 30, "highlight"),
    ).toEqual({
      px: 30,
      py: 10,
      mx: 0,
      my: 0,
    });

    const clamped = computeGlassPointerState(
      { left: 10, top: 10, width: 40, height: 40 },
      500,
      -100,
      "lift",
      2.5,
    );
    expect({ px: clamped.px, py: clamped.py, mx: clamped.mx }).toEqual({ px: 40, py: 0, mx: 2.5 });
    expect(clamped.my).toBeLessThan(0);
  });

  test("tooltip timing warm-up window, viewport clamping, and save/copy feedback labels", () => {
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

    expect(saveFeedback("idle")).toEqual({ state: "idle", message: "" });
    expect(saveFeedback("dirty")).toEqual({
      state: "idle",
      message: "Changes will save automatically",
    });
    expect(saveFeedback("saving")).toEqual({ state: "pending", message: "Saving…" });
    expect(saveFeedback("saved")).toEqual({ state: "success", message: "Saved" });
    expect(saveFeedback("error")).toEqual({
      state: "error",
      message: "Not saved. Your draft is retained.",
    });
    expect(copyFeedbackLabel("idle", "Copy URL")).toBe("Copy URL");
    expect(copyFeedbackLabel("pending")).toBe("Copying…");
    expect(copyFeedbackLabel("success")).toBe("Copied");
    expect(copyFeedbackLabel("error")).toBe("Copy failed");
  });

  test.each([
    {
      label: "icon SVG defaults and fixed glyphs",
      file: "icon.tsx",
      mustContain: [
        'fill="none"',
        'stroke="currentColor"',
        'stroke-width="1.7"',
        'cx="6" cy="12" r="1.5" fill="currentColor" stroke="none"',
        '<rect x="5" y="4" width="14" height="16" rx="2" />',
      ],
      mustNotContain: ['cx="5" cy="12" r="1"', "L13 3m-5 9 7-7"],
    },
    {
      label: "TicketChecks collapsible selectors and line tokens",
      file: "../styles/surfaces.css",
      mustContain: [
        ".ticket-checks[data-open]",
        '.ticket-checks > [data-slot="collapsible-trigger"]',
      ],
      mustNotContain: [
        ".ticket-checks[open]",
        ".ticket-checks > summary",
        "--border-subtle",
        "--border-default",
      ],
    },
    {
      label: "Popover/menu open animation scoped away from @ui-sdk slotted popups",
      file: "../styles/materials.css",
      mustContain: ["&:not([data-slot])"],
      mustNotContain: [],
    },
    {
      label: "Ticket secondary menu drops quiet-button and check-icon rotation",
      file: "../../planning/tickets/ticket-secondary-menu.tsx",
      mustContain: ["data-menu-chevron", "ticket-menu-group-label", 'icon="info"'],
      mustNotContain: [
        "quiet-button",
        "[&>span+svg]:-rotate-90",
        "glass-menu",
        "reloadReview",
        "retryAutoReview",
      ],
    },
    {
      label: "Ticket checks uses text-danger for danger outcomes",
      file: "../../planning/tickets/ticket-checks.tsx",
      mustContain: ['outcome() === "danger"', "attention text-danger"],
      mustNotContain: ["TicketSecondaryActions", "useTicketSecondaryMenu"],
    },
    {
      label: "Ticket people picker uses embedded menu context and flat option rows",
      file: "../../planning/inbox/ticket-people.tsx",
      mustContain: ["useTicketSecondaryMenu", "focus-within:border-focus"],
      mustNotContain: ['PICKER_OPTION_BUTTON_CLASS =\n  "quiet-button', "glass-menu"],
    },
  ])("$label", ({ file, mustContain, mustNotContain }) => {
    const source = readFileSync(join(import.meta.dir, file), "utf8");
    for (const token of mustContain) expect(source).toContain(token);
    for (const token of mustNotContain) expect(source).not.toContain(token);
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
});
