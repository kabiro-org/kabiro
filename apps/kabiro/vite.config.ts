import { resolve } from "node:path";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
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
    tanstackRouter({
      target: "solid",
      autoCodeSplitting: true,
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
    }),
    solid({ ssr: false }),
    kabiroDevelopmentProxy(),
  ],
  build: {
    target: "esnext",
    outDir: resolve(kabiroBuildDirectory(), "client"),
    emptyOutDir: true,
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
              test: /node_modules\/(?:highlight\.js\/lib\/core|lowlight\/|hast-util-[^/]+\/|property-information\/|comma-separated-tokens\/|space-separated-tokens\/)/,
            },
            {
              name: "document-engine",
              test: /node_modules\/(?:@tiptap\/|prosemirror-[^/]+\/)/,
            },
            {
              name: "ide-monaco",
              test: /node_modules\/monaco-editor\//,
              includeDependenciesRecursively: false,
            },
            {
              name: "ide-xterm",
              test: /node_modules\/@xterm\//,
              includeDependenciesRecursively: false,
            },
            {
              name: "framework-vendor",
              test: /node_modules\/(?:@tanstack\/[^/]+|solid-js|@solidjs\/[^/]+|zod)\//,
              minSize: 0,
            },
          ],
        },
      },
    },
  },
  oxc: {},
}));
