import { expect, test } from "bun:test";
import { checkFileAst } from "./hygiene-ast";

const solid =
  'import { createMemo as memo, createSignal as signal, createStore as store } from "solid-js";';
const rpc = 'import { rpc as api } from "../../platform/rpc/client";';
test.each([
  ['db.transaction(async tx => { await fetch("https://remote"); });', true],
  ['db.transaction(tx => Bun.spawn(["git"]));', true],
  ['db.transaction(tx => Bun.spawnSync(["git"]));', true],
  ['const save = async tx => fetch("https://remote"); db.transaction(save);', true],
  [
    'db.transaction(async tx => { await tx.insert(table).values({}); }); fetch("https://remote");',
    false,
  ],
] as const)("transaction I/O hygiene: %s", (source, forbidden) => {
  const violations: string[] = [];
  checkFileAst("apps/kabiro/src/planning/attachments/store.ts", source, false, violations);
  expect(violations.some((v) => v.startsWith("direct network/process I/O"))).toBe(forbidden);
});
const check = (source: string, extension = "ts") => {
  const violations: string[] = [];
  checkFileAst(`apps/kabiro/src/app/ui/example.${extension}`, source, true, violations);
  return violations;
};

test.each([
  [
    "aliased memo setter",
    `${solid} function View() { const [count, update] = signal(0); memo(() => { update(1); return count(); }); }`,
    "state mutation inside createMemo",
  ],
  [
    "namespace memo setter",
    'import * as S from "solid-js"; function View() { const [count, update] = S.createSignal(0); S.createMemo(() => { update(1); return count(); }); }',
    "state mutation inside createMemo",
  ],
  [
    "store setter",
    `${solid} function View() { const [value, update] = store({ count: 0 }); memo(() => { update("count", 1); return value.count; }); }`,
    "state mutation inside createMemo",
  ],
  [
    "store assignment",
    `${solid} function View() { const [value] = store({ count: 0 }); memo(() => value.count = 1); }`,
    "state mutation inside createMemo",
  ],
  [
    "store increment",
    `${solid} function View() { const [value] = store({ count: 0 }); memo(() => value.count++); }`,
    "state mutation inside createMemo",
  ],
  [
    "aliased RPC while",
    `${rpc} async function poll() { while (true) { await api.getTickets({}); } }`,
    "client while-loop polling via rpc.getTickets",
  ],
  [
    "aliased RPC for",
    `${rpc} async function poll() { for (;;) { await api.getTickets({}); } }`,
    "client while-loop polling via rpc.getTickets",
  ],
  [
    "aliased RPC interval",
    `${rpc} setInterval(async () => { await api.getTickets({}); }, 1000);`,
    "client timer polling via rpc.getTickets",
  ],
  [
    "recursive timeout",
    `${rpc} async function poll() { await api.getTickets({}); setTimeout(poll, 1000); } setTimeout(poll, 1000);`,
    "client timer polling via rpc.getTickets",
  ],
  [
    "recursive arrow timeout",
    `${rpc} const poll = async () => { await api.getTickets({}); setTimeout(poll, 1000); }; setTimeout(poll, 1000);`,
    "client timer polling via rpc.getTickets",
  ],
  [
    "namespace signal",
    'import * as S from "solid-js"; const [value] = S.createSignal(0);',
    "unowned module-level createSignal",
  ],
  ["aliased signal", `${solid} const [value] = signal(0);`, "unowned module-level createSignal"],
  [
    "namespace store",
    'import * as S from "solid-js"; const [value] = S.createStore({});',
    "unowned module-level createStore",
  ],
  ["aliased store", `${solid} const [value] = store({});`, "unowned module-level createStore"],
] as const)("hygiene detects %s", (_name, source, message) => {
  const violations = check(source);
  expect(violations.length).toBeGreaterThan(0);
  expect(violations.every((violation) => violation.startsWith(message))).toBe(true);
});

test.each([
  [
    "pure memo",
    `${solid} function View() { const [count, update] = signal(0); memo(() => count() + 1); update(1); }`,
  ],
  [
    "returned event handler",
    `${solid} function View() { const [count, update] = signal(0); memo(() => () => update(count() + 1)); }`,
  ],
  [
    "setter name shadowed",
    `${solid} function View() { const [count, update] = signal(0); memo(() => { const update = (x: number) => x; return update(count()); }); }`,
  ],
  [
    "setter parameter shadowed",
    `${solid} function View() { const [count, update] = signal(0); memo((update: (n: number) => number) => update(count())); }`,
  ],
  [
    "memo name shadowed",
    `${solid} function View(memo: Function) { const [count, update] = signal(0); memo(() => update(1)); }`,
  ],
  [
    "owned namespace state",
    'import * as S from "solid-js"; const state = S.createRoot(() => S.createSignal(0));',
  ],
  ["owned aliased state", `${solid} function View() { return signal(0); }`],
  [
    "unrelated imported factory",
    'import { createSignal as signal } from "other-library"; const state = signal(0);',
  ],
  ["unrelated namespace", 'import * as S from "other-library"; const state = S.createSignal(0);'],
  [
    "namespace shadowed",
    'import * as S from "solid-js"; function View(S: { createMemo: Function }) { S.createMemo(() => console.log("not a memo")); }',
  ],
  ["single RPC read", `${rpc} async function read() { return await api.getTickets({}); }`],
  ["one-shot timeout", `${rpc} setTimeout(async () => { await api.getTickets({}); }, 1000);`],
  [
    "timeout schedules different callback",
    `${rpc} setTimeout(async () => { await api.getTickets({}); setTimeout(() => console.log("done"), 1000); }, 1000);`,
  ],
  [
    "unrelated aliased RPC",
    'import { rpc as api } from "other-library"; async function run() { while (true) { await api.getTickets({}); } }',
  ],
  [
    "RPC alias shadowed",
    `${rpc} async function run(api: { getTickets: Function }) { while (true) { await api.getTickets({}); } }`,
  ],
  [
    "bounded for",
    `${rpc} async function batch() { for (let i = 0; i < 2; i++) { await api.getTickets({}); } }`,
  ],
] as const)("hygiene allows %s", (_name, source) => {
  expect(check(source)).toEqual([]);
  expect(check(source, "tsx")).toEqual([]);
});
