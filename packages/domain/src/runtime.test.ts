import { expect, test } from "bun:test";
import * as RT from "./runtime";

const KEYS = [
  "KABIRO_FORGEJO_API_URL",
  "KABIRO_FORGEJO_PUBLIC_URL",
  "KABIRO_FORGEJO_ACTOR_URL",
  "KABIRO_INTERNAL_URL",
  "KABIRO_BASE_URL",
] as const;
function withEnv(vals: Record<string, string | undefined>, fn: () => void) {
  const prev = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(vals))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    fn();
  } finally {
    for (const k of KEYS)
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
  }
}

test("substrateRepositoryCloneURL and substrateKabiroURL enforce TLS bindings", () => {
  const b = {
    connectorURL: "wss://kabiro.example/internal/runtime-connect",
    egressHosts: ["git.example"],
  };
  const [int, tls] = [
    "http://forgejo.cluster.svc:3000/team/project.git",
    "https://git.example/team/project.git",
  ];
  withEnv(
    {
      KABIRO_FORGEJO_API_URL: "http://forgejo.cluster.svc:3000/api/v1/",
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
      KABIRO_INTERNAL_URL: "http://kabiro.cluster.svc:3000",
    },
    () => {
      expect([
        RT.substrateRepositoryCloneURL(int, b),
        RT.substrateRepositoryCloneURL(tls, b),
      ]).toEqual([tls, tls]);
      for (const r of "https://unrelated.example/team/project.git https://user:s@git.example/team/project.git https://git.example/team/project.git?t=s https://git.example/team/project.git#f https://git.example//other/project.git https://git.example/team%2Fother/project.git file:///team/project.git".split(
        " ",
      ))
        expect(() => RT.substrateRepositoryCloneURL(r, b)).toThrow("Native Git repository");
      for (const o of "http://git.example https://git.example:8443 https://git.example/path https://user:s@git.example https://not-admitted.example".split(
        " ",
      )) {
        process.env["KABIRO_FORGEJO_PUBLIC_URL"] = o;
        expect(() => RT.substrateRepositoryCloneURL(int, b)).toThrow("admitted Forge TLS origin");
      }
      process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.example";
      expect(() => RT.substrateRepositoryCloneURL(tls, { ...b, egressHosts: [] })).toThrow(
        "admitted Forge TLS origin",
      );
      delete process.env["KABIRO_FORGEJO_PUBLIC_URL"];
      expect(() => RT.substrateRepositoryCloneURL(int, b)).toThrow("configured Forge HTTPS origin");
    },
  );

  withEnv(
    {
      KABIRO_FORGEJO_API_URL: "http://kabiro-forgejo.kabiro-local.svc:3000/api/v1/",
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.kabiro.localhost",
      KABIRO_FORGEJO_ACTOR_URL: "https://kabiro-git-edge.kabiro-local.svc.cluster.local",
    },
    () => {
      const ab = {
        connectorURL: "wss://kabiro-edge.kabiro-local.svc.cluster.local/internal/runtime-connect",
        egressHosts: ["kabiro-git-edge.kabiro-local.svc.cluster.local"],
      };
      expect(
        RT.substrateRepositoryCloneURL(
          "http://kabiro-forgejo.kabiro-local.svc:3000/team/demo.git",
          ab,
        ),
      ).toBe("https://kabiro-git-edge.kabiro-local.svc.cluster.local/team/demo.git");
      delete process.env["KABIRO_FORGEJO_ACTOR_URL"];
      expect(() =>
        RT.substrateRepositoryCloneURL("https://git.kabiro.localhost/team/demo.git", {
          connectorURL: "wss://kabiro.localhost/internal/runtime-connect",
          egressHosts: ["git.kabiro.localhost"],
        }),
      ).toThrow("admitted Forge TLS origin");
    },
  );

  const conn = "wss://frozen-kabiro.example/internal/runtime-connect";
  for (const p of "/internal/model/attempt/v1 /internal/build-browser/attempt/turn /internal/mcp/attempt/turn /internal/personal-git/command/capability".split(
    " ",
  ))
    expect(RT.substrateKabiroURL(p, { connectorURL: conn })).toBe(
      `https://frozen-kabiro.example${p}`,
    );
  expect(
    RT.substrateKabiroURL("/internal/model/attempt/v1", {
      connectorURL: "wss://frozen-kabiro.example:8443/internal/runtime-connect",
    }),
  ).toBe("https://frozen-kabiro.example:8443/internal/model/attempt/v1");
  for (const connectorURL of "http://k.example/internal/runtime-connect ws://k.example/internal/runtime-connect wss://u:s@k.example/internal/runtime-connect wss://k.example/other".split(
    " ",
  ))
    expect(() => RT.substrateKabiroURL("/internal/model/attempt/v1", { connectorURL })).toThrow();
  for (const p of "https://o.example/internal/model/attempt/v1 /internal/../out /out /internal/model?t=s".split(
    " ",
  ))
    expect(() => RT.substrateKabiroURL(p, b)).toThrow();
});

test("runtimeIdentity and scoped capability tokens", () => {
  const [pid, sec, att] = ["20e65e28-8bad-4c05-a063-3b629808d549", "kabiro-secret", "attempt-id"];
  const id = RT.runtimeIdentity(pid, 3);
  expect([id, id.attemptID !== RT.runtimeIdentity(pid, 4).attemptID, Object.keys(id)]).toEqual([
    RT.runtimeIdentity(pid, 3),
    true,
    ["attemptID"],
  ]);
  expect(RT.hashConnectorToken("short-lived-token")).toMatch(/^[0-9a-f]{64}$/);
  const conn = RT.runtimeConnectorTokens(sec, att, 2);
  const mod = RT.runtimeModelToken(sec, att, 2);
  const br = RT.runtimeBuildBrowserToken(sec, att, 2);
  const pBoot = RT.runtimeProjectParentBootstrapToken(sec, pid);
  const pWork = RT.runtimeProjectEntryTokenV2(sec, pid, "work");
  const pDb = RT.runtimeProjectEntryTokenV2(sec, pid, "database");
  expect(new Set([conn.parent, conn.child, mod, br, pBoot, pWork, pDb]).size).toBe(7);
  expect(pBoot).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(() => RT.runtimeProjectParentBootstrapToken("", pid)).toThrow("secret");
  expect(() => RT.runtimeProjectParentBootstrapToken(sec, "BAD_PROJECT")).toThrow("Project");
  expect(() => RT.runtimeProjectEntryTokenV2(sec, pid, "BAD_CONTAINER")).toThrow("container");
});
