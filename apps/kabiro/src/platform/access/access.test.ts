import { describe, expect, test } from "bun:test";
import { ownProfileInput } from "./commands";
import { sessionSchema } from "./contracts";

describe("access profile contracts", () => {
  test("ownProfileInput and sessionSchema validate display names and raster avatar data URLs", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    expect(ownProfileInput.parse({ name: "  Ada Lovelace  ", image: png })).toEqual({
      name: "Ada Lovelace",
      image: png,
    });
    expect(ownProfileInput.parse({ name: "Ada", image: null })).toEqual({
      name: "Ada",
      image: null,
    });
    for (const bad of [
      { name: "   ", image: null },
      { name: "Ada", image: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
      { name: "Ada", image: "https://evil.example/avatar.png" },
      { name: "Ada", image: `data:image/png;base64,${"A".repeat(190_000)}` },
    ])
      expect(() => ownProfileInput.parse(bad)).toThrow();

    expect(
      sessionSchema.parse({
        user: { id: "u1", name: "Ada", email: "ada@kabiro.local" },
        systemManager: true,
      }),
    ).toEqual({
      user: { id: "u1", name: "Ada", email: "ada@kabiro.local" },
      systemManager: true,
    });
    expect(
      sessionSchema.parse({
        user: {
          id: "u1",
          name: "Ada",
          email: "ada@kabiro.local",
          image: "data:image/webp;base64,UklGRh4AAABXRUJQ",
        },
        systemManager: false,
      }).user.image,
    ).toBe("data:image/webp;base64,UklGRh4AAABXRUJQ");
  });
});
