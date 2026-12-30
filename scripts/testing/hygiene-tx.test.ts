import { expect, test } from "bun:test";
import ts from "typescript";
import { checkTransactionIO } from "./hygiene-tx";

function scan(body: string, helper: string) {
  const root = "/tx-fixture";
  const files: Record<string, string> = {
    [`${root}/apps/kabiro/src/main.ts`]: `
      import { first } from "../../../packages/helpers";
      declare const database: { db: Pool };
      interface Pool { select(): void; transaction(cb: (tx: Tx) => unknown): unknown }
      interface Tx { select(): void; rollback(): never; transaction(cb: (tx: Tx) => unknown): unknown }
      ${body}
    `,
    [`${root}/packages/helpers.ts`]: helper,
    [`${root}/packages/forge/remote.ts`]: "export function remote() {}",
  };
  const options: ts.CompilerOptions = {
    noLib: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  host.fileExists = (file) => file in files;
  host.readFile = (file) => files[file];
  host.directoryExists = (directory) =>
    Object.keys(files).some((file) => file.startsWith(`${directory}/`));
  host.getSourceFile = (file, version) =>
    files[file] === undefined ? undefined : ts.createSourceFile(file, files[file], version, true);
  return checkTransactionIO(ts.createProgram(Object.keys(files), options, host), root);
}

test.each([
  [
    "forbidden module alias",
    "database.db.transaction(tx => first(tx));",
    "import {remote} from './forge/remote'; const send = remote; export const first = (tx: unknown) => send();",
    "external I/O module packages/forge/remote.ts",
  ],
  [
    "cast fetch alias",
    "const send = fetch as typeof fetch; database.db.transaction(tx => send('https://example.com'));",
    "export const first = () => {};",
    "external I/O send",
  ],
  [
    "serializable local alias",
    "function runSerializableTransaction(db: Pool, fn: (tx: Tx) => unknown) { return db.transaction(tx => fn(tx)); } const serial = runSerializableTransaction; serial(database.db, tx => fetch('https://example.com'));",
    "export const first = () => {};",
    "external I/O fetch",
  ],
  [
    "captured pool provenance",
    "database.db.transaction(tx => { first(tx); first(database.db); });",
    "export function first(db: any) { function inner() { db.select(); } inner(); }",
    "outer database pool call db.select",
  ],
  [
    "captured constant provenance",
    "database.db.transaction(tx => { first(false); first(true); });",
    "export function first(allowFetch: boolean) { function inner() { if (allowFetch) fetch('https://example.com'); } inner(); }",
    "external I/O fetch",
  ],
  [
    "reassigned outer pool",
    "database.db.transaction(tx => { let db: Pool | Tx = tx; db = database.db; db.select(); });",
    "export const first = () => {};",
    "outer database pool call db.select",
  ],
  [
    "spread outer pool",
    "database.db.transaction(tx => first({ ...{ pool: database.db } }));",
    "export const first = (ctx: any) => ctx.pool.select();",
    "outer database pool call ctx.pool.select",
  ],
  [
    "destructured outer pool",
    "const { db: pool } = database; database.db.transaction(tx => pool.select());",
    "export const first = () => {};",
    "outer database pool call pool.select",
  ],
  [
    "indexed outer pool",
    "database.db.transaction(tx => database['db']['select']());",
    "export const first = () => {};",
    "outer database pool call database['db']['select']",
  ],
  [
    "serializable wrapper callback",
    "function runSerializableTransaction(db: Pool, fn: (tx: Tx) => unknown) { return db.transaction(tx => fn(tx)); } runSerializableTransaction(database.db, tx => fetch('https://example.com'));",
    "export const first = () => {};",
    "external I/O fetch",
  ],
  [
    "cast outer pool",
    "database.db.transaction(tx => first(database.db as any));",
    "export const first = (db: any) => db.select();",
    "outer database pool call db.select",
  ],
  [
    "context outer pool",
    "database.db.transaction(tx => first({ pool: database.db }));",
    "export const first = (ctx: any) => ctx.pool.select();",
    "outer database pool call ctx.pool.select",
  ],
  [
    "forbidden imported module",
    "database.db.transaction(tx => first(tx));",
    `import { remote } from './forge/remote'; export const first = (tx: unknown) => second(tx); const second = (tx: unknown) => remote();`,
    "external I/O module packages/forge/remote.ts",
  ],
  [
    "mutated literal parameter",
    "database.db.transaction(tx => first(false));",
    `export function first(allowFetch: boolean) { allowFetch = true; if (allowFetch) fetch('https://example.com'); }`,
    "external I/O fetch",
  ],
  [
    "aliased fetch",
    "const send = fetch; database.db.transaction(tx => send('https://example.com'));",
    "export const first = () => {};",
    "external I/O send",
  ],
  [
    "Bun spawn",
    "database.db.transaction(tx => Bun.spawn(['true']));",
    "export const first = () => {};",
    "external I/O Bun.spawn",
  ],
  [
    "three-hop imported arrow/method fetch",
    "database.db.transaction(tx => first(tx));",
    `
    export const first = (tx: unknown) => second(tx);
    const second = (tx: unknown) => service.third(tx);
    const service = { third: (_tx: unknown) => fetch("https://example.com") };
  `,
    "external I/O fetch",
  ],
  [
    "three-hop outer pool",
    "database.db.transaction(tx => first(database.db));",
    `
    export const first = (db: any) => second(db);
    const second = (db: any) => third(db);
    const third = (db: any) => db.select();
  `,
    "outer database pool call db.select",
  ],
  [
    "nested outer transaction",
    "database.db.transaction(tx => database.db.transaction(other => other.select()));",
    "export const first = () => {};",
    "outer database pool call database.db.transaction",
  ],
  [
    "local alias of outer pool",
    "const pool = database.db; database.db.transaction(tx => pool.select());",
    "export const first = () => {};",
    "outer database pool call pool.select",
  ],
] as const)("TX guard catches %s", (_label, body, helper, expected) => {
  expect(scan(body, helper).some((violation) => violation.includes(expected))).toBe(true);
});

test.each([
  [
    "transaction executor across imports",
    "database.db.transaction(tx => first(tx));",
    `
    export const first = (tx: any) => second(tx);
    const second = (tx: any) => tx.select();
  `,
  ],
  [
    "cycle protection",
    "database.db.transaction(tx => first(tx));",
    `
    export const first = (tx: any): void => second(tx);
    const second = (tx: any): void => { tx.select(); first(tx); };
  `,
  ],
  [
    "cached-only branch",
    "database.db.transaction(tx => first(false));",
    `
    export const first = (allowFetch = true) => { if (allowFetch && Date.now() > 0) fetch("https://example.com"); };
  `,
  ],
  [
    "uninvoked local function",
    "database.db.transaction(tx => { const later = () => fetch('https://example.com'); tx.select(); });",
    "export const first = () => {};",
  ],
] as const)("TX guard permits %s", (_label, body, helper) => {
  expect(scan(body, helper)).toEqual([]);
});
