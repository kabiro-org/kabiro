import { z } from "zod";
import { fnv1a32, posInt, safeNonNegInt } from "../schema-primitives";

const COVER_KEYS = [
  "folded-planes",
  "woven-ribbons",
  "nested-arches",
  "branching-paths",
  "offset-windows",
  "interlocking-loops",
  "stacked-horizons",
  "river-confluence",
  "dovetail-joint",
  "open-folio",
  "balanced-blocks",
  "spiral-cut",
  "paired-conduits",
  "terraced-steps",
  "woven-lattice",
  "split-prism",
  "wave-rhythm",
  "joined-ends",
  "spanning-bridge",
  "root-system",
  "turning-planes",
  "orbital-bands",
  "braided-loop",
  "open-passage",
  "ascending-forms",
  "carved-aperture",
  "patchwork-fields",
  "converging-lines",
  "folded-triangles",
  "offset-discs",
] as const;

const libraryCoverKey = z.enum(COVER_KEYS);
export type LibraryCoverKey = z.infer<typeof libraryCoverKey>;

export const libraryCoverCatalog: readonly {
  readonly key: LibraryCoverKey;
  readonly name: string;
}[] = COVER_KEYS.map((key) => ({
  key,
  name: `${key.charAt(0).toUpperCase()}${key.slice(1).replaceAll("-", " ")}`,
}));

export const libraryCoverState = z.object({ key: libraryCoverKey, version: posInt });
export type LibraryCover = z.infer<typeof libraryCoverState>;
export const libraryCoverInput = z.strictObject({
  libraryId: z.uuid(),
  key: libraryCoverKey,
  expectedVersion: safeNonNegInt,
});

export const defaultLibraryCover = (libraryId: string): LibraryCoverKey =>
  COVER_KEYS[fnv1a32(libraryId) % COVER_KEYS.length] ?? COVER_KEYS[0];
