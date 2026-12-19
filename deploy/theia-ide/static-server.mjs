import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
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

const HASHED_ASSET_RE = /-[A-Z0-9]{8}\.[a-z0-9]+$/i;

function acceptsEncoding(header, target) {
  if (!header) return false;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    if (rawName?.trim().toLowerCase() !== target) continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k?.trim().toLowerCase() === "q" && v !== undefined) {
        const parsed = Number.parseFloat(v.trim());
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    return q > 0;
  }
  return false;
}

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
  const resolvedRoot = await realpath(path.resolve(rootDir));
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

    const hasCompressed = brotliFiles.has(normalized) || gzipFiles.has(normalized);
    const accept = String(req.headers["accept-encoding"] ?? "");
    let encoding = null;
    let filePath = candidate;
    if (brotliFiles.has(normalized) && acceptsEncoding(accept, "br")) {
      encoding = "br";
      filePath = `${candidate}.br`;
    } else if (gzipFiles.has(normalized) && acceptsEncoding(accept, "gzip")) {
      encoding = "gzip";
      filePath = `${candidate}.gz`;
    }

    let realFile;
    let info;
    try {
      realFile = await realpath(filePath);
      if (realFile !== resolvedRoot && !realFile.startsWith(`${resolvedRoot}${path.sep}`)) {
        res.writeHead(403).end();
        return;
      }
      info = await stat(realFile);
      if (!info.isFile()) {
        res.writeHead(404).end();
        return;
      }
    } catch {
      res.writeHead(404).end();
      return;
    }

    const ext = path.extname(normalized).toLowerCase();
    const isHashed = HASHED_ASSET_RE.test(normalized);
    const etag = `W/"${encoding ?? "id"}-${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
    const headers = {
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      "content-length": String(info.size),
      "cache-control": isHashed ? "public, max-age=31536000, immutable" : "no-cache",
      etag,
    };
    if (hasCompressed) headers.vary = "Accept-Encoding";
    if (encoding) headers["content-encoding"] = encoding;
    const ifNoneMatch = req.headers["if-none-match"];
    if (
      typeof ifNoneMatch === "string" &&
      ifNoneMatch.split(",").some((tag) => tag.trim() === etag)
    ) {
      const notModifiedHeaders = {
        "cache-control": headers["cache-control"],
        etag,
      };
      if (hasCompressed) notModifiedHeaders.vary = "Accept-Encoding";
      res.writeHead(304, notModifiedHeaders).end();
      return;
    }
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(realFile);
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
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write(`Invalid --port value: ${readArg("--port", "4400")}\n`);
    process.exit(1);
  }
  const rootDir = readArg(
    "--root",
    path.join(path.dirname(fileURLToPath(import.meta.url)), "lib", "frontend"),
  );
  const handler = await createStaticIdeHandler(rootDir);
  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  server.listen(port, host, () => {
    process.stdout.write(`Kabiro static IDE listening on http://${host}:${port}\n`);
  });
}
