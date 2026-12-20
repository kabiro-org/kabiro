import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const files = readdirSync(resolve(root, "src"), { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && /\.[cm]?tsx?$/.test(e.name) && e.name !== "routeTree.gen.ts")
  .map((e) => join(e.parentPath, e.name));

const violations = files.flatMap((abs) => {
  const file = relative(root, abs).replaceAll("\\", "/");
  const src = readFileSync(abs, "utf8");
  const out: string[] = [];
  src.split("\n").forEach((l, i) => {
    if (/(?:\/\/|\/\*)\s*@ts-ignore\b/.test(l))
      out.push(`${file}:${i + 1}: @ts-ignore forbidden (use @ts-expect-error)`);
  });
  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? 4 : 3,
  );
  const walk = (n: ts.Node) => {
    if (
      ts.isCatchClause(n) &&
      !n.block.statements.length &&
      !/\/\/|\/\*/.test(src.slice(n.block.getStart(sf), n.block.getEnd()))
    )
      out.push(
        `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: empty catch {} needs rationale comment`,
      );
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
});

if (violations.length) {
  for (const v of violations) console.error(`hygiene: ${v}`);
  process.exit(1);
}
console.log(`hygiene: ${files.length} files checked, 0 violations`);
