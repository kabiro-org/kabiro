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

const codeConfiguration: monaco.languages.LanguageConfiguration = {
  comments: { lineComment: "//", blockComment: ["/*", "*/"] },
  brackets: [
    ["{", "}"],
    ["[", "]"],
    ["(", ")"],
  ],
  autoClosingPairs: [
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: "(", close: ")" },
    { open: '"', close: '"', notIn: ["string"] },
    { open: "'", close: "'", notIn: ["string", "comment"] },
    { open: "`", close: "`", notIn: ["string", "comment"] },
    { open: "/**", close: " */", notIn: ["string"] },
  ],
  surroundingPairs: [
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: "(", close: ")" },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
    { open: "`", close: "`" },
    { open: "<", close: ">" },
  ],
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

const pythonConfiguration: monaco.languages.LanguageConfiguration = {
  comments: { lineComment: "#" },
  brackets: codeConfiguration.brackets,
  autoClosingPairs: [
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: "(", close: ")" },
    { open: '"', close: '"', notIn: ["string"] },
    { open: "'", close: "'", notIn: ["string", "comment"] },
  ],
  surroundingPairs: codeConfiguration.surroundingPairs,
  indentationRules: {
    increaseIndentPattern:
      /^\s*(?:def|class|for|if|elif|else|while|try|with|finally|except|async|match|case)\b.*:\s*$/,
    decreaseIndentPattern: /^\s*(?:elif|else|except|finally)\b.*:\s*$/,
  },
};

const jsonConfiguration: monaco.languages.LanguageConfiguration = {
  brackets: [
    ["{", "}"],
    ["[", "]"],
  ],
  autoClosingPairs: [
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: '"', close: '"', notIn: ["string"] },
  ],
  surroundingPairs: [
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: '"', close: '"' },
  ],
  indentationRules: codeConfiguration.indentationRules,
};

const markupConfiguration: monaco.languages.LanguageConfiguration = {
  comments: { blockComment: ["<!--", "-->"] },
  brackets: [
    ["<!--", "-->"],
    ["<", ">"],
    ["{", "}"],
    ["(", ")"],
  ],
  autoClosingPairs: [
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: "(", close: ")" },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
  ],
  surroundingPairs: [
    { open: '"', close: '"' },
    { open: "'", close: "'" },
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: "(", close: ")" },
    { open: "<", close: ">" },
  ],
};

const hashCommentConfiguration: monaco.languages.LanguageConfiguration = {
  comments: { lineComment: "#" },
  brackets: codeConfiguration.brackets,
  autoClosingPairs: [
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: "(", close: ")" },
    { open: '"', close: '"', notIn: ["string"] },
    { open: "'", close: "'", notIn: ["string", "comment"] },
  ],
  surroundingPairs: codeConfiguration.surroundingPairs,
};

export const factoryLanguages = [
  {
    id: "python",
    label: "Python",
    extensions: [".py", ".pyi"],
    grammars: python,
    configuration: pythonConfiguration,
  },
  {
    id: "typescript",
    label: "TypeScript",
    extensions: [".ts", ".mts", ".cts"],
    grammars: typescript,
    configuration: codeConfiguration,
  },
  {
    id: "typescriptreact",
    label: "TypeScript JSX",
    extensions: [".tsx"],
    grammars: tsx,
    configuration: codeConfiguration,
  },
  {
    id: "javascript",
    label: "JavaScript",
    extensions: [".js", ".mjs", ".cjs"],
    grammars: javascript,
    configuration: codeConfiguration,
  },
  {
    id: "javascriptreact",
    label: "JavaScript JSX",
    extensions: [".jsx"],
    grammars: jsx,
    configuration: codeConfiguration,
  },
  {
    id: "go",
    label: "Go",
    extensions: [".go"],
    grammars: go,
    configuration: codeConfiguration,
  },
  {
    id: "rust",
    label: "Rust",
    extensions: [".rs"],
    grammars: rust,
    configuration: codeConfiguration,
  },
  {
    id: "css",
    label: "CSS",
    extensions: [".css"],
    grammars: css,
    configuration: {
      ...codeConfiguration,
      comments: { blockComment: ["/*", "*/"] as [string, string] },
    },
  },
  {
    id: "scss",
    label: "SCSS",
    extensions: [".scss"],
    grammars: scss,
    configuration: codeConfiguration,
  },
  {
    id: "less",
    label: "Less",
    extensions: [".less"],
    grammars: less,
    configuration: codeConfiguration,
  },
  {
    id: "html",
    label: "HTML",
    extensions: [".html", ".htm"],
    grammars: html,
    configuration: markupConfiguration,
  },
  {
    id: "xml",
    label: "XML",
    extensions: [".xml", ".svg", ".plist", ".xsd"],
    grammars: xml,
    configuration: markupConfiguration,
  },
  {
    id: "svelte",
    label: "Svelte",
    extensions: [".svelte"],
    grammars: svelte,
    configuration: markupConfiguration,
  },
  {
    id: "json",
    label: "JSON",
    extensions: [".json"],
    grammars: json,
    configuration: jsonConfiguration,
  },
  {
    id: "jsonc",
    label: "JSON with Comments",
    extensions: [".jsonc"],
    filenames: ["tsconfig.json", "jsconfig.json"],
    grammars: jsonc,
    configuration: { ...jsonConfiguration, comments: codeConfiguration.comments },
  },
  {
    id: "markdown",
    label: "Markdown",
    extensions: [".md", ".markdown", ".mdx"],
    grammars: markdown,
    configuration: {
      surroundingPairs: [
        { open: "*", close: "*" },
        { open: "_", close: "_" },
        { open: "`", close: "`" },
        { open: "[", close: "]" },
        { open: "(", close: ")" },
      ],
    },
  },
  {
    id: "yaml",
    label: "YAML",
    extensions: [".yml", ".yaml"],
    grammars: yaml,
    configuration: hashCommentConfiguration,
  },
  {
    id: "toml",
    label: "TOML",
    extensions: [".toml"],
    grammars: toml,
    configuration: hashCommentConfiguration,
  },
  {
    id: "dotenv",
    label: "Environment",
    extensions: [".env"],
    filenames: [".env", ".env.local", ".env.example", ".env.development", ".env.production"],
    grammars: dotenv,
    configuration: hashCommentConfiguration,
  },
  {
    id: "sql",
    label: "SQL",
    extensions: [".sql"],
    grammars: sql,
    configuration: {
      ...codeConfiguration,
      comments: { lineComment: "--", blockComment: ["/*", "*/"] as [string, string] },
    },
  },
  {
    id: "graphql",
    label: "GraphQL",
    extensions: [".graphql", ".gql"],
    grammars: graphql,
    configuration: hashCommentConfiguration,
  },
  {
    id: "prisma",
    label: "Prisma",
    extensions: [".prisma"],
    grammars: prisma,
    configuration: codeConfiguration,
  },
  {
    id: "proto",
    label: "Protocol Buffers",
    extensions: [".proto"],
    grammars: proto,
    configuration: codeConfiguration,
  },
  {
    id: "shellscript",
    label: "Shell Script",
    extensions: [".sh", ".bash", ".zsh"],
    grammars: shell,
    configuration: hashCommentConfiguration,
  },
  {
    id: "dockerfile",
    label: "Dockerfile",
    extensions: [".dockerfile"],
    filenames: ["Dockerfile", "Containerfile"],
    grammars: dockerfile,
    configuration: hashCommentConfiguration,
  },
  {
    id: "makefile",
    label: "Makefile",
    extensions: [".mk"],
    filenames: ["Makefile", "GNUmakefile"],
    grammars: makefile,
    configuration: hashCommentConfiguration,
  },
  {
    id: "hcl",
    label: "HCL / Terraform",
    extensions: [".hcl", ".tf", ".tfvars"],
    grammars: hcl,
    configuration: hashCommentConfiguration,
  },
  {
    id: "diff",
    label: "Diff",
    extensions: [".diff", ".patch"],
    grammars: diff,
    configuration: {},
  },
  {
    id: "java",
    label: "Java",
    extensions: [".java"],
    grammars: java,
    configuration: codeConfiguration,
  },
  {
    id: "c",
    label: "C",
    extensions: [".c", ".h"],
    grammars: c,
    configuration: codeConfiguration,
  },
  {
    id: "cpp",
    label: "C++",
    extensions: [".cc", ".cpp", ".cxx", ".hpp", ".hh"],
    grammars: cpp,
    configuration: codeConfiguration,
  },
  {
    id: "csharp",
    label: "C#",
    extensions: [".cs"],
    grammars: csharp,
    configuration: codeConfiguration,
  },
  {
    id: "ruby",
    label: "Ruby",
    extensions: [".rb", ".rake"],
    filenames: ["Gemfile", "Rakefile"],
    grammars: ruby,
    configuration: hashCommentConfiguration,
  },
  {
    id: "php",
    label: "PHP",
    extensions: [".php"],
    grammars: php,
    configuration: codeConfiguration,
  },
];

@injectable()
export class FactoryLanguageGrammars implements LanguageGrammarDefinitionContribution {
  registerTextmateLanguage(registry: TextmateRegistry): void {
    const registeredScopes = new Set<string>();
    for (const language of factoryLanguages) {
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
