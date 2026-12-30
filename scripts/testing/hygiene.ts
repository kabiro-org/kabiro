import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkFileAst } from "./hygiene-ast";
import { checkTransactionIO, transactionProgram } from "./hygiene-tx";
import { heavyUnitFiles, laneExceptionSets } from "./lanes";

const root = resolve(import.meta.dir, "../..");
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
const isTestOrGen = (f: string) =>
  /\.(?:test|spec)\.[cm]?tsx?$|(?:\.generated|routeTree\.gen)\.ts$/.test(f);
const isBrowserApp = (f: string) =>
  f !== "apps/kabiro/src/shared/singleflight.ts" &&
  /\.tsx$|^apps\/kabiro\/src\/(?:app\/(?:ui|desktop|navigation|realtime)|coding\/ide|planning\/editor|shared)\/|(?:-state|-client|\/client|\/voice-recorder|\/mention-text|\/knowledge\/(?:state|draft)|\/attachments\/composer)\.ts$/.test(
    f,
  );
const allowedPlaywright = new Set(["test/integration/starter-preview-auth.test.ts"]);
const allowedIntervals = new Set([
  "apps/kabiro/src/app/ui/wait-elapsed.ts",
  "apps/kabiro/src/platform/server/invalidation-hub.ts",
]);
const allowedProcessRegistries = new Set([
  "apps/kabiro/src/agents/active-runs.ts",
  "apps/kabiro/src/coding/runtime/app-headers.ts",
  "apps/kabiro/src/coding/runtime/git-http.ts",
  "apps/kabiro/src/coding/runtime/substrate-config.ts",
  "apps/kabiro/src/coding/runtime/substrate-control.ts",
  "apps/kabiro/src/coding/runtime/substrate-template.ts",
  "apps/kabiro/src/platform/secrets/openbao.ts",
]);
const SKIP_OR_ONLY =
  /\b(?:(?:test|describe|it)\.(?:skip|fixme|only)|(?:xit|xtest|xdescribe|fit|ftest)\s*\()/;
const isAppCtrl = (f: string) => /^apps\/kabiro\/src\/[^/]+\/[^/]+\/controller[^/]*\.ts$/.test(f);
const isUiTsx = (f: string) => f.endsWith(".tsx") && !f.startsWith("apps/kabiro/src/app/ui/");
const MTLS_FILES = [
  "apps/kabiro/src/platform/secrets/openbao.ts",
  "apps/kabiro/src/coding/runtime/git-http.ts",
  "apps/kabiro/src/coding/runtime/hub.ts",
  "apps/kabiro/src/coding/runtime/substrate-browser.ts",
  "apps/kabiro/src/coding/runtime/substrate-control.ts",
];
const isMtls = (f: string) => f.startsWith("packages/forge/src/") || MTLS_FILES.includes(f);

type Entry = { file: string; source: string; clean: string };
type Rule = readonly [RegExp, string, ((f: string) => boolean)?];

const glob = async (p: string) => Array.fromAsync(new Bun.Glob(p).scan({ cwd: root }));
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

const PROD_RULES: readonly Rule[] = [
  [/\.unsafe\s*\(/, "raw SQL .unsafe() forbidden", (f) => f !== "packages/db/src/migrate.ts"],
  [/\.raw\s*\(/, "raw SQL string interpolation (.raw()) forbidden"],
  [/\bffmpeg\b|video\/webm/i, "retired video/ffmpeg reference forbidden (ADR-0002)"],
  [/\.select(?:Distinct)?\s*\(\s*\)\s*\.from\s*\(/, "unprojected .select().from() forbidden"],
  [/\bSELECT\s+\*\s+FROM\b/i, "raw SELECT * FROM forbidden"],
  [/\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b|\.for\([^)]*update/, "FOR UPDATE lock forbidden"],
  [/FOR\s+(?:KEY\s+)?SHARE|\.for\(\s*"(?:key )?share"/, "FOR SHARE lock forbidden"],
  [/\bpg_advisory_(?:xact_)?lock\b/, "pg_advisory_*lock forbidden"],
  [
    /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared)?\s*\(\s*hashtext\s*\(/,
    "32-bit hashtext() advisory lock forbidden",
  ],
  [/import\s*\{[^}]*\bflush\b[^}]*\}\s*from\s*["']solid-js["']/, "Solid flush() forbidden"],
  [
    /from\s+["']solid-js\/(?:web|store|h|html|universal)["']/,
    "Removed Solid 1.x subpath import forbidden (use solid-js or @solidjs/web)",
  ],
  [
    /import\s*\{[^}]*\b(?:onMount|Suspense|ErrorBoundary|Index|mergeProps|splitProps)\b[^}]*\}\s*from\s*["']solid-js["']/,
    "Removed Solid 1.x export forbidden (Solid 2.0: onSettled, Loading, Errored, Repeat/For)",
  ],
  [
    /import\s*\{[^}]*\bcreateReaction\b[^}]*\}\s*from\s*["']solid-js["']/,
    "use createChangeEffect instead of createReaction",
  ],
  [/from\s+["']zod(?:\/[^"']*)?["']/, "Zod forbidden over internal mTLS", isMtls],
  [
    /\b(?:db|sql|tx|database\.db)\.execute\s*[<(]|\bdatabase\.client\b|\{[^}]*\bclient\b[^}]*\}\s*=\s*database\b/,
    "raw SQL forbidden in apps/kabiro/src/ (use typed Drizzle queries)",
    (f) =>
      f.startsWith("apps/kabiro/src/") &&
      ![
        "apps/kabiro/src/server.ts",
        "apps/kabiro/src/platform/server/protocols.ts",
        "apps/kabiro/src/platform/server/invalidation-hub.ts",
      ].includes(f),
  ],
];

const APP_RULES: readonly Rule[] = [
  [
    /\b(?:pollWatchedSession|pollRunLoop|pollOnce|observeTick|watchOpenCodeAttempt|createOpenCodeEvents|listOpenCodeSessionTree|liveSessionCache|liveMessagesCache)\b|workspaceCodingSession\.state/,
    "removed duplicate OpenCode lifecycle forbidden (use the native Session adapter)",
    (f) =>
      /^apps\/kabiro\/src\/(?:agents\/agent|agents\/models|coding\/workspace|coding\/runtime)\//.test(
        f,
      ),
  ],
  [/\brequest\.formData\s*\(/, "unbounded request.formData() forbidden"],
  [/\brequest\.json\s*\(/, "unbounded request.json() forbidden"],
  [
    /\brequest\s*\.\s*clone\s*\(\s*\)\s*\.\s*json\s*\(/,
    "request.clone().json() forbidden (use one bounded body read)",
    (f) => !isBrowserApp(f),
  ],
  [
    /\brequest\s*\.\s*arrayBuffer\s*\(/,
    "unbounded request.arrayBuffer() forbidden (use readBoundedRequestBody)",
    (f) => !isBrowserApp(f),
  ],
  [/\bBun\.gzipSync\s*\(/, "synchronous Bun.gzipSync() forbidden (use async gzip in http.ts)"],
  [
    /Promise\.allSettled\s*\(\s*\[[^\]]*\bobjects\.remove\s*\(/s,
    "Promise.allSettled around objects.remove() swallows S3 rollback errors",
  ],
  [/\bcreateForgejoClient\s*\(/, "controller must receive Forgejo client from wiring", isAppCtrl],
  [
    /\bcreateEffect\s*\(/,
    "raw createEffect() forbidden (use onSettled or createChangeEffect)",
    (f) => f !== "apps/kabiro/src/shared/change-effect.ts",
  ],
  [/<select\b/, "raw <select> forbidden", isUiTsx],
  [/<textarea\b/, "raw <textarea> forbidden", isUiTsx],
  [
    /<[a-zA-Z][^>]*\brole\s*=\s*["'](?:dialog|alertdialog)["']/,
    "raw role=dialog forbidden (use UI-SDK Dialog)",
    isUiTsx,
  ],
  [/\bOpenCode\b/, 'user-facing "OpenCode" brand leak forbidden in UI TSX', isUiTsx],
  [
    /\b(?:localStorage|sessionStorage)\b/,
    "direct localStorage/sessionStorage forbidden (use shared/browser-storage.ts)",
    (f) => f !== "apps/kabiro/src/shared/browser-storage.ts",
  ],
];

const UNIT_RULES: readonly Rule[] = [
  [
    /\b\w+\.(?:startsWith|includes)\(\s*["'`][^"'`]*(?:"(?:kabiro|auth)"\."|(?:FROM|UPDATE|INSERT INTO|DELETE FROM)\s+"?kabiro"?\.)/i,
    "raw-SQL-string mock DB forbidden",
  ],
  [/(?:prompt|messages|instructions)\s*\.\s*(?:includes|match|startsWith)\s*\(/, "prompt mock LLM"],
  [/readFile(?:Sync)?\([^)]*\.(?:css|tsx)["'`]/, "static CSS/TSX grep forbidden"],
  [SKIP_OR_ONLY, "skipped or focused test forbidden"],
];

const INT_RULES: readonly Rule[] = [
  [/\.setContent\s*\(|data:text\/html/, "synthetic HTML harness forbidden"],
  [/\bsession_replication_role\b/, "session_replication_role hack forbidden"],
  [SKIP_OR_ONLY, "skipped or focused test forbidden"],
];

const BROWSER_RULES: readonly Rule[] = [
  [/\bwaitForTimeout\s*\(/, "page.waitForTimeout forbidden"],
  [/\.screenshot\s*\(/, "unasserted screenshot forbidden in CI spec"],
  [/\bpage\.unroute\s*\(/, "use page.unrouteAll() instead of page.unroute() in browser specs"],
];

const SPEC_RULES: readonly Rule[] = [
  ...BROWSER_RULES,
  [SKIP_OR_ONLY, "skipped or focused test forbidden"],
  [
    /import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*["']@playwright\/test["']/,
    "import test from ../fixtures/browser-test instead of @playwright/test",
  ],
];

function checkProductTS(prod: readonly Entry[], v: string[]) {
  const intervals = new Set<string>();
  const usedRegistries = new Set<string>();
  for (const { file, source, clean } of prod) {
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
    if (/\bsetInterval\s*\(/.test(clean)) intervals.add(file);
    if (!file.startsWith("apps/kabiro/src/")) continue;
    const browser = isBrowserApp(file);
    if (allowedProcessRegistries.has(file)) {
      const probe: string[] = [];
      checkFileAst(file, source, browser, probe, false);
      for (const msg of probe)
        if (msg.startsWith("module-level mutable ")) usedRegistries.add(file);
        else v.push(msg);
    } else checkFileAst(file, source, browser, v, false);
    apply(file, clean, APP_RULES, v);
    if (/-api\.ts$/.test(file)) v.push(`*-api.ts sub-barrel forbidden: ${file}`);
    if (
      /\bruntimeModelToken\s*\(/.test(clean) &&
      /(?:authorization|x-api-key)[^;\n]*(?:===|!==)/.test(clean)
    )
      v.push(`non-constant-time token compare: ${file}`);
    if (isUiTsx(file)) {
      if (
        [...clean.matchAll(/<input\b[^>]*>/gs)].some(
          (m) => !/type\s*=\s*["'](?:file|checkbox|radio|range|hidden|color)["']/.test(m[0] ?? ""),
        )
      )
        v.push(`raw <input> forbidden: ${file}`);
      if (
        [...clean.matchAll(/<(?:Input|Textarea)\b[\s\S]*?\/>/g)].some(
          ([t = ""]) => /\bonInput\s*=/.test(t) && !/\bonValueChange\s*=/.test(t),
        )
      )
        v.push(`<Input>/<Textarea> must use onValueChange: ${file}`);
    }
  }
  for (const f of intervals) if (!allowedIntervals.has(f)) v.push(`unapproved setInterval: ${f}`);
  for (const f of allowedIntervals)
    if (!existsSync(resolve(root, f)) || !intervals.has(f)) v.push(`stale allowedIntervals: ${f}`);
  for (const f of MTLS_FILES)
    if (!existsSync(resolve(root, f))) v.push(`stale MTLS_FILES entry: ${f}`);
  for (const f of allowedProcessRegistries)
    if (!existsSync(resolve(root, f)) || !usedRegistries.has(f))
      v.push(`stale allowedProcessRegistries entry: ${f}`);
}

async function checkI18nAndCSS(app: readonly Entry[], v: string[]) {
  const dir = resolve(root, "apps/kabiro/src/app/i18n/locales");
  const [enP, deP] = [resolve(dir, "en.json"), resolve(dir, "de.json")];
  if (!existsSync(enP) || !existsSync(deP)) {
    v.push(`i18n missing ${!existsSync(enP) ? "en.json" : "de.json"}`);
  } else {
    const readLocale = async (p: string) =>
      JSON.parse(await readFile(p, "utf8")) as Record<string, string>;
    const [enMap, deMap] = await Promise.all([readLocale(enP), readLocale(deP)]);
    const [enK, deK] = [new Set(Object.keys(enMap)), new Set(Object.keys(deMap))];
    for (const [locale, map] of [
      ["en.json", enMap],
      ["de.json", deMap],
    ] as const) {
      for (const [k, val] of Object.entries(map)) {
        if (/\bopencode\b/i.test(val))
          v.push(
            `user-facing i18n must not leak internal harness name "OpenCode" (${locale}:${k})`,
          );
      }
    }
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
  const [tokFile, styleFile] = [
    "apps/kabiro/src/app/styles/tokens.css",
    "apps/kabiro/src/app/styles/style.css",
  ];
  const declared = new Set<string>();
  const deps = new Map<string, Set<string>>();
  for (const [, name, val = ""] of (css.find((e) => e.file === tokFile)?.clean ?? "").matchAll(
    /(--[a-z0-9-]+)\s*:\s*([^;]+);/g,
  )) {
    if (!name) continue;
    declared.add(name);
    const set = deps.get(name) ?? new Set<string>();
    deps.set(name, set);
    for (const [, ref] of val.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) if (ref) set.add(ref);
  }
  const seen = new Set<string>();
  for (const e of all)
    if (e.file !== tokFile) for (const [m] of e.clean.matchAll(/--[a-z0-9-]+/g)) seen.add(m);
  const q = [...seen];
  for (let i = 0; i < q.length; i++)
    for (const d of deps.get(q[i] ?? "") ?? [])
      if (!seen.has(d)) {
        seen.add(d);
        q.push(d);
      }
  for (const t of declared) if (!seen.has(t)) v.push(`unused CSS token: ${t}`);
  if (
    !/@import\s+["']\.\.\/ui\/controls\.css["']/.test(
      css.find((e) => e.file === styleFile)?.clean ?? "",
    )
  )
    v.push("style.css must import ../ui/controls.css");
  for (const e of all)
    if (
      e.file !== styleFile &&
      /(?:@import|from|import)\s+["'][^"']*ui\/controls\.css["']/.test(e.clean)
    )
      v.push(`ui/controls.css imported outside style.css: ${e.file}`);
  for (const e of css)
    if (/\bblur\((?:[2-9]\d|\d{3,})px\)/.test(e.clean))
      v.push(`oversized backdrop/filter blur (>=20px) forbidden for GPU fluidity: ${e.file}`);
}

async function checkBoundaries(v: string[]) {
  for (const { name, suffix, entries } of laneExceptionSets)
    for (const item of entries)
      if (!existsSync(resolve(root, "test/integration", `${item}${suffix}`)))
        v.push(`stale lanes.ts ${name}: ${item}`);
  for (const f of heavyUnitFiles)
    if (!existsSync(resolve(root, f))) v.push(`stale heavyUnitFiles: ${f}`);

  const [units, fixtures, starter, goFiles, dockers, workflows, ints, specs, browserSupport, sql] =
    await Promise.all([
      Promise.all(["{apps,packages}/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"].map(glob)).then(
        (a) => a.flat(),
      ),
      glob("test/fixtures/**/*.ts"),
      glob("templates/starter-app/src/**/*.{ts,tsx}").then((a) => a.filter((f) => !isTestOrGen(f))),
      glob("services/**/*.go").then((a) => a.filter((f) => !f.endsWith("_test.go"))),
      glob("deploy/**/Dockerfile"),
      glob(".github/workflows/*.{yml,yaml}"),
      glob("test/integration/**/*.test.ts"),
      glob("test/browser/**/*.spec.ts"),
      glob("test/browser/support/**/*.ts"),
      glob("packages/db/{native,migrations}/*.sql"),
    ]);
  for (const [list, label] of [
    [units, "unit test"],
    [fixtures, "fixture"],
    [starter, "starter"],
    [dockers, "Dockerfile"],
  ] as const)
    if (!list.length) v.push(`${label} check scanned 0 files`);

  for (const e of await load([...units, ...fixtures])) apply(e.file, e.clean, UNIT_RULES, v);
  for (const { file, source, clean } of await load(starter)) {
    apply(file, clean, PROD_RULES, v);
    const browser = file.endsWith(".tsx") || file.endsWith("/base.ts");
    checkFileAst(file, source, browser, v);
  }
  for (const { file, clean } of await load([
    ...goFiles,
    ...dockers,
    ...workflows,
    "upstream.json",
  ])) {
    const body =
      file.endsWith("Dockerfile") || /\.ya?ml$/.test(file)
        ? clean.replace(/^\s*#[^\n]*/gm, "")
        : clean;
    if (/\bffmpeg\b|video\/webm/i.test(body))
      v.push(`retired video/ffmpeg reference forbidden (ADR-0002): ${file}`);
  }
  for (const { file, clean } of await load(goFiles)) {
    if (
      /\bunix\.Prctl\s*\(\s*unix\.PR_SET_NO_NEW_PRIVS\b/.test(clean) &&
      !/\bsyscall\.AllThreadsSyscall6\s*\(\s*unix\.SYS_PRCTL\s*,\s*unix\.PR_SET_NO_NEW_PRIVS\b/.test(
        clean,
      )
    )
      v.push(`unix.Prctl(PR_SET_NO_NEW_PRIVS) needs AllThreadsSyscall6: ${file}`);
    for (const [, body = ""] of clean.matchAll(/&syscall\.Credential\s*\{([^}]*)\}/g))
      if (!/\bGroups\s*:/.test(body)) v.push(`syscall.Credential must set Groups: ${file}`);
    if (file.startsWith("services/runtime-connector/") && /\bruntime\.NumCPU\s*\(/.test(clean))
      v.push(`runtime.NumCPU() forbidden: ${file}`);
    if (file.startsWith("services/runtime-connector/")) {
      if (
        !file.startsWith("services/runtime-connector/internal/procutil/") &&
        /\bexec\.Command(?:Context)?\s*\(/.test(clean)
      )
        v.push(`raw exec.Command/CommandContext forbidden (use procutil.OwnedCommand): ${file}`);
      if (/\bprotocol\.PipeWS\s*\([\s\S]*?,\s*0\s*\)/.test(clean))
        v.push(`protocol.PipeWS zero write timeout forbidden: ${file}`);
    }
  }
  for (const { file, source } of await load(dockers)) {
    const stages = new Set(["scratch"]);
    source.split(/\r?\n/).forEach((line, i) => {
      const m = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(
        line.replace(/#.*$/, "").trim(),
      );
      if (!m?.[1]) return;
      if (
        !stages.has(m[1].toLowerCase()) &&
        !m[1].includes("$") &&
        !/@sha256:[a-f0-9]{64}$/.test(m[1])
      )
        v.push(`unpinned Dockerfile FROM (${m[1]}): ${file}:${i + 1}`);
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
  for (const { file, clean } of await load(specs)) {
    if (!/^test\/browser\/\d{2}[a-z]?-[a-z0-9-]+\.spec\.ts$/.test(file))
      v.push(`browser spec must follow numbered journey naming (01..07-*.spec.ts): ${file}`);
    if (!/from\s+["']\.\.\/fixtures\/browser-test["']/.test(clean))
      v.push(`browser spec must import test from ../fixtures/browser-test: ${file}`);
    apply(file, clean, SPEC_RULES, v);
  }
  for (const { file, clean } of await load(browserSupport)) apply(file, clean, BROWSER_RULES, v);

  const biome = JSON.parse(await readFile(resolve(root, "biome.json"), "utf8")) as {
    overrides?: Array<{
      includes?: string[];
      linter?: { rules?: { complexity?: { noExcessiveCognitiveComplexity?: unknown } } };
    }>;
  };
  for (const o of biome.overrides ?? [])
    if (o.linter?.rules?.complexity?.noExcessiveCognitiveComplexity === "off")
      v.push(`Biome cognitive-complexity exemption forbidden (${(o.includes ?? []).length})`);

  let triggers = 0;
  for (const { source } of await load(sql)) {
    const cleanSql = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    triggers += cleanSql.match(/\bCREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\b/gi)?.length ?? 0;
  }
  if (triggers > 0) v.push(`PG triggers forbidden (${triggers})`);
}

if (import.meta.main) {
  const v: string[] = [];
  const globs = [glob("apps/kabiro/src/**/*.{ts,tsx}"), glob("packages/*/src/**/*.{ts,tsx}")];
  const prod = await load((await Promise.all(globs)).flat().filter((f) => !isTestOrGen(f)));
  checkProductTS(prod, v);
  v.push(...checkTransactionIO(transactionProgram(root), root));
  await Promise.all([
    checkI18nAndCSS(
      prod.filter((e) => e.file.startsWith("apps/kabiro/src/")),
      v,
    ),
    checkBoundaries(v),
  ]);
  if (v.length) {
    for (const m of v) console.error(`hygiene: ${m}`);
    console.error(`Kabiro hygiene: ${v.length} violation(s)`);
    process.exit(1);
  }
  console.log("Kabiro hygiene: 0 violations");
}
