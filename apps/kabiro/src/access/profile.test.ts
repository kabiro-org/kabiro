import { describe, expect, test } from "bun:test";
import { ownProfileInput } from "./commands";
import { sessionSchema } from "./contracts";

describe("account profile & session image contracts", () => {
  test("accepts valid display name and safe raster avatar data URLs", () => {
    const pngDataURL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    expect(ownProfileInput.parse({ name: "  Ada Lovelace  ", image: pngDataURL })).toEqual({
      name: "Ada Lovelace",
      image: pngDataURL,
    });
    expect(ownProfileInput.parse({ name: "Ada", image: null })).toEqual({
      name: "Ada",
      image: null,
    });
  });

  test("rejects SVG, external URLs, empty names, and oversized avatars", () => {
    expect(() => ownProfileInput.parse({ name: "   ", image: null })).toThrow();
    expect(() =>
      ownProfileInput.parse({
        name: "Ada",
        image: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      }),
    ).toThrow();
    expect(() =>
      ownProfileInput.parse({
        name: "Ada",
        image: "https://evil.example/avatar.png",
      }),
    ).toThrow();
    expect(() =>
      ownProfileInput.parse({
        name: "Ada",
        image: `data:image/png;base64,${"A".repeat(190_000)}`,
      }),
    ).toThrow();
  });

  test("sessionSchema preserves optional user image without adding undefined keys", () => {
    const withoutImage = sessionSchema.parse({
      user: { id: "u1", name: "Ada", email: "ada@kabiro.local" },
      systemManager: true,
    });
    expect(withoutImage).toEqual({
      user: { id: "u1", name: "Ada", email: "ada@kabiro.local" },
      systemManager: true,
    });

    const withImage = sessionSchema.parse({
      user: {
        id: "u1",
        name: "Ada",
        email: "ada@kabiro.local",
        image: "data:image/webp;base64,UklGRh4AAABXRUJQ",
      },
      systemManager: false,
    });
    expect(withImage.user.image).toBe("data:image/webp;base64,UklGRh4AAABXRUJQ");
  });
});
