import { afterEach, expect, test } from "bun:test";
import { readBoundedJSON, sameKabiroOrigin } from "./http";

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

test.each([
  {
    name: "parses valid bounded JSON",
    body: JSON.stringify({ hello: "world" }),
    maxBytes: 64,
    expected: { ok: true, value: { hello: "world" } },
  },
  {
    name: "rejects payloads exceeding maxBytes with 413",
    body: JSON.stringify({ pad: "x".repeat(100) }),
    maxBytes: 32,
    expected: { ok: false, status: 413, error: "Request body is too large." },
  },
  {
    name: "rejects malformed JSON with 400",
    body: "{not-json",
    maxBytes: 64,
    expected: { ok: false, status: 400, error: "Invalid JSON request body." },
  },
  {
    name: "rejects missing body with 400",
    body: undefined,
    maxBytes: 64,
    expected: { ok: false, status: 400, error: "Request body is required." },
  },
])("readBoundedJSON $name", async ({ body, maxBytes, expected }) => {
  const req = new Request(
    "https://kabiro.example.com/api",
    body === undefined ? { method: "POST" } : { method: "POST", body },
  );
  expect(await readBoundedJSON(req, { maxBytes })).toEqual(expected);
});
