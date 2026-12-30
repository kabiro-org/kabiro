import { readFile, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";

if (process.env["KABIRO_SKIP_PRECOMPRESS"] === "1") {
  console.log("Skipping asset precompression (KABIRO_SKIP_PRECOMPRESS=1)");
  process.exit(0);
}

const [brotliAsync, gzipAsync] = [promisify(brotliCompress), promisify(gzip)];
const dir = resolve(kabiroBuildDirectory(), "client");
const files = (
  await Array.fromAsync(new Bun.Glob("**/*.{js,css,html,svg,json,webmanifest}").scan(dir))
)
  .filter((p) => !p.split("/").some((part) => part.startsWith(".")))
  .map((p) => resolve(dir, p));

let cursor = 0;
await Promise.all(
  Array.from(
    { length: Math.min(Math.max(2, Math.min(8, availableParallelism())), files.length) },
    async () => {
      for (let f = files[cursor++]; f; f = files[cursor++]) {
        const src = await readFile(f);
        if (src.byteLength < 1024) continue;
        const [br, gz] = await Promise.all([
          brotliAsync(src, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: 11,
              [constants.BROTLI_PARAM_LGWIN]: 24,
              [constants.BROTLI_PARAM_SIZE_HINT]: src.byteLength,
            },
          }),
          gzipAsync(src, { level: 9 }),
        ]);
        await Promise.all([
          br.byteLength < src.byteLength ? writeFile(`${f}.br`, br) : undefined,
          gz.byteLength < src.byteLength ? writeFile(`${f}.gz`, gz) : undefined,
        ]);
      }
    },
  ),
);
