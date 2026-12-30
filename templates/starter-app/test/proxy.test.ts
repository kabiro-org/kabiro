import assert from "node:assert/strict";
import { test } from "node:test";
import { appProxyContext } from "../src/proxy.ts";

const id = "01994a7d-0000-7000-8000-000000000001";
const label = `${id.replaceAll("-", "")}-app.runtime`;
const prefix = `/runtime/${id}/preview/app`;
const hdr = (host: string, proto = "http", p = prefix) => ({
  "x-forwarded-host": host,
  "x-forwarded-proto": proto,
  "x-forwarded-prefix": p,
});

test("Kabiro App context supports loopback, wildcard TLS, and root isolation", () => {
  const h = hdr(`${label}.localhost:58000`);
  assert.deepEqual(appProxyContext(h), {
    origin: `http://${label}.localhost:58000`,
    basePath: prefix,
  });
  assert.deepEqual(appProxyContext(new Headers(h)), appProxyContext(h));
  assert.deepEqual(appProxyContext(hdr(`${label}.kabiro.example.com`, "https")), {
    origin: `https://${label}.kabiro.example.com`,
    basePath: prefix,
  });
  for (const [p, host] of [
    ["http", `${label}.localhost:58000`],
    ["https", `${label}.kabiro.example.com`],
  ] as const)
    assert.deepEqual(appProxyContext(hdr(host, p, "")), { origin: `${p}://${host}`, basePath: "" });
  for (const host of [
    "kabiro.example.com",
    "other-app.runtime.kabiro.example.com",
    `${label}.kabiro.example.com/path`,
    `${label}.kabiro.example.com?redirect=other`,
    `key@${label}.kabiro.example.com`,
  ])
    assert.equal(appProxyContext(hdr(host, "https", "")), undefined);
});

test("invalid forwarding rejects mismatched Attempts, credentials, paths, and non-TLS public origins", () => {
  for (const host of [
    `${"a".repeat(32)}-app.runtime.localhost:58000`,
    `${label}.localhost:58000/path`,
    `${label}.localhost:58000?redirect=other`,
    `${label}.localhost:58000#other`,
    `key@${label}.localhost:58000`,
    `${label}.kabiro.example.com`,
    `${label}.bad..example`,
    `${label}.localhost@other.example`,
    `${label}.localhost:99999`,
    `${id.replaceAll("-", "")}.app.runtime.localhost:58000`,
    `${id.replaceAll("-", "").toUpperCase()}-app.runtime.localhost:58000`,
    `${label}.localhost,other.example`,
    `${label}.localhost\\@other.example`,
  ])
    assert.equal(appProxyContext(hdr(host)), undefined);
  assert.equal(appProxyContext(hdr(`${label}.localhost:58000`, "javascript")), undefined);
  assert.equal(
    appProxyContext(hdr(`${label}.localhost:58000`, "http", "/runtime/other/app")),
    undefined,
  );
  assert.equal(appProxyContext(hdr(`${label}.localhost:58000`, "http", `${prefix}/..`)), undefined);
});
