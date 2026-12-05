import { expect, test } from "bun:test";
import { kabiroBuildDirectory } from "./build-directory";

test("Kabiro build roots keep the packaged default and explicit owned artifacts separate", () => {
  expect(kabiroBuildDirectory("")).toBe(new URL("../dist", import.meta.url).pathname);
  expect(kabiroBuildDirectory("/owned/proof/build")).toBe("/owned/proof/build");
  expect(kabiroBuildDirectory("/owned/proof/build")).not.toBe(kabiroBuildDirectory(""));
});
