import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import upstream from "../../upstream.json";

const image = `sha256:${"a".repeat(64)}`;

test("Starter package proof runs the recipe's non-root user and exact versions without network or a server", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-starter-image-proof-"));
  const calls = join(directory, "calls");
  const pgVersion = /postgres:([\d.]+)-/.exec(imagePins.postgres)?.[1];
  expect(pgVersion).toBeDefined();
  try {
    const commands = {
      docker: `#!/bin/bash
set -e
printf '%s\\n' "$*" >> "$OWNED_CALLS"
if [[ "$1" == image ]]; then printf '%s\\n' "$OWNED_PLATFORM"; exit 0; fi
if [[ "$1" == version ]]; then printf '%s\\n' "$OWNED_HOST_PLATFORM"; exit 0; fi
test "$1" = run; shift
while [[ "$#" -gt 0 && "$1" != "$OWNED_IMAGE" ]]; do
  if [[ "$1" == --env ]]; then export "$2"; shift; fi
  shift
done
test "$1" = "$OWNED_IMAGE"
shift; exec /bin/sh "$@"
`,
      id: `#!/bin/sh
set -e
case "$1:$2" in
  -u:postgres|-g:postgres) printf '999\\n' ;;
  -u:) printf '%s\\n' "$OWNED_UID" ;;
  -g:) printf '%s\\n' "$OWNED_GID" ;;
  *) exit 90 ;;
esac
`,
      node: `#!/bin/sh\nset -e\ntest "$1" = --version\nprintf 'v%s\\n' "$OWNED_NODE_VERSION"\n`,
      git: `#!/bin/sh\nset -e\ntest "$1" = --version\ntest "$OWNED_FAILURE" != git\nprintf 'git version 2.39.5\\n'\n`,
      postgres: `#!/bin/sh\nset -e\ntest "$1" = --version\ntest "$OWNED_FAILURE" != postgres\nprintf 'postgres (PostgreSQL) %s (Debian owned-fixture)\\n' "$OWNED_PG_VERSION"\n`,
    };
    for (const [name, content] of Object.entries(commands))
      await writeFile(join(directory, name), content, { mode: 0o700 });
    for (const role of ["starter-work", "starter-postgres"]) {
      for (const arch of ["arm64", "amd64"]) {
        for (const failure of [
          "",
          "host",
          "root",
          "uid",
          "gid",
          "version",
          role === "starter-work" ? "git" : "postgres",
        ]) {
          await writeFile(calls, "");
          const uid = role === "starter-work" ? "1000" : "999";
          const child = Bun.spawn(["bash", "scripts/runtime/starter-image-proof.sh", image, role], {
            env: {
              ...process.env,
              PATH: `${directory}:${process.env["PATH"]}`,
              OWNED_CALLS: calls,
              OWNED_IMAGE: image,
              OWNED_PLATFORM: `linux/${arch}`,
              OWNED_HOST_PLATFORM: failure === "host" ? "linux/riscv64" : `linux/${arch}`,
              OWNED_UID: failure === "root" ? "0" : failure === "uid" ? "1001" : uid,
              OWNED_GID: failure === "gid" ? "1001" : uid,
              OWNED_NODE_VERSION:
                failure === "version" ? "0.0.0" : upstream.nodeDevelopment.version,
              OWNED_PG_VERSION: failure === "version" ? "0.0" : pgVersion,
              OWNED_FAILURE: failure,
            },
            stdout: "pipe",
            stderr: "pipe",
          });
          const [code, output, error] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          expect(code, `${role}/${arch}/${failure}: ${error}`).toBe(failure ? 1 : 0);
          const observed = await readFile(calls, "utf8");
          if (failure === "host") expect(observed).not.toContain("run ");
          else {
            for (const flag of [
              "run --rm",
              "--pull=never",
              "--network=none",
              "--read-only",
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              "--cpus=1",
              "--memory=256m",
              `--entrypoint /bin/sh ${image} -ec`,
            ])
              expect(observed).toContain(flag);
            expect(observed).not.toMatch(/--user|--privileged|--volume\b|--mount|initdb|pg_ctl/);
          }
          if (failure) expect(output).toBe("");
          else
            expect(JSON.parse(output)).toEqual({
              starterImagePackages: true,
              role,
              platform: `linux/${arch}`,
              version: role === "starter-work" ? upstream.nodeDevelopment.version : pgVersion,
              nativeActorLifecycle: false,
            });
        }
      }
    }
    const syntax = Bun.spawn(["bash", "-n", "scripts/runtime/starter-image-proof.sh"], {
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await syntax.exited).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Starter package proof refuses mutable IDs, other roles and unsupported platforms before execution", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-starter-image-input-"));
  const calls = join(directory, "calls");
  try {
    await writeFile(
      join(directory, "docker"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$OWNED_CALLS"\ntest "$1" = image || exit 91\nprintf 'linux/riscv64\\n'\n`,
      { mode: 0o700 },
    );
    for (const [img, role, inspections] of [
      ["starter:latest", "starter-work", 0],
      [image, "browser-tools", 0],
      [image, "starter-work", 1],
    ] as const) {
      await writeFile(calls, "");
      const child = Bun.spawn(["bash", "scripts/runtime/starter-image-proof.sh", img, role], {
        env: { ...process.env, PATH: `${directory}:${process.env["PATH"]}`, OWNED_CALLS: calls },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, output] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code).toBe(1);
      expect(output).toBe("");
      const observed = (await readFile(calls, "utf8")).trim().split("\n").filter(Boolean);
      expect(observed, `${role}/${img}: ${observed.join("; ")}`).toHaveLength(inspections);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
