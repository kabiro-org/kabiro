import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildDisplayNameWipFiles, buildPasswordToggleFiles } from "./starter-demo";

const starterRoot = resolve(import.meta.dir, "../../../../templates/starter-app");

describe("Starter demo branch patches", () => {
  test("password visibility toggle cleanly updates starter web.tsx, web.css, and adds an SSR test", async () => {
    const [webTsx, webCss] = await Promise.all([
      readFile(resolve(starterRoot, "src/web.tsx"), "utf8"),
      readFile(resolve(starterRoot, "src/web.css"), "utf8"),
    ]);

    const files = buildPasswordToggleFiles(webTsx, webCss);
    expect(files.map((file) => file.path)).toEqual([
      "src/web.tsx",
      "src/web.css",
      "test/password-toggle.test.ts",
    ]);

    const nextWebTsx = files[0].content;
    expect(nextWebTsx).toContain("const [showPassword, setShowPassword] = createSignal(false);");
    expect(nextWebTsx).toContain('type={showPassword() ? "text" : "password"}');
    expect(nextWebTsx).toContain('class="password-toggle"');
    expect(nextWebTsx).toContain('aria-label={showPassword() ? "Hide password" : "Show password"}');
    expect(nextWebTsx).toContain("setShowPassword(false);");

    const nextWebCss = files[1].content;
    expect(nextWebCss).toContain(".password-field");
    expect(nextWebCss).toContain(".password-toggle");

    const nextTest = files[2].content;
    expect(nextTest).toContain('aria-label="Show password"');
  });

  test("display-name WIP patch cleanly scaffolds Home form and profile server function", async () => {
    const webTsx = await readFile(resolve(starterRoot, "src/web.tsx"), "utf8");
    const files = buildDisplayNameWipFiles(webTsx);
    expect(files.map((file) => file.path)).toEqual([
      "src/server-functions/profile.ts",
      "src/web.tsx",
    ]);
    expect(files[0].content).toContain("export const updateDisplayName");
    expect(files[1].content).toContain(
      'import { updateDisplayName } from "./server-functions/profile.ts";',
    );
    expect(files[1].content).toContain("Save display name");
  });
});
