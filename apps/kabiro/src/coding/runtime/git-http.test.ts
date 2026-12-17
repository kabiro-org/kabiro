import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  forgeBinding,
  forgeRepositoryBindingMatrix,
  useForgeBindingEnvironment,
} from "../../../../../test/fixtures/forge-repository-binding";
import {
  prepareRuntimeRepository,
  resolveRepositoryRevision,
  runtimeSourceCapability,
  serveRuntimeRepository,
  validRuntimeSourceCapability,
} from "./git-http";

const repositories: string[] = [];
afterEach(async () => {
  await Promise.all(repositories.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});

async function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>) {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function git(repo: string, ...args: string[]) {
  const proc = Bun.spawn(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(err);
  return out.trim();
}

describe("runtime Git HTTP and repository bindings", () => {
  test("rejects malformed bindings before native calls and streams authenticated Forge reads", async () => {
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        requests.push(path);
        expect(req.headers.get("authorization")).toBe(
          path.includes("/branches/")
            ? "Bearer owned-binding-test-token"
            : `Basic ${Buffer.from("kabiro:owned-binding-test-token").toString("base64")}`,
        );
        return path.includes("/branches/")
          ? Response.json({ name: "main", commit: { id: "a".repeat(40) } })
          : new Response("owned-git");
      },
    });
    const binding = { ...forgeBinding, apiURL: `${server.url}api/v1/` };
    const restore = useForgeBindingEnvironment(binding);
    const { accepted, malformed } = forgeRepositoryBindingMatrix(binding);
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("Malformed binding cannot spawn a native command");
    });
    try {
      const req = new Request("https://kabiro.test/source/info/refs?service=git-upload-pack");
      for (const { url, repository } of accepted) {
        expect(await resolveRepositoryRevision(url, "main")).toBe("a".repeat(40));
        expect(await (await serveRuntimeRepository(req, url, "/source")).text()).toBe("owned-git");
        expect(await prepareRuntimeRepository("owned-binding-attempt", url, "a".repeat(40))).toBe(
          url,
        );
        expect(requests.slice(-2)).toEqual([
          `/api/v1/repos/owned/${repository.name}/branches/main`,
          `/owned/${repository.name}.git/info/refs`,
        ]);
      }
      const before = requests.length;
      for (const url of malformed.filter((u) => !u.startsWith("file://"))) {
        await expect(resolveRepositoryRevision(url, "main")).rejects.toThrow();
        await expect(serveRuntimeRepository(req, url, "/source")).rejects.toThrow();
        await expect(
          prepareRuntimeRepository("owned-binding-attempt", url, "a".repeat(40)),
        ).rejects.toThrow();
        expect(requests).toHaveLength(before);
        expect(spawn).not.toHaveBeenCalled();
      }
    } finally {
      spawn.mockRestore();
      restore();
      await server.stop(true);
    }
  });

  test("public Forge source, private reads, write rejection, headers, and injected forgeConfig", async () => {
    const requests: string[] = [];
    const seen = {
      auth: [] as Array<string | null>,
      encoding: [] as Array<string | null>,
      proto: [] as Array<string | null>,
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        requests.push(path);
        seen.auth.push(req.headers.get("authorization"));
        seen.encoding.push(req.headers.get("content-encoding"));
        seen.proto.push(req.headers.get("git-protocol"));
        if (path.includes("/branches/"))
          return Response.json({ name: "main", commit: { id: "a".repeat(40) } });
        return new Response("owned-private-git", {
          headers: {
            "content-type": "application/x-git-upload-pack-advertisement",
            "set-cookie": "must-not-forward=1",
          },
        });
      },
    });
    try {
      await withEnv(
        {
          KABIRO_FORGEJO_API_URL: `${server.url}api/v1/`,
          KABIRO_FORGEJO_PUBLIC_URL: "https://git.owned-kabiro.invalid",
          KABIRO_FORGEJO_OWNER: "owned",
          KABIRO_FORGEJO_TOKEN: "controlled-owned-token",
        },
        async () => {
          const url = "https://git.owned-kabiro.invalid/owned/source.git";
          expect(await resolveRepositoryRevision(url, "main")).toBe("a".repeat(40));
          const readReq = new Request(
            "https://kabiro.test/source/info/refs?service=git-upload-pack",
          );
          const res = await serveRuntimeRepository(readReq, url, "/source");
          expect(await res.text()).toBe("owned-private-git");
          expect(res.headers.get("set-cookie")).toBeNull();
          expect(seen.auth.slice(0, 2)).toEqual([
            "Bearer controlled-owned-token",
            `Basic ${Buffer.from("kabiro:controlled-owned-token").toString("base64")}`,
          ]);
          expect(requests).toEqual([
            "/api/v1/repos/owned/source/branches/main",
            "/owned/source.git/info/refs",
          ]);

          // Rejects writes and foreign URLs.
          expect(
            (
              await serveRuntimeRepository(
                new Request("https://kabiro.test/source/git-receive-pack", { method: "POST" }),
                url,
                "/source",
              )
            ).status,
          ).toBe(403);
          for (const bad of [
            "https://unrelated.invalid/owned/source.git",
            "https://user:password@git.owned-kabiro.invalid/owned/source.git",
            "https://git.owned-kabiro.invalid/owned/source.git?token=not-allowed",
            "https://git.owned-kabiro.invalid/owned/source.git#fragment",
            "https://git.owned-kabiro.invalid/other/source.git",
            "https://git.owned-kabiro.invalid/owned/nested/source.git",
          ])
            await expect(resolveRepositoryRevision(bad, "main")).rejects.toThrow(
              "outside the configured forge",
            );
          await expect(
            serveRuntimeRepository(readReq, `${server.url}other/private.git`, "/source"),
          ).rejects.toThrow("outside the configured forge");
          expect(requests).toHaveLength(2);

          // Preserves gzip & git-protocol on upload-pack.
          await serveRuntimeRepository(
            new Request("https://kabiro.test/source/git-upload-pack", {
              method: "POST",
              body: Bun.gzipSync("git request"),
              headers: {
                "content-type": "application/x-git-upload-pack-request",
                "content-encoding": "gzip",
                "git-protocol": "version=2",
              },
            }),
            `${server.url}owned/private.git`,
            "/source",
          );
          expect(seen.encoding.at(-1)).toBe("gzip");
          expect(seen.proto.at(-1)).toBe("version=2");
        },
      );

      // Injected forgeConfig works with no KABIRO_FORGEJO_* env vars.
      await withEnv(
        {
          KABIRO_FORGEJO_API_URL: undefined,
          KABIRO_FORGEJO_PUBLIC_URL: undefined,
          KABIRO_FORGEJO_OWNER: undefined,
          KABIRO_FORGEJO_TOKEN: undefined,
        },
        async () => {
          const forgeConfig = {
            apiURL: `${server.url}api/v1/`,
            publicURL: "https://git.injected.invalid",
            owner: "owned",
            token: "injected-token",
          };
          const url = "https://git.injected.invalid/owned/source.git";
          expect(await resolveRepositoryRevision(url, "main", forgeConfig)).toBe("a".repeat(40));
          expect(
            await prepareRuntimeRepository("injected-attempt", url, "a".repeat(40), forgeConfig),
          ).toBe(url);
          const res = await serveRuntimeRepository(
            new Request("https://kabiro.test/source/info/refs?service=git-upload-pack"),
            url,
            "/source",
            { forgeConfig },
          );
          expect(await res.text()).toBe("owned-private-git");
        },
      );
    } finally {
      await server.stop(true);
    }
  });

  test("attempt-bound source capability and file:// branch revision resolution", async () => {
    const cap = runtimeSourceCapability("attempt-one");
    expect(validRuntimeSourceCapability("attempt-one", cap)).toBe(true);
    expect(validRuntimeSourceCapability("attempt-two", cap)).toBe(false);
    expect(validRuntimeSourceCapability("attempt-one", "0".repeat(64))).toBe(false);

    const repo = resolve(`/tmp/kabiro-git-http-${crypto.randomUUID()}`);
    repositories.push(repo);
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main");
    const commit = async (content: string, msg: string) => {
      await writeFile(resolve(repo, "fixture.txt"), content);
      await git(repo, "add", ".");
      await git(
        repo,
        "-c",
        "user.name=Kabiro",
        "-c",
        "user.email=kabiro@example.invalid",
        "commit",
        "-m",
        msg,
      );
    };
    await commit("one\n", "one");
    const first = await resolveRepositoryRevision(`file://${repo}`, "main");
    expect(first).toBe(await git(repo, "rev-parse", "HEAD"));
    await commit("two\n", "two");
    expect(await resolveRepositoryRevision(`file://${repo}`, "main")).not.toBe(first);
  });
});
