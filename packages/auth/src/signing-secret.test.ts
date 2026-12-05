import { describe, expect, test } from "bun:test";
import { developmentSigningSecret, kabiroSigningSecret } from "./signing-secret";

const strong = "s".repeat(40);

describe("kabiro signing secret", () => {
  test("uses the development secret only on a loopback listener", () => {
    expect(kabiroSigningSecret({})).toBe(developmentSigningSecret);
    expect(kabiroSigningSecret({ KABIRO_HOST: "localhost" })).toBe(developmentSigningSecret);
  });

  test("refuses the fallback for any other listener or production", () => {
    for (const environment of [
      { KABIRO_HOST: "0.0.0.0" },
      { KABIRO_BASE_URL: "https://kabiro.example.com" },
      { NODE_ENV: "production" },
      { KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: developmentSigningSecret },
    ])
      expect(() => kabiroSigningSecret(environment)).toThrow("KABIRO_AUTH_SECRET");
  });

  test("requires length outside development but accepts any configured secret locally", () => {
    expect(kabiroSigningSecret({ KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: strong })).toBe(
      strong,
    );
    expect(() =>
      kabiroSigningSecret({ KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: "short" }),
    ).toThrow("32 characters");
    expect(kabiroSigningSecret({ KABIRO_AUTH_SECRET: "short" })).toBe("short");
  });
});
