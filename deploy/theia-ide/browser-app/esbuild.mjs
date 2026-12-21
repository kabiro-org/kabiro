// Maintained Theia build configuration. Generated options remain upstream-owned.
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import esbuild from 'esbuild';
import { browserOptions, compression } from './gen-esbuild.browser.mjs';

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);
const COMPRESSIBLE = new Set(['.js', '.css', '.wasm', '.svg', '.map', '.ttf', '.eot', '.woff', '.woff2', '.json']);
const TEXT = new Set(['.js', '.css', '.svg', '.map', '.json']);
const KEEP = new Set(['index.html', 'extensions.json']);

const eagerStartupImportsPlugin = (workerFile) => {
    const target = path.resolve('src-gen/frontend/index.js');
    return {
        name: 'kabiro-eager-startup-imports',
        setup(build) {
            build.onLoad({ filter: /src-gen[\\/]frontend[\\/]index\.js$/ }, async (args) => {
                if (path.resolve(args.path) !== target) return undefined;
                let source = await fs.readFile(args.path, 'utf8');
                source = source.replace(/\bimport\((['"][^'"]+['"])\)/g, 'Promise.resolve(require($1))');
                if (workerFile) {
                    source = source.replace(/(['"])\.\/editor\.worker\.js\1/g, `$1./${workerFile}$1`);
                }
                return { contents: source, loader: 'js' };
            });
        },
    };
};

// Kabiro disables the local browser OPFS filesystem in kabiro-ide-frontend-module.ts;
// stub opfs-worker so its ~109 KB worker code is not shipped in the main IDE bundle.
const stubOpfsWorkerPlugin = () => ({
    name: 'kabiro-stub-opfs-worker',
    setup(build) {
        build.onResolve({ filter: /^opfs-worker$/ }, () => ({ path: 'opfs-worker', namespace: 'kabiro-stub' }));
        build.onLoad({ filter: /.*/, namespace: 'kabiro-stub' }, () => ({
            contents: 'export class OPFSFileSystem {} export const WatchEventType = {};',
            loader: 'js',
        }));
    },
});

async function updateIndexHtml(outdir, outputs) {
    const indexPath = path.join(outdir, 'index.html');
    const html = await fs.readFile(indexPath, 'utf8').catch(() => null);
    if (!html) return;
    const entries = Object.entries(outputs ?? {});
    const js = entries.find(([f]) => /^bundle(?:-[A-Z0-9]{8})?\.js$/i.test(path.basename(f)));
    const css = entries.find(([f]) => /^bundle(?:-[A-Z0-9]{8})?\.css$/i.test(path.basename(f)));
    const preloads = (js?.[1].imports ?? [])
        .filter((imp) => imp.kind === 'import-statement' && !imp.external)
        .map((imp) => `  <link rel="modulepreload" href="./${path.basename(imp.path)}">`)
        .join('\n');
    let updated = html
        .replace(/<link\s+rel="stylesheet"\s+href="\.\/bundle(?:-[A-Z0-9]{8})?\.css"/i, `<link rel="stylesheet" href="./${css ? path.basename(css[0]) : 'bundle.css'}"`)
        .replace(/<script\s+type="(?:text\/javascript|module)"\s+src="\.\/bundle(?:-[A-Z0-9]{8})?\.js"/i, `<script type="module" src="./${js ? path.basename(js[0]) : 'bundle.js'}"`);
    if (preloads) {
        updated = updated.replace(/\s*<link rel="modulepreload" href="\.\/[^"]+">/g, '').replace(/<\/head>/, `${preloads}\n</head>`);
    }
    if (updated !== html) await fs.writeFile(indexPath, updated, 'utf8');
}

async function compressAssets(outdir) {
    const entries = await fs.readdir(outdir, { recursive: true });
    const files = entries.filter((e) => COMPRESSIBLE.has(path.extname(e))).map((e) => path.join(outdir, e));
    let i = 0;
    await Promise.all(
        Array.from({ length: Math.min(8, files.length) }, async () => {
            while (i < files.length) {
                const file = files[i++];
                const data = await fs.readFile(file);
                const mode = TEXT.has(path.extname(file)) ? zlib.constants.BROTLI_MODE_TEXT : zlib.constants.BROTLI_MODE_GENERIC;
                const [gz, br] = await Promise.all([
                    gzip(data, { level: 9 }),
                    brotli(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_MODE]: mode, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } }),
                ]);
                await Promise.all([
                    gz.length <= data.length * 0.9 ? fs.writeFile(`${file}.gz`, gz) : fs.rm(`${file}.gz`, { force: true }),
                    br.length <= data.length * 0.9 ? fs.writeFile(`${file}.br`, br) : fs.rm(`${file}.br`, { force: true }),
                ]);
            }
        }),
    );
}

const outdir = browserOptions.outdir ?? 'lib/frontend';
const basePlugins = (browserOptions.plugins ?? []).filter((p) => p?.name !== 'theia-compress-assets');
const loader = { ...browserOptions.loader, '.ttf': 'file', '.eot': 'file', '.svg': 'file', '.woff': 'file', '.woff2': 'file', '.wasm': 'file' };
const { bundle: mainEntry, 'secondary-window': _unusedSecondary, ...auxEntries } = browserOptions.entryPoints;

const stale = await fs.readdir(outdir, { withFileTypes: true }).catch(() => []);
await Promise.all(
    stale
        .filter((e) => e.isFile() && !KEEP.has(e.name) && (COMPRESSIBLE.has(path.extname(e.name)) || e.name.endsWith('.gz') || e.name.endsWith('.br')))
        .map((e) => fs.rm(path.join(outdir, e.name), { force: true })),
);

const auxResult = await esbuild.build({
    ...browserOptions,
    entryPoints: auxEntries,
    metafile: true,
    entryNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    publicPath: './',
    loader,
    plugins: basePlugins,
});
const workerEntry = Object.keys(auxResult.metafile?.outputs ?? {}).find((f) =>
    /^editor\.worker(?:-[A-Z0-9]{8})?\.js$/i.test(path.basename(f)),
);

const mainResult = await esbuild.build({
    ...browserOptions,
    entryPoints: { bundle: mainEntry },
    format: 'esm',
    splitting: true,
    metafile: true,
    entryNames: '[name]-[hash]',
    chunkNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    publicPath: './',
    loader,
    plugins: [
        eagerStartupImportsPlugin(workerEntry ? path.basename(workerEntry) : undefined),
        stubOpfsWorkerPlugin(),
        ...basePlugins.filter((p) => p?.name !== 'plugin:copy'),
    ],
});
await updateIndexHtml(outdir, mainResult.metafile?.outputs);

if (compression) await compressAssets(outdir);
