// Maintained Theia build configuration. Generated options remain upstream-owned.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import esbuild from 'esbuild';
import { browserOptions, compression, watch } from './gen-esbuild.browser.mjs';
import { nodeOptions } from './gen-esbuild.node.mjs';

const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);

const COMPRESSIBLE_EXTENSIONS = new Set([
    '.js',
    '.css',
    '.wasm',
    '.svg',
    '.map',
    '.ttf',
    '.eot',
    '.woff',
    '.woff2',
    '.json',
]);
const TEXT_EXTENSIONS = new Set(['.js', '.css', '.svg', '.map', '.json']);
const CLEANABLE_EXTENSIONS = new Set([
    ...COMPRESSIBLE_EXTENSIONS,
    '.gz',
    '.br',
]);
const MIN_COMPRESSION_RATIO = 0.9;

/**
 * Keep Theia's generated startup modules inside `bundle.js` (avoiding a 25-step
 * sequential import waterfall) while preserving post-config lazy evaluation and
 * allowing real dynamic `import(...)` calls in extensions (grammars, xterm, wasm)
 * to split into on-demand ESM chunks.
 */
function eagerStartupImportsPlugin() {
    const target = path.resolve('src-gen/frontend/index.js');
    return {
        name: 'kabiro-eager-startup-imports',
        setup(build) {
            build.onLoad({ filter: /src-gen[\\/]frontend[\\/]index\.js$/ }, async (args) => {
                if (path.resolve(args.path) !== target) return undefined;
                const source = await fs.readFile(args.path, 'utf8');
                const rewritten = source.replace(
                    /\bimport\((['"][^'"]+['"])\)/g,
                    'Promise.resolve(require($1))',
                );
                return { contents: rewritten, loader: 'js' };
            });
        },
    };
}

/**
 * Ensure `lib/frontend/index.html` loads `bundle.js` as an ES module when code splitting is enabled
 * and preloads any static helper chunks imported by `bundle.js` to avoid an extra startup roundtrip.
 */
function moduleIndexHtmlPlugin(outdir) {
    return {
        name: 'kabiro-module-index-html',
        setup(build) {
            build.onEnd(async (result) => {
                if (result.errors.length > 0) return;
                const indexPath = path.join(outdir, 'index.html');
                try {
                    const html = await fs.readFile(indexPath, 'utf8');
                    const bundleOutput = Object.entries(result.metafile?.outputs ?? {}).find(
                        ([file]) => path.basename(file) === 'bundle.js',
                    );
                    const preloadLinks = (bundleOutput?.[1].imports ?? [])
                        .filter((imp) => imp.kind === 'import-statement' && !imp.external)
                        .map((imp) => `  <link rel="modulepreload" href="./${path.basename(imp.path)}">`)
                        .join('\n');
                    let updated = html.replace(
                        /<script\s+type="text\/javascript"\s+src="\.\/bundle\.js"/,
                        '<script type="module" src="./bundle.js"',
                    );
                    if (preloadLinks) {
                        updated = updated.replace(
                            /\s*<link rel="modulepreload" href="\.\/[^"]+">/g,
                            '',
                        );
                        updated = updated.replace(
                            /<\/head>/,
                            `${preloadLinks}\n</head>`,
                        );
                    }
                    if (updated !== html) {
                        await fs.writeFile(indexPath, updated, 'utf8');
                    }
                } catch {}
            });
        },
    };
}

async function cleanStaleFrontendAssets(outdir) {
    let entries;
    try {
        entries = await fs.readdir(outdir, { withFileTypes: true });
    } catch {
        return;
    }
    await Promise.all(
        entries.map(async (entry) => {
            if (!entry.isFile()) return;
            if (entry.name === 'index.html' || entry.name === 'secondary-window.html') return;
            const ext = path.extname(entry.name);
            if (!CLEANABLE_EXTENSIONS.has(ext)) return;
            await fs.rm(path.join(outdir, entry.name), { force: true });
        }),
    );
}

async function compressFrontendAssets(outdir, enabled) {
    const entries = await fs.readdir(outdir, { recursive: true });
    const files = entries
        .filter((entry) => COMPRESSIBLE_EXTENSIONS.has(path.extname(entry)))
        .map((entry) => path.join(outdir, entry));

    let index = 0;
    const workers = Math.max(1, Math.min(os.availableParallelism?.() ?? 4, 8, files.length));
    await Promise.all(
        Array.from({ length: workers }, async () => {
            while (index < files.length) {
                const filePath = files[index++];
                if (!enabled) {
                    await Promise.all([
                        fs.rm(`${filePath}.gz`, { force: true }),
                        fs.rm(`${filePath}.br`, { force: true }),
                    ]);
                    continue;
                }
                const contents = await fs.readFile(filePath);
                const ext = path.extname(filePath);
                const brotliMode = TEXT_EXTENSIONS.has(ext)
                    ? zlib.constants.BROTLI_MODE_TEXT
                    : zlib.constants.BROTLI_MODE_GENERIC;
                const [gz, br] = await Promise.all([
                    gzipAsync(contents, { level: 9 }),
                    brotliAsync(contents, {
                        params: {
                            [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
                            [zlib.constants.BROTLI_PARAM_MODE]: brotliMode,
                            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: contents.length,
                        },
                    }),
                ]);
                await Promise.all([
                    gz.length <= contents.length * MIN_COMPRESSION_RATIO
                        ? fs.writeFile(`${filePath}.gz`, gz)
                        : fs.rm(`${filePath}.gz`, { force: true }),
                    br.length <= contents.length * MIN_COMPRESSION_RATIO
                        ? fs.writeFile(`${filePath}.br`, br)
                        : fs.rm(`${filePath}.br`, { force: true }),
                ]);
            }
        }),
    );
}

function compressAssetsBrotliAndGzipPlugin(enabled) {
    return {
        name: 'kabiro-compress-assets',
        setup(build) {
            const { outdir } = build.initialOptions;
            if (!outdir) return;
            build.onEnd(async (result) => {
                if (result.errors.length > 0) return;
                await compressFrontendAssets(outdir, enabled);
            });
        },
    };
}

const outdir = browserOptions.outdir ?? 'lib/frontend';
const basePlugins = (browserOptions.plugins ?? []).filter(
    (plugin) => plugin?.name !== 'theia-compress-assets',
);
const fileLoaders = {
    ...browserOptions.loader,
    '.ttf': 'file',
    '.eot': 'file',
    '.svg': 'file',
    '.woff': 'file',
    '.woff2': 'file',
    '.wasm': 'file',
};

const { bundle: mainBundleEntry, ...auxiliaryEntries } = browserOptions.entryPoints;

/** @type {import('esbuild').BuildOptions} */
const mainBrowserOptions = {
    ...browserOptions,
    entryPoints: { bundle: mainBundleEntry },
    format: 'esm',
    splitting: true,
    metafile: true,
    chunkNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    publicPath: './',
    loader: fileLoaders,
    plugins: [
        eagerStartupImportsPlugin(),
        ...basePlugins.filter((plugin) => plugin?.name !== 'plugin:copy'),
        moduleIndexHtmlPlugin(outdir),
        ...(watch ? [compressAssetsBrotliAndGzipPlugin(compression)] : []),
    ],
};

/** @type {import('esbuild').BuildOptions} */
const auxBrowserOptions = {
    ...browserOptions,
    entryPoints: auxiliaryEntries,
    assetNames: '[name]-[hash]',
    publicPath: './',
    loader: fileLoaders,
    plugins: [
        ...basePlugins,
        ...(watch ? [compressAssetsBrotliAndGzipPlugin(compression)] : []),
    ],
};

const mainBrowserContext = await esbuild.context(mainBrowserOptions);
const auxBrowserContext = await esbuild.context(auxBrowserOptions);
const nodeContext = await esbuild.context(nodeOptions);

if (watch) {
    await Promise.all([
        mainBrowserContext.watch(),
        auxBrowserContext.watch(),
        nodeContext.watch(),
    ]);
} else {
    try {
        await cleanStaleFrontendAssets(outdir);
        await mainBrowserContext.rebuild();
        await mainBrowserContext.dispose();
        await auxBrowserContext.rebuild();
        await auxBrowserContext.dispose();
        await compressFrontendAssets(outdir, compression);
        await nodeContext.rebuild();
        await nodeContext.dispose();
    } catch (error) {
        console.error(error);
        process.exit(1);
    }
}
