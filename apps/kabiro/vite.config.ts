import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/solid-start/plugin/vite";
import { defineConfig, type Plugin } from "vite";
import { kabiroDevelopmentProxy } from "../../scripts/kabiro/dev-proxy.js";
import { kabiroBuildDirectory } from "./src/platform/server/build-directory.js";

function latinWoff2Fonts(): Plugin {
  return {
    name: "kabiro-latin-woff2-fonts",
    enforce: "pre",
    transform(code, id) {
      const normalized = id.split("?", 1)[0]?.replaceAll("\\", "/") ?? "";
      if (!normalized.includes("/node_modules/@fontsource") || !normalized.endsWith(".css")) {
        return null;
      }
      const blocks = code.match(/(?:\/\*[^*]*\*\/\s*)?@font-face\s*\{[^}]*\}/g);
      if (!blocks) return null;
      // Keep only the Latin subset (covers Basic Latin + Latin-1, including en/de glyphs)
      // and drop legacy .woff fallbacks (Kabiro targets esnext browsers with universal woff2).
      const latinOnly = blocks
        .filter((block) => /-latin-(?!ext-)/.test(block))
        .map((block) => block.replace(/,\s*url\([^)]+\.woff\)\s*format\(['"]woff['"]\)/g, ""));
      if (latinOnly.length === 0) return null;
      return { code: `${latinOnly.join("\n\n")}\n`, map: null };
    },
  };
}

export default defineConfig(() => ({
  root: import.meta.dirname,
  optimizeDeps: {
    exclude: ["@ui-sdk/core"],
  },
  plugins: [
    latinWoff2Fonts(),
    tailwindcss(),
    tanstackStart({ server: { entry: "./start-server.ts" }, serverFns: { base: "/_server" } }),
    solid({ ssr: true }),
    kabiroDevelopmentProxy(),
  ],
  build: {
    target: "esnext",
    outDir: kabiroBuildDirectory(),
    emptyOutDir: true,
  },
  environments: {
    client: {
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              minSize: 20_000,
              groups: [
                // Reader/highlighter and Tiptap share these packages. Assign them
                // before the editor group recursively captures its dependencies.
                { name: "document-shared", test: /node_modules\/(?:marked|devlop)\// },
                {
                  name: "document-highlighting",
                  test: /node_modules\/(?:highlight\.js|lowlight|hast-util-[^/]+|property-information|comma-separated-tokens|space-separated-tokens)\//,
                },
                {
                  name: "document-engine",
                  test: /node_modules\/(?:@tiptap\/|prosemirror-[^/]+\/)/,
                },
                {
                  name: "framework-vendor",
                  test: /node_modules\/(?:@tanstack\/|solid-js|@solidjs\/|zod)\//,
                },
                // Let Rolldown split `@ui-sdk/*` and `app/ui/*` into their consumer chunks so
                // `/sign-in` and `__root__` only load core primitives rather than dialogs/settings UI.
                {
                  name: "i18n-en",
                  test: /apps\/kabiro\/src\/app\/i18n\/locales\/en\/(?:common|desktop|voice)\.ts$/,
                },
                {
                  name: "i18n-de",
                  test: /apps\/kabiro\/src\/app\/i18n\/locales\/de\/(?:common|desktop|voice)\.ts$/,
                },
              ],
            },
          },
        },
      },
    },
    ssr: {
      resolve: {
        noExternal: [
          "@tiptap/core",
          "@tiptap/extension-code-block-lowlight",
          "@tiptap/extension-image",
          "@tiptap/extension-table",
          "@tiptap/extension-task-item",
          "@tiptap/extension-task-list",
          "@tiptap/markdown",
          "@tiptap/pm",
          "@tiptap/starter-kit",
          "@novnc/novnc",
          "hast-util-to-html",
          "highlight.js",
          "lowlight",
        ],
      },
      build: {
        rolldownOptions: { output: { entryFileNames: "entry.js" } },
      },
    },
  },
  oxc: {},
}));
