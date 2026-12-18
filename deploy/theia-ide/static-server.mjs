import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".eot": "application/vnd.ms-fontobject",
};

const NO_CACHE_PATHS = new Set(["/index.html", "/extensions.json"]);

async function collectPrecompressed(rootDir, suffix) {
  const found = new Set();
  const walk = async (dir, prefix) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
      else if (entry.name.endsWith(suffix)) found.add(`/${rel.slice(0, -suffix.length)}`);
    }
  };
  await walk(rootDir, "");
  return found;
}

export async function createStaticIdeHandler(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const [brotliFiles, gzipFiles] = await Promise.all([
    collectPrecompressed(resolvedRoot, ".br"),
    collectPrecompressed(resolvedRoot, ".gz"),
  ]);

  return async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" }).end();
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (pathname === "/") pathname = "/index.html";
    const normalized = path.posix.normalize(pathname);
    if (
      !normalized.startsWith("/") ||
      normalized.includes("\0") ||
      normalized.split("/").includes("..")
    ) {
      res.writeHead(400).end();
      return;
    }
    const candidate = path.resolve(resolvedRoot, normalized.slice(1));
    if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
      res.writeHead(403).end();
      return;
    }

    const accept = String(req.headers["accept-encoding"] ?? "");
    let encoding = null;
    let filePath = candidate;
    if (/\bbr\b/i.test(accept) && brotliFiles.has(normalized)) {
      encoding = "br";
      filePath = `${candidate}.br`;
    } else if (/\bgzip\b/i.test(accept) && gzipFiles.has(normalized)) {
      encoding = "gzip";
      filePath = `${candidate}.gz`;
    }

    let info;
    try {
      info = await stat(filePath);
      if (!info.isFile()) {
        res.writeHead(404).end();
        return;
      }
    } catch {
      res.writeHead(404).end();
      return;
    }

    const ext = path.extname(normalized).toLowerCase();
    const headers = {
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      "content-length": String(info.size),
      "cache-control": NO_CACHE_PATHS.has(normalized)
        ? "no-cache"
        : "public, max-age=31536000, immutable",
    };
    if (encoding) {
      headers["content-encoding"] = encoding;
      headers.vary = "Accept-Encoding";
    }
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(filePath);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };
}

function readArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = readArg("--hostname", "0.0.0.0");
  const port = Number.parseInt(readArg("--port", "4400"), 10);
  const rootDir = readArg(
    "--root",
    path.join(path.dirname(fileURLToPath(import.meta.url)), "lib", "frontend"),
  );
  const handler = await createStaticIdeHandler(rootDir);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  server.listen(port, host, () => {
    process.stdout.write(`Kabiro static IDE listening on http://${host}:${port}\n`);
  });
}
