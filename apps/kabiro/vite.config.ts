import { resolve } from "node:path";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { defineConfig, type Plugin, type ProxyOptions } from "vite";
import { kabiroBuildDirectory } from "./src/platform/server/build-directory.js";

function loopbackURL(value: string | undefined): URL {
  const u = new URL(value ?? "");
  if (
    u.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw new Error("Kabiro development services must use credential-free loopback HTTP URLs");
  return u;
}

function kabiroDevelopmentProxy(): Plugin {
  return {
    name: "kabiro-local-development",
    apply: "serve",
    async config() {
      const backend = loopbackURL(process.env["KABIRO_DEV_BACKEND_URL"] ?? "http://127.0.0.1:3000");
      const res = await fetch(new URL("/health/ready", backend), {
        signal: AbortSignal.timeout(3000),
        redirect: "error",
      }).catch(() => null);
      await res?.body?.cancel();
      if (!res?.ok)
        throw new Error(
          "Kabiro development backend is unavailable. Set KABIRO_DEV_BACKEND_URL to its loopback URL.",
        );
      const api: ProxyOptions = {
        target: backend.origin,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (out, inc) => {
            try {
              if (
                typeof inc.headers.origin === "string" &&
                new URL(inc.headers.origin).origin ===
                  loopbackURL(`http://${inc.headers.host}`).origin
              )
                out.setHeader("origin", backend.origin);
            } catch {
              /* foreign or malformed origin keeps its identity for CSRF rejection */
            }
          });
        },
      };
      return {
        server: { host: "127.0.0.1", proxy: { "/api": api, "/_rpc": api, "/health": api } },
      };
    },
  };
}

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
              name: "ide-monaco-diff",
              test: /node_modules\/monaco-editor\/esm\/vs\/editor\/(?:browser\/widget\/diffEditor\/diffEditor\.contribution\.js|contrib\/diffEditorBreadcrumbs\/)/,
              includeDependenciesRecursively: false,
              minSize: 0,
            },
            {
              name: "ide-monaco-quick-access",
              test: /node_modules\/monaco-editor\/esm\/vs\/editor\/(?:standalone\/browser\/quickAccess\/|contrib\/quickAccess\/)/,
              includeDependenciesRecursively: false,
              minSize: 0,
            },
            {
              name: "ide-monaco",
              test: /node_modules\/monaco-editor\/(?!esm\/vs\/languages\/definitions\/[^/]+\/(?!register\.js$))/,
              includeDependenciesRecursively: false,
            },
            {
              name: "ide-xterm",
              test: /node_modules\/@xterm\//,
              includeDependenciesRecursively: false,
            },
            {
              name: "framework-vendor",
              test: /node_modules\/(?:@tanstack\/[^/]+|solid-js|@solidjs\/[^/]+)\//,
              minSize: 0,
            },
          ],
        },
      },
    },
  },
  oxc: {},
}));
