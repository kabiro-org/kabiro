import c from "@shikijs/langs/c";
import cpp from "@shikijs/langs/cpp";
import csharp from "@shikijs/langs/csharp";
import css from "@shikijs/langs/css";
import diff from "@shikijs/langs/diff";
import dockerfile from "@shikijs/langs/dockerfile";
import dotenv from "@shikijs/langs/dotenv";
import go from "@shikijs/langs/go";
import graphql from "@shikijs/langs/graphql";
import hcl from "@shikijs/langs/hcl";
import html from "@shikijs/langs/html";
import java from "@shikijs/langs/java";
import javascript from "@shikijs/langs/javascript";
import json from "@shikijs/langs/json";
import jsonc from "@shikijs/langs/jsonc";
import jsx from "@shikijs/langs/jsx";
import less from "@shikijs/langs/less";
import makefile from "@shikijs/langs/makefile";
import markdown from "@shikijs/langs/markdown";
import php from "@shikijs/langs/php";
import prisma from "@shikijs/langs/prisma";
import proto from "@shikijs/langs/proto";
import python from "@shikijs/langs/python";
import ruby from "@shikijs/langs/ruby";
import rust from "@shikijs/langs/rust";
import scss from "@shikijs/langs/scss";
import shell from "@shikijs/langs/shellscript";
import sql from "@shikijs/langs/sql";
import svelte from "@shikijs/langs/svelte";
import toml from "@shikijs/langs/toml";
import tsx from "@shikijs/langs/tsx";
import typescript from "@shikijs/langs/typescript";
import xml from "@shikijs/langs/xml";
import yaml from "@shikijs/langs/yaml";
import { injectable } from "@theia/core/shared/inversify";
import type { LanguageGrammarDefinitionContribution } from "@theia/monaco/lib/browser/textmate/textmate-contribution";
import type { TextmateRegistry } from "@theia/monaco/lib/browser/textmate/textmate-registry";
import * as monaco from "@theia/monaco-editor-core";

const BRACKETS: monaco.languages.CharacterPair[] = [
  ["{", "}"],
  ["[", "]"],
  ["(", ")"],
];
const BRACKET_PAIRS: monaco.languages.IAutoClosingPairConditional[] = BRACKETS.map(
  ([open, close]) => ({ open, close }),
);
const QUOTE_AUTO_CLOSE: monaco.languages.IAutoClosingPairConditional[] = [
  { open: '"', close: '"', notIn: ["string"] },
  { open: "'", close: "'", notIn: ["string", "comment"] },
];
const QUOTE_SURROUND: monaco.languages.IAutoClosingPair[] = [
  { open: '"', close: '"' },
  { open: "'", close: "'" },
];
const COMMON_SURROUND: monaco.languages.IAutoClosingPair[] = [
  ...BRACKET_PAIRS,
  ...QUOTE_SURROUND,
  { open: "`", close: "`" },
  { open: "<", close: ">" },
];

const codeCfg: monaco.languages.LanguageConfiguration = {
  comments: { lineComment: "//", blockComment: ["/*", "*/"] },
  brackets: BRACKETS,
  autoClosingPairs: [
    ...BRACKET_PAIRS,
    ...QUOTE_AUTO_CLOSE,
    { open: "`", close: "`", notIn: ["string", "comment"] },
    { open: "/**", close: " */", notIn: ["string"] },
  ],
  surroundingPairs: COMMON_SURROUND,
  indentationRules: {
    increaseIndentPattern: /^((?!\/\/).)*(\{[^}"'`]*|\([^)"'`]*|\[[^\]"'`]*)$/,
    decreaseIndentPattern: /^\s*[}\])]/,
  },
  onEnterRules: [
    {
      beforeText: /^\s*\/\*\*(?!\/)([^*]|\*(?!\/))*$/,
      afterText: /^\s*\*\/$/,
      action: { indentAction: 2 as monaco.languages.IndentAction, appendText: " * " },
    },
    {
      beforeText: /^\s*\/\*\*(?!\/)([^*]|\*(?!\/))*$/,
      action: { indentAction: 0 as monaco.languages.IndentAction, appendText: " * " },
    },
    {
      beforeText: /^(\t|[ ])*[ ]\*([ ]([^*]|\*(?!\/))*)?$/,
      action: { indentAction: 0 as monaco.languages.IndentAction, appendText: "* " },
    },
  ],
};

const hashCfg: monaco.languages.LanguageConfiguration = {
  comments: { lineComment: "#" },
  brackets: BRACKETS,
  autoClosingPairs: [...BRACKET_PAIRS, ...QUOTE_AUTO_CLOSE],
  surroundingPairs: COMMON_SURROUND,
};

const pyCfg: monaco.languages.LanguageConfiguration = {
  ...hashCfg,
  indentationRules: {
    increaseIndentPattern:
      /^\s*(?:def|class|for|if|elif|else|while|try|with|finally|except|async|match|case)\b.*:\s*$/,
    decreaseIndentPattern: /^\s*(?:elif|else|except|finally)\b.*:\s*$/,
  },
};

const jsonCfg: monaco.languages.LanguageConfiguration = {
  brackets: BRACKETS.slice(0, 2),
  autoClosingPairs: [...BRACKET_PAIRS.slice(0, 2), { open: '"', close: '"', notIn: ["string"] }],
  surroundingPairs: [...BRACKET_PAIRS.slice(0, 2), { open: '"', close: '"' }],
  indentationRules: codeCfg.indentationRules,
};

const markupCfg: monaco.languages.LanguageConfiguration = {
  comments: { blockComment: ["<!--", "-->"] },
  brackets: [
    ["<!--", "-->"],
    ["<", ">"],
    ["{", "}"],
    ["(", ")"],
  ],
  autoClosingPairs: [...BRACKET_PAIRS, ...QUOTE_SURROUND],
  surroundingPairs: [...QUOTE_SURROUND, ...BRACKET_PAIRS, { open: "<", close: ">" }],
};

const cssCfg: monaco.languages.LanguageConfiguration = {
  ...codeCfg,
  comments: { blockComment: ["/*", "*/"] },
};
const jsoncCfg: monaco.languages.LanguageConfiguration = { ...jsonCfg, comments: codeCfg.comments };
const mdCfg: monaco.languages.LanguageConfiguration = {
  surroundingPairs: ["**", "__", "``", "[]", "()"].map(([open, close]) => ({
    open: open ?? "",
    close: close ?? "",
  })),
};
const sqlCfg: monaco.languages.LanguageConfiguration = {
  ...codeCfg,
  comments: { lineComment: "--", blockComment: ["/*", "*/"] },
};

type LanguageTuple = readonly [
  id: string,
  label: string,
  extensions: string[],
  grammars: typeof python,
  configuration: monaco.languages.LanguageConfiguration,
  filenames?: string[],
];

const ENV_FILES = [".env", ".env.local", ".env.example", ".env.development", ".env.production"];

const LANGUAGE_SPECS: readonly LanguageTuple[] = [
  ["python", "Python", [".py", ".pyi"], python, pyCfg],
  ["typescript", "TypeScript", [".ts", ".mts", ".cts"], typescript, codeCfg],
  ["typescriptreact", "TypeScript JSX", [".tsx"], tsx, codeCfg],
  ["javascript", "JavaScript", [".js", ".mjs", ".cjs"], javascript, codeCfg],
  ["javascriptreact", "JavaScript JSX", [".jsx"], jsx, codeCfg],
  ["go", "Go", [".go"], go, codeCfg],
  ["rust", "Rust", [".rs"], rust, codeCfg],
  ["css", "CSS", [".css"], css, cssCfg],
  ["scss", "SCSS", [".scss"], scss, codeCfg],
  ["less", "Less", [".less"], less, codeCfg],
  ["html", "HTML", [".html", ".htm"], html, markupCfg],
  ["xml", "XML", [".xml", ".svg", ".plist", ".xsd"], xml, markupCfg],
  ["svelte", "Svelte", [".svelte"], svelte, markupCfg],
  ["json", "JSON", [".json"], json, jsonCfg],
  ["jsonc", "JSON with Comments", [".jsonc"], jsonc, jsoncCfg, ["tsconfig.json", "jsconfig.json"]],
  ["markdown", "Markdown", [".md", ".markdown", ".mdx"], markdown, mdCfg],
  ["yaml", "YAML", [".yml", ".yaml"], yaml, hashCfg],
  ["toml", "TOML", [".toml"], toml, hashCfg],
  ["dotenv", "Environment", [".env"], dotenv, hashCfg, ENV_FILES],
  ["sql", "SQL", [".sql"], sql, sqlCfg],
  ["graphql", "GraphQL", [".graphql", ".gql"], graphql, hashCfg],
  ["prisma", "Prisma", [".prisma"], prisma, codeCfg],
  ["proto", "Protocol Buffers", [".proto"], proto, codeCfg],
  ["shellscript", "Shell Script", [".sh", ".bash", ".zsh"], shell, hashCfg],
  [
    "dockerfile",
    "Dockerfile",
    [".dockerfile"],
    dockerfile,
    hashCfg,
    ["Dockerfile", "Containerfile"],
  ],
  ["makefile", "Makefile", [".mk"], makefile, hashCfg, ["Makefile", "GNUmakefile"]],
  ["hcl", "HCL / Terraform", [".hcl", ".tf", ".tfvars"], hcl, hashCfg],
  ["diff", "Diff", [".diff", ".patch"], diff, {}],
  ["java", "Java", [".java"], java, codeCfg],
  ["c", "C", [".c", ".h"], c, codeCfg],
  ["cpp", "C++", [".cc", ".cpp", ".cxx", ".hpp", ".hh"], cpp, codeCfg],
  ["csharp", "C#", [".cs"], csharp, codeCfg],
  ["ruby", "Ruby", [".rb", ".rake"], ruby, hashCfg, ["Gemfile", "Rakefile"]],
  ["php", "PHP", [".php"], php, codeCfg],
];

export const kabiroLanguages = LANGUAGE_SPECS.map(
  ([id, label, extensions, grammars, configuration, filenames]) => ({
    id,
    label,
    extensions,
    grammars,
    configuration,
    ...(filenames ? { filenames } : {}),
  }),
);

@injectable()
export class KabiroLanguageGrammars implements LanguageGrammarDefinitionContribution {
  registerTextmateLanguage(registry: TextmateRegistry): void {
    const registeredScopes = new Set<string>();
    for (const language of kabiroLanguages) {
      monaco.languages.register({
        id: language.id,
        aliases: [language.label, language.id],
        extensions: language.extensions,
        filenames: "filenames" in language ? language.filenames : undefined,
      });
      monaco.languages.setLanguageConfiguration(language.id, language.configuration);
      for (const grammar of language.grammars) {
        if (registeredScopes.has(grammar.scopeName)) continue;
        registeredScopes.add(grammar.scopeName);
        registry.registerTextmateGrammarScope(grammar.scopeName, {
          getGrammarDefinition: async () => ({ format: "json", content: grammar }),
        });
      }
      const grammar = language.grammars.at(-1);
      if (grammar) registry.mapLanguageIdToTextmateGrammar(language.id, grammar.scopeName);
    }
  }
}
