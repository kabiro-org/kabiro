import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { requirePinnedImage } from "./preflight";

test("one nonsecret service image owner supplies Helm and Factory runtime packaging", async () => {
  expect(Object.keys(imagePins).sort()).toEqual([
    "forgejo",
    "garage",
    "openbao",
    "postgres",
    "rclone",
    "voice",
    "zero",
  ]);
  for (const image of Object.values(imagePins))
    expect(() => requirePinnedImage(image)).not.toThrow();
  expect(await readFile("deploy/kabiro/Dockerfile", "utf8")).toContain(
    "COPY deploy/helm/kabiro/image-pins.json ./deploy/helm/kabiro/image-pins.json",
  );
});

test("development startup and proof consumers never read or write legacy per-role image files", async () => {
  const sources = [
    "scripts/kabiro/artifacts.ts",
    "test/fixtures/factory-process.ts",
    "test/fixtures/pinned-opencode.ts",
    "test/integration/opencode-coding-questions.test.ts",
  ];
  for (const path of sources) {
    const source = await readFile(path, "utf8");
    for (const obsolete of [
      "runtime-host-image",
      "build-runtime-host-image",
      "browser-tools-image",
      "developer-ide-image",
    ])
      expect(source).not.toContain(obsolete);
    expect(source).not.toMatch(/readFile\([^)]*\$\{name\}-image/);
  }
});
