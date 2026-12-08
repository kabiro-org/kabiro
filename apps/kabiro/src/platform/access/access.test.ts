import { describe, expect, test } from "bun:test";
import { ownProfileInput } from "./commands";
import { sessionSchema } from "./contracts";
import { WriterActivity, writerIdleMilliseconds } from "./writer-activity";

describe("access profile contracts and writer activity", () => {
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

  test("WriterActivity distinguishes heartbeats from edits and discards presence across epochs/restarts", () => {
    let now = 0;
    const presence = new WriterActivity(() => now);
    expect(presence.snapshot("change", "anna", "1")).toEqual({
      idle: false,
      secondsSinceEdit: null,
      connected: false,
    });
    presence.observe("change", "anna", "1", "edit");
    now = writerIdleMilliseconds;
    presence.observe("change", "anna", "1", "heartbeat");
    expect(presence.snapshot("change", "anna", "1")).toEqual({
      idle: true,
      secondsSinceEdit: 300,
      connected: true,
    });
    presence.observe("change", "anna", "1", "edit");
    expect(presence.snapshot("change", "anna", "1").idle).toBe(false);

    now += writerIdleMilliseconds + 1;
    expect(presence.snapshot("change", "anna", "1").idle).toBe(true);
    expect(presence.snapshot("change", "ben", "2")).toEqual({
      idle: false,
      secondsSinceEdit: null,
      connected: false,
    });
    expect(new WriterActivity(() => now).snapshot("change", "ben", "2").idle).toBe(false);
    presence.clear("change");
    expect(presence.snapshot("change", "ben", "2").idle).toBe(false);
  });
});
