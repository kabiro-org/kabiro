import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vite";
import { kabiroFixtureStart } from "./start-plugins";
export default defineConfig({
  root: import.meta.dirname,
  plugins: [kabiroFixtureStart(`${import.meta.dirname}/attachments.html`), solid({ ssr: false })],
  build: {
    target: "esnext",
  },
});
