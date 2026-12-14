import solid from "@solidjs/vite-plugin";
import { tanstackStart } from "@tanstack/solid-start/plugin/vite";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  base: command === "build" ? "./" : "/",
  plugins: [
    tanstackStart({
      router: { basepath: "/" },
      serverFns: { base: "/_server" },
      vite: { installDevServerMiddleware: true },
    }),
    solid({ ssr: true, serverFunctions: { devMiddleware: false } }),
    ...(command === "build"
      ? [
          nitro({
            preset: "node-server",
            buildDir: ".tanstack/nitro",
            routeRules: {
              "/assets/**": {
                headers: { "cache-control": "public, max-age=31536000, immutable" },
              },
            },
          }),
        ]
      : []),
  ],
  build: { target: "esnext" },
  environments: {
    client: {
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                {
                  name: "framework-vendor",
                  test: /node_modules\/(?:@tanstack\/|solid-js|@solidjs\/|zod)\//,
                },
              ],
            },
          },
        },
      },
    },
  },
  oxc: {},
  // Preserve each Start package's declared dependencies when Nitro rebundles SSR.
  ssr: { noExternal: [/^@tanstack\//] },
}));
