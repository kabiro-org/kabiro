import { z } from "zod";

export const desktopDriverName = z.enum(["agent-desktop", "cua-driver"]);
export type DesktopDriverName = z.infer<typeof desktopDriverName>;

const desktopRef = z.string().regex(/^@[a-z0-9_-]{1,32}:[a-z0-9_-]{1,32}$/);

export const desktopCallInput = z.discriminatedUnion("name", [
  z.strictObject({
    name: z.literal("desktop_snapshot"),
    arguments: z.strictObject({
      app: z.string().min(1).max(128).optional(),
      windowId: z.string().min(1).max(256).optional(),
      interactiveOnly: z.boolean().default(true),
    }),
  }),
  z.strictObject({
    name: z.literal("desktop_click"),
    arguments: z
      .strictObject({
        ref: desktopRef.optional(),
        x: z.number().int().min(0).max(3840).optional(),
        y: z.number().int().min(0).max(2160).optional(),
        button: z.enum(["left", "right", "middle"]).default("left"),
        double: z.boolean().default(false),
      })
      .refine((value) => Boolean(value.ref || (value.x !== undefined && value.y !== undefined)), {
        message: "desktop_click requires either an accessibility ref or x/y coordinates",
      }),
  }),
  z.strictObject({
    name: z.literal("desktop_type"),
    arguments: z.strictObject({
      text: z.string().min(1).max(4_096),
      ref: desktopRef.optional(),
    }),
  }),
  z.strictObject({
    name: z.literal("desktop_press_key"),
    arguments: z.strictObject({
      key: z.string().min(1).max(64),
    }),
  }),
  z.strictObject({
    name: z.literal("desktop_scroll"),
    arguments: z.strictObject({
      direction: z.enum(["up", "down", "left", "right"]),
      amount: z.number().int().min(1).max(20).default(3),
      ref: desktopRef.optional(),
    }),
  }),
  z.strictObject({
    name: z.literal("desktop_screenshot"),
    arguments: z.strictObject({
      windowId: z.string().min(1).max(256).optional(),
    }),
  }),
  z.strictObject({
    name: z.literal("desktop_launch"),
    arguments: z.strictObject({
      app: z.string().min(1).max(256),
      args: z.array(z.string().max(1_024)).max(32).default([]),
    }),
  }),
  z.strictObject({
    name: z.literal("desktop_shell"),
    arguments: z.strictObject({
      command: z.string().trim().min(1).max(4_096),
      cwd: z.string().max(512).optional(),
      timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
    }),
  }),
]);

export type DesktopCall = z.infer<typeof desktopCallInput>;

export interface DesktopDriverConfig {
  readonly driver: DesktopDriverName;
  readonly display: string;
  readonly visibleCursor: boolean;
  readonly recordDesktop: boolean;
}

export const defaultDesktopDriverConfig: DesktopDriverConfig = {
  driver: "agent-desktop",
  display: ":99",
  visibleCursor: true,
  recordDesktop: true,
};

export const desktopToolCatalogue = desktopCallInput.options.map((option) => ({
  name: option.shape.name.value,
  description: {
    desktop_snapshot:
      "Read the accessibility tree and interactive element refs of the virtual X11 desktop or a specific desktop app window.",
    desktop_click:
      "Move the visible agent cursor to an accessibility ref or screen coordinate and click on the virtual desktop.",
    desktop_type:
      "Type bounded text into the focused desktop element or a specific accessibility ref.",
    desktop_press_key: "Send a keyboard shortcut or navigation key to the active desktop window.",
    desktop_scroll: "Scroll the active desktop surface or a specific accessibility ref.",
    desktop_screenshot: "Capture a bounded JPEG screenshot of the virtual desktop or one window.",
    desktop_launch:
      "Launch an allowed desktop application inside the isolated virtual desktop session.",
    desktop_shell:
      "Run a read-only-origin verification command inside the disposable candidate-checkout sandbox. Records a real PTY terminal replay (.cast) with zero Workspace write or push authority.",
  }[option.shape.name.value],
  inputSchema: z.toJSONSchema(option.shape.arguments, { target: "draft-7" }),
}));

export function desktopQaInstructions(turnID: string, driver: DesktopDriverName = "agent-desktop") {
  return [
    "Kabiro virtual desktop & QA sandbox:",
    `Current turn: ${turnID} (driver: ${driver}, visible X11 cursor enabled).`,
    "For declared web Apps, prefer kabiro_browser_browser_* (CDP) for DOM speed, console logs, and HTTP observations; pointer moves and clicks mirror onto the visible X11 cursor in the desktop recording.",
    "For native desktop apps, multi-window flows, browser chrome, or popups outside DOM, use kabiro_browser_desktop_snapshot and kabiro_browser_desktop_* tools.",
    "For CLI tools, API probes, or non-UI verification against the exact candidate commit, use kabiro_browser_desktop_shell inside the disposable candidate-checkout sandbox. Output is recorded to a chaptered terminal replay (.cast); no Workspace mutations or git pushes are possible.",
  ].join("\n");
}
