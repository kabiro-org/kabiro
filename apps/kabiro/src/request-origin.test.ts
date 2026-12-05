import { expect, test } from "bun:test";
import { kabiroRequestURL } from "./request-origin";
import { appRuntimeOrigin } from "./runtime-origins";
import { developerIDEOrigin } from "./workspace/developer-ide-origin";

const kabiro = "https://kabiro.example.com";
const id = "01994a7d-0000-7000-8000-000000000001";

test("configured public identities survive TLS termination without trusting forwarded headers", () => {
  for (const publicOrigin of [
    kabiro,
    appRuntimeOrigin(kabiro, id, "app"),
    developerIDEOrigin(kabiro, id, 1),
  ]) {
    const incoming = new URL("/runtime/path?version=1", publicOrigin);
    incoming.protocol = "http:";
    const request = new Request(incoming, {
      headers: { "x-forwarded-proto": "http", "x-forwarded-host": "other.example" },
    });
    expect(kabiroRequestURL(request, kabiro).href).toBe(`${publicOrigin}/runtime/path?version=1`);
  }
});

test("internal, foreign, nested and different-listener requests cannot claim a public identity", () => {
  for (const incoming of [
    "http://kabiro-internal.kabiro.svc:3000/path",
    "http://unrelated.example/path",
    "http://kabiro.example.com.unrelated.example/path",
    "http://one.two.runtime.kabiro.example.com/path",
    "http://kabiro.example.com:8443/path",
    "http://one.runtime.kabiro.example.com:8443/path",
  ]) {
    const request = new Request(incoming, {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "kabiro.example.com",
        forwarded: "proto=https;host=kabiro.example.com",
      },
    });
    expect(kabiroRequestURL(request, kabiro).href).toBe(incoming);
  }
  const local = new Request("http://127.0.0.1:58000/path", {
    headers: { "x-forwarded-proto": "https" },
  });
  expect(kabiroRequestURL(local, "http://127.0.0.1:58000").href).toBe(local.url);
  expect(kabiroRequestURL(local).href).toBe(local.url);
});

test("non-default public ports and loopback editor listeners stay distinct", () => {
  for (const publicKabiro of ["https://kabiro.example.com:8443", "https://127.0.0.1:58000"]) {
    const publicEditor = developerIDEOrigin(publicKabiro, id, 1);
    const incoming = new URL("/editor/route", publicEditor);
    incoming.protocol = "http:";
    expect(kabiroRequestURL(new Request(incoming), publicKabiro).href).toBe(
      `${publicEditor}/editor/route`,
    );
    incoming.port = "58001";
    expect(kabiroRequestURL(new Request(incoming), publicKabiro).href).toBe(incoming.href);
  }
});
