import type { LibraryCoverKey } from "#domain/conversation/library-covers";

export const libraryCoverURL = (key: LibraryCoverKey, kind: "skill" | "mcp") =>
  `/art/library/${key}-${kind}.webp`;
