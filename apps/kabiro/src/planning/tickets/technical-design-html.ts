import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { markdownHTML } from "../editor/client";

const PROTECTED_OR_FOOTNOTE =
  /(<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]+>)|\[\^(\d{1,2})\]/gi;

export function formatTechnicalDesignHTML(
  markdown: string,
  citations: readonly TechnicalDesignRevision["citations"][number][] = [],
): string {
  const references = citations.map((c, i) => ({
    reference: c.reference ?? i + 1,
    label:
      c.source === "code" && c.path
        ? `${c.path}${c.commitSha ? ` · ${c.commitSha.slice(0, 8)}` : ""}`
        : c.label,
  }));
  return markdownHTML(markdown, true, references).replace(
    PROTECTED_OR_FOOTNOTE,
    (match, protectedSegment: string | undefined, reference: string | undefined) =>
      protectedSegment || !reference
        ? match
        : `&#8288;<sup class="ticket-citation-ref" aria-label="Reference ${reference}">${reference}</sup>`,
  );
}
