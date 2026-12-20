import type { z } from "zod";
import type { codeReadInput } from "./contracts";

// Whole blobs remain bounded in the repository adapter; model reads are still
// paginated to 16,000 characters, including large lockfiles and source modules.
export const maximumReadableCodeBytes = 16 * 1024 * 1024;

export function readCodePage(
  content: string,
  input: Pick<z.infer<typeof codeReadInput>, "startLine" | "lineCount"> & {
    maxChars?: number;
    numbered?: boolean;
  },
) {
  const limit = input.maxChars ?? 16000;
  const numbered = input.numbered ?? true;
  const lines = content.split("\n");
  const selected: string[] = [];
  let length = 0;
  for (
    let index = input.startLine - 1;
    index < Math.min(lines.length, input.startLine - 1 + input.lineCount);
    index++
  ) {
    if (limit <= 0) break;
    const raw = lines[index] ?? "";
    const line = numbered ? `${index + 1}: ${raw}` : raw;
    if (line.length > limit && selected.length === 0) {
      if (numbered) throw new Error(`Code line ${index + 1} exceeds the readable page size`);
      selected.push(line.slice(0, limit));
      break;
    }
    const size = line.length + (selected.length ? 1 : 0);
    if (length + size > limit) break;
    selected.push(line);
    length += size;
  }
  const next = input.startLine + selected.length;
  const nextStartLine = next <= lines.length ? next : null;
  return {
    body: selected.join("\n"),
    truncated: nextStartLine !== null,
    nextStartLine,
    totalLines: lines.length,
  };
}
export function readableCodePath(path: string) {
  return (
    !path.startsWith("/") &&
    !path.split("/").some(
      (part) =>
        ["..", "node_modules", ".git", "dist", "build", "vendor"].includes(part) ||
        // This source-controlled App declaration is not Kabiro runtime data.
        // Keep every other .kabiro path private, including nested lookalikes.
        (part === ".kabiro" && path !== ".kabiro/system.json"),
    ) &&
    !/(^|\/)(\.env($|\.)|.*(?:secret|credential|private[-_]?key).*|.*\.(?:pem|key|p12|pfx))$/i.test(
      path,
    ) &&
    (/\.(?:mdx?|tsx?|jsx?|mjs|cjs|jsonc?|ya?ml|toml|go|mod|py|rs|java|kt|cs|sh|bash|zsh|sql|html|css|scss|sass|less|pcss|astro|svelte|vue|rb|php|exs?|tf|hcl|tfvars|proto|graphql|gql|prisma|nix|dart|lua|zig|swift|scala|sbt|gradle|groovy|c|h|cc|cpp|hpp|ejs|hbs|pug|erb|jinja2?|njk|twig|templ|xml|ini|cfg|conf|properties|rst|adoc|txt)$/i.test(
      path,
    ) ||
      /(?:^|\/)(?:readme|Makefile|Justfile|Gemfile|Rakefile|Procfile|Caddyfile|Jenkinsfile|CMakeLists\.txt)$/i.test(
        path,
      ) ||
      /(?:^|\/)(?:Dockerfile|Containerfile)(?:\.[^/]+)?$/i.test(path))
  );
}

export function findReadableCodePaths(
  files: readonly { path: string; size: number }[],
  query: string,
) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  // Agents often name several files in one lookup. Requiring every term in
  // the same path made present sources look unavailable. Rank relevant paths,
  // retaining the inventory order for ties and for the empty first page.
  const matches: Array<{ path: string; index: number; score: number }> = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    if (!file || file.size > maximumReadableCodeBytes || !readableCodePath(file.path)) continue;
    let score = 0;
    if (terms.length > 0) {
      const lower = file.path.toLowerCase();
      for (const term of terms) if (lower.includes(term)) score++;
      if (score === 0) continue;
    }
    matches.push({ path: file.path, index, score });
  }
  matches.sort((a, b) => b.score - a.score || a.index - b.index);
  return {
    paths: matches.slice(0, 40).map((file) => file.path),
    truncated: matches.length > 40,
  };
}
