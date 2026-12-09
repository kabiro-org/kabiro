import { expect, test } from "bun:test";
import { forgeBackchannelMetadata, forgeBackchannelOrigin } from "./forge-issuer";

test("cluster discovery retains the public issuer and browser authorization endpoints", () => {
  const publicMetadata = {
    issuer: "https://kabiro.example/api/auth",
    authorization_endpoint: "https://kabiro.example/api/auth/oauth2/authorize",
    token_endpoint: "https://kabiro.example/api/auth/oauth2/token",
    userinfo_endpoint: "https://kabiro.example/api/auth/oauth2/userinfo",
    jwks_uri: "https://kabiro.example/api/auth/jwks",
  };
  const internal = forgeBackchannelMetadata(
    publicMetadata,
    forgeBackchannelOrigin("http://kabiro.portable.svc:3000"),
  );
  expect(internal.issuer).toBe(publicMetadata.issuer);
  expect(internal.authorization_endpoint).toBe(publicMetadata.authorization_endpoint);
  expect(internal.token_endpoint).toBe("http://kabiro.portable.svc:3000/api/auth/oauth2/token");
  expect(internal.jwks_uri).toBe("http://kabiro.portable.svc:3000/api/auth/jwks");
  expect(forgeBackchannelMetadata(publicMetadata, undefined)).toBe(publicMetadata);
});

test("cleartext backchannels are confined to qualified cluster Services", () => {
  expect(forgeBackchannelOrigin("https://kabiro.example")?.origin).toBe("https://kabiro.example");
  for (const value of [
    "http://kabiro.example",
    "http://kabiro.portable.svc.attacker.example",
    "http://secret@kabiro.portable.svc",
    "http://kabiro.portable.svc/path",
    "http://kabiro.portable.svc?other=origin",
    "file:///etc/passwd",
  ])
    expect(() => forgeBackchannelOrigin(value)).toThrow();
});
