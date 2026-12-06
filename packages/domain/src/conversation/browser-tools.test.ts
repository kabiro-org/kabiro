import { expect, test } from "bun:test";
import { buildBrowserCallInput, buildBrowserInstructions } from "./browser-tools";
import { desktopCallInput, desktopQaInstructions, desktopToolCatalogue } from "./desktop-tools";

test("Build browser instructions distinguish System Contract App IDs from runtime channels", () => {
  const instructions = buildBrowserInstructions("owned-turn");
  expect(instructions).toContain("primaryApp is always the browser channel app");
  expect(instructions).toContain("other declared Apps use app-<App ID>");
  expect(instructions).toContain("primaryApp web must be opened as app, not web");
});

test("native browser guidance uses tools and inline images without the CLI detour", () => {
  const instructions = buildBrowserInstructions("owned-turn");
  expect(instructions).toContain("kabiro_browser_browser_open");
  expect(instructions).toContain("Inspect the image directly");
  expect(instructions).not.toContain("browser-client");
  expect(instructions).not.toContain("270000");
  expect(instructions).toContain("Never repeat an unconfirmed UI mutation");
});

test("browser HTTP observations expose only a bounded read cursor, not a request tool", () => {
  for (const args of [{}, { after: 12 }])
    expect(
      buildBrowserCallInput.safeParse({ name: "browser_http_observations", arguments: args })
        .success,
    ).toBe(true);
  for (const args of [
    { after: -1 },
    { after: 1.5 },
    { after: Number.MAX_SAFE_INTEGER + 1 },
    { url: "http://other/" },
    { app: "other" },
    { headers: { authorization: "secret" } },
    { method: "POST" },
  ])
    expect(
      buildBrowserCallInput.safeParse({ name: "browser_http_observations", arguments: args })
        .success,
    ).toBe(false);
  expect(buildBrowserInstructions("owned-turn")).toContain("browser_http_observations");
});
test("Build browser exposes bounded mobile viewport and keyboard controls", () => {
  for (const call of [
    { name: "browser_resize", arguments: { width: 390, height: 720 } },
    { name: "browser_press_key", arguments: { key: "Tab" } },
    { name: "browser_press_key", arguments: { key: "Shift+Tab" } },
    { name: "browser_press_key", arguments: { key: "Enter" } },
  ])
    expect(buildBrowserCallInput.safeParse(call).success).toBe(true);
  for (const call of [
    { name: "browser_resize", arguments: { width: 319, height: 720 } },
    { name: "browser_resize", arguments: { width: 1281, height: 720 } },
    { name: "browser_resize", arguments: { width: 390, height: 721 } },
    { name: "browser_resize", arguments: { width: 390, height: 0 } },
    { name: "browser_resize", arguments: { width: 390.5, height: 720 } },
    { name: "browser_resize", arguments: { width: 390, height: 720, pageId: 2 } },
    { name: "browser_press_key", arguments: { key: "Control+L" } },
    { name: "browser_press_key", arguments: { key: "Enter", text: "script" } },
  ])
    expect(buildBrowserCallInput.safeParse(call).success).toBe(false);
  const instructions = buildBrowserInstructions("owned-turn");
  expect(instructions).toContain("browser_resize {width,height}");
  expect(instructions).toContain("browser_press_key {key}");
});

test.each([
  ["snapshot default", { name: "desktop_snapshot", arguments: {} }, true],
  ["click by ref", { name: "desktop_click", arguments: { ref: "@s1a2b3:e8" } }, true],
  ["click by coordinates", { name: "desktop_click", arguments: { x: 120, y: 240 } }, true],
  ["click missing target", { name: "desktop_click", arguments: {} }, false],
  ["click invalid ref", { name: "desktop_click", arguments: { ref: "@e8" } }, false],
  ["shell valid command", { name: "desktop_shell", arguments: { command: "bun test" } }, true],
  ["shell empty command", { name: "desktop_shell", arguments: { command: "   " } }, false],
  [
    "shell huge timeout",
    { name: "desktop_shell", arguments: { command: "ls", timeoutMs: 999999 } },
    false,
  ],
])("desktop computer-use tool schema validation: %s", (_label, call, valid) => {
  expect(desktopCallInput.safeParse(call).success).toBe(valid);
});

test("desktop QA instructions and catalogue expose Kabiro-owned facade for agent-desktop", () => {
  expect(desktopToolCatalogue.map((tool) => tool.name)).toEqual([
    "desktop_snapshot",
    "desktop_click",
    "desktop_type",
    "desktop_press_key",
    "desktop_scroll",
    "desktop_screenshot",
    "desktop_launch",
    "desktop_shell",
  ]);
  const instructions = desktopQaInstructions("turn-1");
  expect(instructions).toContain("agent-desktop");
  expect(instructions).toContain("visible X11 cursor");
  expect(instructions).toContain("desktop_shell");
});
