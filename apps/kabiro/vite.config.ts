import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/solid-start/plugin/vite";
import { defineConfig } from "vite";
import { kabiroDevelopmentProxy } from "../../scripts/kabiro/dev-proxy.js";
import { kabiroBuildDirectory } from "./src/platform/server/build-directory.js";

export default defineConfig(() => ({
  root: import.meta.dirname,
  optimizeDeps: {
    exclude: ["@ui-sdk/core"],
  },
  plugins: [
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
                { name: "zero-client", test: /node_modules\/@rocicorp\/zero\// },
                {
                  name: "framework-vendor",
                  test: /node_modules\/(?:@tanstack\/|solid-js|@solidjs\/|zod)\//,
                },
                { name: "ui-primitives", test: /node_modules\/@ui-sdk\// },
                { name: "i18n-en", test: /apps\/kabiro\/src\/app\/i18n\/locales\/en\// },
                {
                  name: "tickets-workspace",
                  test: /apps\/kabiro\/src\/planning\/tickets\//,
                  includeDependenciesRecursively: false,
                },
                {
                  name: "desktop-assistant",
                  test: /apps\/kabiro\/src\/(?:app\/desktop\/(?:assistant-|personal-coding-|orchestrator-|conversation-)|agents\/conversations\/)/,
                  includeDependenciesRecursively: false,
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
