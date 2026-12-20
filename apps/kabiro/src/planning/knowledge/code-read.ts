import type { z } from "zod";
import type { codeReadInput } from "./contracts";

export const maximumReadableCodeBytes = 16 * 1024 * 1024;

export function readCodePage(
  content: string,
  input: Pick<z.infer<typeof codeReadInput>, "startLine" | "lineCount"> & {
    maxChars?: number;
    numbered?: boolean;
  },
) {
  const [limit, numbered, lines, selected] = [
    input.maxChars ?? 16000,
    input.numbered ?? true,
    content.split("\n"),
    [] as string[],
  ];
  let length = 0;
  for (
    let i = input.startLine - 1;
    i < Math.min(lines.length, input.startLine - 1 + input.lineCount);
    i++
  ) {
    if (limit <= 0) break;
    const raw = lines[i] ?? "";
    const line = numbered ? `${i + 1}: ${raw}` : raw;
    if (line.length > limit && !selected.length) {
      if (numbered) throw new Error(`Code line ${i + 1} exceeds the readable page size`);
      selected.push(line.slice(0, limit));
      break;
    }
    const size = line.length + (selected.length ? 1 : 0);
    if (length + size > limit) break;
    selected.push(line);
    length += size;
  }
  const next = input.startLine + selected.length;
  return {
    body: selected.join("\n"),
    truncated: next <= lines.length,
    nextStartLine: next <= lines.length ? next : null,
    totalLines: lines.length,
  };
}

export const readableCodePath = (path: string) =>
  !path.startsWith("/") &&
  !path
    .split("/")
    .some(
      (part) =>
        ["..", "node_modules", ".git", "dist", "build", "vendor"].includes(part) ||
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
    /(?:^|\/)(?:Dockerfile|Containerfile)(?:\.[^/]+)?$/i.test(path));

export function findReadableCodePaths(
  files: readonly { path: string; size: number }[],
  query: string,
) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  const matches: Array<{ path: string; index: number; score: number }> = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    if (!file || file.size > maximumReadableCodeBytes || !readableCodePath(file.path)) continue;
    const lower = file.path.toLowerCase();
    const score = terms.reduce((s, term) => s + (lower.includes(term) ? 1 : 0), 0);
    if (terms.length > 0 && score === 0) continue;
    matches.push({ path: file.path, index, score });
  }
  matches.sort((a, b) => b.score - a.score || a.index - b.index);
  return { paths: matches.slice(0, 40).map((f) => f.path), truncated: matches.length > 40 };
}
