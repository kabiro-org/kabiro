import { describe, expect, test } from "bun:test";
import { developmentSigningSecret, factorySigningSecret } from "./signing-secret";

const strong = "s".repeat(40);

describe("factory signing secret", () => {
  test("uses the development secret only on a loopback listener", () => {
    expect(factorySigningSecret({})).toBe(developmentSigningSecret);
    expect(factorySigningSecret({ KABIRO_HOST: "localhost" })).toBe(developmentSigningSecret);
  });

  test("refuses the fallback for any other listener or production", () => {
    for (const environment of [
      { KABIRO_HOST: "0.0.0.0" },
      { KABIRO_BASE_URL: "https://kabiro.example.com" },
      { NODE_ENV: "production" },
      { KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: developmentSigningSecret },
    ])
      expect(() => factorySigningSecret(environment)).toThrow("KABIRO_AUTH_SECRET");
  });

  test("requires length outside development but accepts any configured secret locally", () => {
    expect(factorySigningSecret({ KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: strong })).toBe(
      strong,
    );
    expect(() =>
      factorySigningSecret({ KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: "short" }),
    ).toThrow("32 characters");
    expect(factorySigningSecret({ KABIRO_AUTH_SECRET: "short" })).toBe("short");
  });
});
