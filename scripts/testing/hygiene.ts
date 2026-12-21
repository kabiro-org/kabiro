import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkFileAst } from "./hygiene-ast";
import { heavyUnitFiles, laneExceptionSets } from "./lanes";

const root = resolve(import.meta.dir, "../..");
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
const isTestOrGen = (f: string) =>
  /\.(?:test|spec)\.[cm]?tsx?$|(?:\.generated|routeTree\.gen)\.ts$/.test(f);
const isBrowserApp = (f: string) =>
  !f.endsWith("/worker-state.ts") &&
  /\.tsx$|^apps\/kabiro\/src\/(?:app\/(?:ui|desktop|navigation|realtime)|shared)\/|(?:-state|-client|\/client|\/voice-recorder)\.ts$/.test(
    f,
  );

const allowedPlaywright = new Set(["test/integration/starter-preview-auth.test.ts"]);
const allowedIntervals = new Set([
  "apps/kabiro/src/app/ui/wait-elapsed.ts",
  "apps/kabiro/src/coding/runtime/hub-frames.ts",
  "apps/kabiro/src/platform/server/invalidation-hub.ts",
]);

const MAX_TS_FILE_LINES = 900;
const MAX_GO_FILE_LINES = 600;
const MAX_BROWSER_SPEC_LINES = 450;
const MAX_NATIVE_SQL_LINES = 6;
const BROWSER_JOURNEY_RE = /^test\/browser\/\d{2}[a-z]?-[a-z0-9-]+\.spec\.ts$/;
const SKIPPED_OR_FOCUSED_TEST_RE =
  /\b(?:(?:test|describe|it)\.(?:skip|fixme|only)|(?:xit|xtest|xdescribe|fit|ftest)\s*\()/;

type Entry = { file: string; source: string; clean: string };
type Rule = readonly [RegExp, string, ((f: string) => boolean)?];

const glob = async (p: string) => {
  const out: string[] = [];
  for await (const f of new Bun.Glob(p).scan({ cwd: root })) out.push(f);
  return out;
};
const load = (files: readonly string[]) =>
  Promise.all(
    files.map(async (file): Promise<Entry> => {
      const source = await readFile(resolve(root, file), "utf8");
      return { file, source, clean: strip(source) };
    }),
  );
const apply = (f: string, c: string, rules: readonly Rule[], v: string[]) => {
  for (const [re, msg, pred] of rules) if ((!pred || pred(f)) && re.test(c)) v.push(`${msg}: ${f}`);
};
const isAppCtrl = (f: string) => /^apps\/kabiro\/src\/[^/]+\/[^/]+\/controller[^/]*\.ts$/.test(f);
const isMtls = (f: string) =>
  f.startsWith("packages/forge/src/") || f === "apps/kabiro/src/platform/secrets/openbao.ts";

const PROD_RULES: readonly Rule[] = [
  [/\bsql\.unsafe\s*\(/, "sql.unsafe() forbidden"],
  [/\.select(?:Distinct)?\s*\(\s*\)\s*\.from\s*\(/, "unprojected .select().from() forbidden"],
  [/\bSELECT\s+\*\s+FROM\b/i, "raw SELECT * FROM forbidden"],
  [/\b(?:ownerToken|ownerExpiresAt|owner_token|owner_expires_at)\b/, "ownerToken lease forbidden"],
  [
    /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared)?\s*\(\s*hashtext\s*\(/,
    "32-bit hashtext() advisory lock forbidden",
  ],
  [/from\s+["']@ai-sdk\/|import\s*\(\s*["']@ai-sdk\//, "@ai-sdk/* forbidden"],
  [/\bdrizzleTransaction\b|\bDatabaseTransaction\b/, "use db.transaction + DbExecutor"],
  [/import\s*\{[^}]*\bflush\b[^}]*\}\s*from\s*["']solid-js["']/, "Solid flush() forbidden"],
  [
    /import\s*\{[^}]*\bcreateReaction\b[^}]*\}\s*from\s*["']solid-js["']/,
    "use createChangeEffect instead of createReaction",
  ],
  [/from\s+["']zod["']/, "Zod forbidden over internal mTLS", isMtls],
  [
    /\bconst\s+native(?:Actor|Snapshot|Tag)\s*=\s*z\./,
    "Zod forbidden over internal mTLS",
    (f) => f === "apps/kabiro/src/coding/runtime/substrate-control.ts",
  ],
  [
    /\b(?:conversation_context|browser_session|review_feedback_message|candidate_review)\b/,
    "dropped legacy table reference forbidden",
  ],
  [
    /\b(?:pull_request_state|merge_approval_id|merge_pull_request_number|merge_base_sha|merge_commit_sha|submission_workspace_id|submission_attempt_id|submission_state|submission_commit_sha|submission_created_at|session_runtime_attempt_id|previous_revision_id|confirmation_command_id|setup_readiness|setup_state|knowledge_state)\b/,
    "dropped scar column forbidden",
  ],
  [/\b(?:resolvedCache|secretCache|secretCacheEpoch)\b/, "OpenBao secret TTL cache forbidden"],
];

const APP_RULES: readonly Rule[] = [
  [/\brequest\.formData\s*\(/, "unbounded request.formData() forbidden"],
  [/\brequest\.json\s*\(/, "unbounded request.json() forbidden"],
  [
    /\bfunction\s+createReadChannel\s*\(/,
    "duplicate createReadChannel forbidden",
    (f) => !f.startsWith("apps/kabiro/src/app/realtime/"),
  ],
  [/\bcreateForgejoClient\s*\(/, "controller must receive Forgejo client from wiring", isAppCtrl],
  [
    /\bcreateEffect\s*\(/,
    "raw createEffect() forbidden (use onSettled or createChangeEffect)",
    (f) => f !== "apps/kabiro/src/shared/change-effect.ts",
  ],
];

const UNIT_RULES: readonly Rule[] = [
  [
    /\b\w+\.(?:startsWith|includes)\(\s*["'`][^"'`]*(?:"(?:kabiro|auth)"\."|(?:FROM|UPDATE|INSERT INTO|DELETE FROM)\s+"?kabiro"?\.)/i,
    "raw-SQL-string mock DB forbidden",
  ],
  [/(?:prompt|messages|instructions)\s*\.\s*(?:includes|match|startsWith)\s*\(/, "prompt mock LLM"],
  [/readFile(?:Sync)?\([^)]*\.(?:css|tsx)["'`]/, "static CSS/TSX grep forbidden"],
];

const INT_RULES: readonly Rule[] = [
  [/\.setContent\s*\(|data:text\/html/, "synthetic HTML harness forbidden"],
  [/\bsession_replication_role\b/, "session_replication_role hack forbidden"],
  [SKIPPED_OR_FOCUSED_TEST_RE, "skipped or focused test forbidden"],
];

function checkProductTS(prod: readonly Entry[], v: string[]) {
  const intervals = new Set<string>();
  const transitions: Array<{ file: string; name: string }> = [];

  for (const { file, source, clean } of prod) {
    for (const m of clean.matchAll(/\b(?:export\s+)?const\s+([A-Z0-9_]+_TRANSITIONS)\b/g))
      if (m[1]) transitions.push({ file, name: m[1] });
    source.split("\n").forEach((line, i) => {
      if (/(?:\/\/|\/\*)\s*@ts-ignore\b/.test(line)) v.push(`@ts-ignore: ${file}:${i + 1}`);
      const bm = /biome-ignore\s+([^*\n]+)/.exec(line);
      if (!bm) return;
      const body = (bm[1] ?? "").replace(/\*\/.*$/, "").trim();
      const ci = body.indexOf(":");
      if ((ci >= 0 ? body.slice(ci + 1).trim() : "").length < 3)
        v.push(`biome-ignore needs reason: ${file}:${i + 1}`);
    });
    apply(file, clean, PROD_RULES, v);
    if (/\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b|\.for\([^)]*update/.test(clean))
      v.push(`FOR UPDATE lock forbidden: ${file}`);
    if (/FOR\s+(?:KEY\s+)?SHARE|\.for\(\s*"(?:key )?share"/.test(clean))
      v.push(`FOR SHARE lock forbidden: ${file}`);
    if (/\bpg_advisory_(?:xact_)?lock\b/.test(clean))
      v.push(`pg_advisory_*lock forbidden: ${file}`);
    const lines = source.split("\n").length;
    if (!file.includes("i18n/locales/") && lines > MAX_TS_FILE_LINES)
      v.push(`TS/TSX LOC > ${MAX_TS_FILE_LINES} (${lines}): ${file}`);
    if (/\bsetInterval\s*\(/.test(clean)) intervals.add(file);
    if (!file.startsWith("apps/kabiro/src/")) continue;

    const browser = isBrowserApp(file);
    checkFileAst(file, source, browser, v);
    apply(file, clean, APP_RULES, v);
    if (/-api\.ts$/.test(file)) v.push(`*-api.ts sub-barrel forbidden: ${file}`);
    if (
      /\bruntimeModelToken\s*\(/.test(clean) &&
      /(?:authorization|x-api-key)[^;\n]*(?:===|!==)/.test(clean)
    )
      v.push(`non-constant-time token compare: ${file}`);
    if (file.endsWith(".tsx") && !file.startsWith("apps/kabiro/src/app/ui/")) {
      const rawIn = [...clean.matchAll(/<input\b[^>]*>/gs)].some(
        (m) => !/type\s*=\s*["'](?:file|checkbox|radio|range|hidden|color)["']/.test(m[0] ?? ""),
      );
      const badOnIn = [...clean.matchAll(/<(?:Input|Textarea)\b[\s\S]*?\/>/g)].some(
        ([t = ""]) => /\bonInput\s*=/.test(t) && !/\bonValueChange\s*=/.test(t),
      );
      if (rawIn) v.push(`raw <input> forbidden: ${file}`);
      if (/<select\b/.test(clean)) v.push(`raw <select> forbidden: ${file}`);
      if (/<textarea\b/.test(clean)) v.push(`raw <textarea> forbidden: ${file}`);
      if (badOnIn) v.push(`<Input>/<Textarea> must use onValueChange: ${file}`);
    }
  }

  for (const { file, name } of transitions)
    if (
      prod.reduce(
        (n, f) => n + (f.clean.match(new RegExp(`\\b${name}\\b`, "g"))?.length ?? 0),
        0,
      ) <= 1
    )
      v.push(`write-only transitions in ${file}: ${name}`);
  for (const f of intervals) if (!allowedIntervals.has(f)) v.push(`unapproved setInterval: ${f}`);
  for (const f of allowedIntervals)
    if (!existsSync(resolve(root, f)) || !intervals.has(f)) v.push(`stale allowedIntervals: ${f}`);
}

async function checkI18nAndCSS(app: readonly Entry[], v: string[]) {
  const dir = resolve(root, "apps/kabiro/src/app/i18n/locales");
  const [enP, deP] = [resolve(dir, "en.json"), resolve(dir, "de.json")];
  if (!existsSync(enP) || !existsSync(deP)) {
    v.push(`i18n missing ${!existsSync(enP) ? "en.json" : "de.json"}`);
  } else {
    const readK = async (p: string) => new Set(Object.keys(JSON.parse(await readFile(p, "utf8"))));
    const [enK, deK] = await Promise.all([readK(enP), readK(deP)]);
    const corpus = app
      .filter((e) => !e.file.includes("i18n/locales/"))
      .map((e) => e.clean)
      .join("\n");
    for (const k of enK) {
      if (!deK.has(k)) v.push(`i18n missing in de.json: ${k}`);
      if (k && !['"', "'", "`"].some((q) => corpus.includes(`${q}${k}${q}`)))
        v.push(`unused i18n key: ${k}`);
    }
    for (const k of deK) if (!enK.has(k)) v.push(`extra i18n key in de.json: ${k}`);
  }

  const css = await load(await glob("apps/kabiro/src/**/*.css"));
  const all = [...app, ...css];
  const tokFile = "apps/kabiro/src/app/styles/tokens.css";
  const styleFile = "apps/kabiro/src/app/styles/style.css";
  const declared = new Set<string>();
  const deps = new Map<string, Set<string>>();
  for (const m of (css.find((e) => e.file === tokFile)?.clean ?? "").matchAll(
    /(--[a-z0-9-]+)\s*:\s*([^;]+);/g,
  )) {
    if (!m[1]) continue;
    declared.add(m[1]);
    const set = deps.get(m[1]) ?? new Set<string>();
    deps.set(m[1], set);
    for (const r of (m[2] ?? "").matchAll(/var\(\s*(--[a-z0-9-]+)/g)) if (r[1]) set.add(r[1]);
  }
  const seen = new Set<string>();
  for (const e of all)
    if (e.file !== tokFile)
      for (const m of e.clean.matchAll(/--[a-z0-9-]+/g)) if (m[0]) seen.add(m[0]);
  const q = [...seen];
  for (let i = 0; i < q.length; i++)
    for (const d of deps.get(q[i] ?? "") ?? [])
      if (!seen.has(d)) {
        seen.add(d);
        q.push(d);
      }
  for (const t of declared) if (!seen.has(t)) v.push(`unused CSS token: ${t}`);
  const styleClean = css.find((e) => e.file === styleFile)?.clean ?? "";
  if (!/@import\s+["']\.\.\/ui\/controls\.css["']/.test(styleClean))
    v.push("style.css must import ../ui/controls.css");
  for (const e of all)
    if (
      e.file !== styleFile &&
      /(?:@import|from|import)\s+["'][^"']*ui\/controls\.css["']/.test(e.clean)
    )
      v.push(`ui/controls.css imported outside style.css: ${e.file}`);
}

async function checkBoundaries(v: string[]) {
  for (const { name, suffix, entries } of laneExceptionSets)
    for (const item of entries)
      if (!existsSync(resolve(root, "test/integration", `${item}${suffix}`)))
        v.push(`stale lanes.ts ${name}: ${item}`);
  for (const f of heavyUnitFiles)
    if (!existsSync(resolve(root, f))) v.push(`stale heavyUnitFiles: ${f}`);

  const unitGlobs = "{apps,packages}/**/*.test.{ts,tsx}";
  const [units, fixtures, starter, goFiles, dockers, ints, specs, browserSupport, sql] =
    await Promise.all([
      Promise.all(
        [unitGlobs, "scripts/**/*.test.ts", "deploy/theia-ide/test/**/*.test.ts"].map(glob),
      ).then((a) => a.flat()),
      glob("test/fixtures/**/*.ts"),
      glob("templates/starter-app/src/**/*.{ts,tsx}").then((a) => a.filter((f) => !isTestOrGen(f))),
      glob("services/**/*.go").then((a) => a.filter((f) => !f.endsWith("_test.go"))),
      glob("deploy/**/Dockerfile"),
      glob("test/integration/**/*.test.ts"),
      glob("test/browser/**/*.spec.ts"),
      glob("test/browser/support/**/*.ts"),
      glob("packages/db/native/*.sql"),
    ]);
  for (const [list, label] of [
    [units, "unit test"],
    [fixtures, "fixture"],
    [starter, "starter"],
    [dockers, "Dockerfile"],
  ] as const)
    if (!list.length) v.push(`${label} check scanned 0 files`);

  for (const e of await load(units)) apply(e.file, e.clean, UNIT_RULES, v);
  for (const { file, source, clean } of await load(fixtures)) {
    apply(file, clean, UNIT_RULES, v);
    const lines = source.split("\n").length;
    if (lines > MAX_TS_FILE_LINES) v.push(`fixture LOC > ${MAX_TS_FILE_LINES} (${lines}): ${file}`);
  }
  for (const { file, source } of await load(starter)) checkFileAst(file, source, false, v);
  for (const { file, source, clean } of await load(goFiles)) {
    const lines = source.split("\n").length;
    if (lines > MAX_GO_FILE_LINES) v.push(`Go LOC > ${MAX_GO_FILE_LINES} (${lines}): ${file}`);
    const hasPrctl = /\bunix\.Prctl\s*\(\s*unix\.PR_SET_NO_NEW_PRIVS\b/.test(clean);
    const hasAll =
      /\bsyscall\.AllThreadsSyscall6\s*\(\s*unix\.SYS_PRCTL\s*,\s*unix\.PR_SET_NO_NEW_PRIVS\b/.test(
        clean,
      );
    if (hasPrctl && !hasAll)
      v.push(`unix.Prctl(PR_SET_NO_NEW_PRIVS) needs AllThreadsSyscall6: ${file}`);
    for (const m of clean.matchAll(/&syscall\.Credential\s*\{([^}]*)\}/g))
      if (!/\bGroups\s*:/.test(m[1] ?? "")) v.push(`syscall.Credential must set Groups: ${file}`);
    if (file.startsWith("services/runtime-connector/") && /\bruntime\.NumCPU\s*\(/.test(clean))
      v.push(`runtime.NumCPU() forbidden: ${file}`);
  }
  for (const { file, source } of await load(dockers)) {
    const stages = new Set(["scratch"]);
    source.split(/\r?\n/).forEach((line, i) => {
      const m = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(
        line.replace(/#.*$/, "").trim(),
      );
      if (!m?.[1]) return;
      const img = m[1];
      if (
        !stages.has(img.toLowerCase()) &&
        !img.includes("$") &&
        !/@sha256:[a-f0-9]{64}$/.test(img)
      )
        v.push(`unpinned Dockerfile FROM (${img}): ${file}:${i + 1}`);
      if (m[2]) stages.add(m[2].toLowerCase());
    });
  }

  const pw = new Set<string>();
  for (const { file, clean } of await load(ints)) {
    if (/from\s+["'](?:@playwright\/test|playwright)["']/.test(clean)) {
      pw.add(file);
      if (!allowedPlaywright.has(file)) v.push(`browser test belongs in test/browser/: ${file}`);
    }
    apply(file, clean, INT_RULES, v);
  }
  for (const f of allowedPlaywright) if (!pw.has(f)) v.push(`stale allowedPlaywright: ${f}`);
  for (const { file, source, clean } of await load(specs)) {
    const lines = source.split("\n").length;
    if (lines > MAX_BROWSER_SPEC_LINES)
      v.push(`spec LOC > ${MAX_BROWSER_SPEC_LINES} (${lines}): ${file}`);
    if (!BROWSER_JOURNEY_RE.test(file))
      v.push(`browser spec must follow numbered journey naming (01..07-*.spec.ts): ${file}`);
    if (!/from\s+["']\.\.\/fixtures\/browser-test["']/.test(clean))
      v.push(`browser spec must import test from ../fixtures/browser-test: ${file}`);
    if (/import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*["']@playwright\/test["']/.test(clean))
      v.push(`import test from ../fixtures/browser-test instead of @playwright/test: ${file}`);
    if (SKIPPED_OR_FOCUSED_TEST_RE.test(clean))
      v.push(`skipped or focused test forbidden: ${file}`);
    if (/\bwaitForTimeout\s*\(/.test(clean)) v.push(`page.waitForTimeout forbidden: ${file}`);
    if (/\.screenshot\s*\(/.test(clean))
      v.push(`unasserted screenshot forbidden in CI spec: ${file}`);
  }
  for (const { file, clean } of await load(browserSupport)) {
    if (/\bwaitForTimeout\s*\(/.test(clean)) v.push(`page.waitForTimeout forbidden: ${file}`);
    if (/\.screenshot\s*\(/.test(clean)) v.push(`unasserted screenshot forbidden: ${file}`);
  }

  const biome = JSON.parse(await readFile(resolve(root, "biome.json"), "utf8")) as {
    overrides?: Array<{
      includes?: string[];
      linter?: { rules?: { complexity?: { noExcessiveCognitiveComplexity?: unknown } } };
    }>;
  };
  for (const o of biome.overrides ?? [])
    if (o.linter?.rules?.complexity?.noExcessiveCognitiveComplexity === "off")
      v.push(`Biome cognitive-complexity exemption forbidden (${(o.includes ?? []).length})`);

  let [nativeLines, triggers] = [0, 0];
  for (const { source } of await load(sql)) {
    nativeLines += source.trimEnd().split("\n").length;
    const cleanSql = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    triggers += cleanSql.match(/\bCREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\b/gi)?.length ?? 0;
  }
  if (nativeLines > MAX_NATIVE_SQL_LINES)
    v.push(`native SQL LOC > ${MAX_NATIVE_SQL_LINES} (${nativeLines})`);
  if (triggers > 0) v.push(`PG triggers forbidden (${triggers})`);
}

if (import.meta.main) {
  const v: string[] = [];
  const globs = [glob("apps/kabiro/src/**/*.{ts,tsx}"), glob("packages/*/src/**/*.{ts,tsx}")];
  const prod = await load((await Promise.all(globs)).flat().filter((f) => !isTestOrGen(f)));
  checkProductTS(prod, v);
  const app = prod.filter((e) => e.file.startsWith("apps/kabiro/src/"));
  await Promise.all([checkI18nAndCSS(app, v), checkBoundaries(v)]);
  if (v.length) {
    for (const m of v) console.error(`hygiene: ${m}`);
    console.error(`Kabiro hygiene: ${v.length} violation(s)`);
    process.exit(1);
  }
  console.log("Kabiro hygiene: 0 violations");
}
