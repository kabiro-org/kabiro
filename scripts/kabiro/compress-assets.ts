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

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const directory = resolve(kabiroBuildDirectory(), "client");
const files: string[] = [];
for await (const path of new Bun.Glob("**/*.{js,css,html,svg,json}").scan(directory)) {
  if (path.split("/").some((part) => part.startsWith("."))) continue;
  files.push(resolve(directory, path));
}

const concurrency = Math.max(2, Math.min(8, availableParallelism()));
let cursor = 0;

async function compressFile(file: string) {
  const source = await readFile(file);
  if (source.byteLength < 1024) return;
  const [br, gz] = await Promise.all([
    brotliAsync(source, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_LGWIN]: 24,
        [constants.BROTLI_PARAM_SIZE_HINT]: source.byteLength,
      },
    }),
    gzipAsync(source, { level: 9 }),
  ]);
  await Promise.all([
    br.byteLength < source.byteLength ? writeFile(`${file}.br`, br) : Promise.resolve(),
    gz.byteLength < source.byteLength ? writeFile(`${file}.gz`, gz) : Promise.resolve(),
  ]);
}

await Promise.all(
  Array.from({ length: Math.min(concurrency, files.length) }, async () => {
    while (cursor < files.length) {
      const next = files[cursor++];
      if (next) await compressFile(next);
    }
  }),
);
