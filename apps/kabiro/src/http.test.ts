import { afterEach, expect, test } from "bun:test";
import { sameKabiroOrigin } from "./http";

const base = process.env["KABIRO_BASE_URL"];
afterEach(() => {
  if (base === undefined) delete process.env["KABIRO_BASE_URL"];
  else process.env["KABIRO_BASE_URL"] = base;
});

test("only the exact Kabiro origin passes, and a malformed origin is refused without throwing", () => {
  process.env["KABIRO_BASE_URL"] = "https://kabiro.example.com/";
  const request = (origin?: string) =>
    new Request("https://kabiro.example.com/x", origin ? { headers: { origin } } : {});
  expect(sameKabiroOrigin(request("https://kabiro.example.com"))).toBe(true);
  expect(sameKabiroOrigin(request("https://evil.example.com"))).toBe(false);
  expect(sameKabiroOrigin(request("null"))).toBe(false);
  expect(sameKabiroOrigin(request())).toBe(false);
  expect(
    sameKabiroOrigin(request("https://injected.example.com"), "https://injected.example.com"),
  ).toBe(true);
  expect(
    sameKabiroOrigin(request("https://kabiro.example.com"), "https://injected.example.com"),
  ).toBe(false);
});
