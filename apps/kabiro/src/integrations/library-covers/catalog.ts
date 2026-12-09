import type { LibraryCoverKey } from "#domain/skills-and-mcp";

export const libraryCoverURL = (key: LibraryCoverKey, kind: "skill" | "mcp") =>
  `/art/library/${key}-${kind}.webp`;
