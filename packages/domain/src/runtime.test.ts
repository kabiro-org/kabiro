import { expect, test } from "bun:test";
import {
  hashConnectorToken,
  runtimeBuildBrowserToken,
  runtimeConnectorTokens,
  runtimeIdentity,
  runtimeModelToken,
  runtimeProjectEntryToken,
  runtimeProjectEntryTokenV2,
  runtimeProjectParentBootstrapToken,
  runtimePublicationToken,
  substrateKabiroURL,
  substrateRepositoryCloneURL,
} from "./runtime";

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
  const int = "http://forgejo.cluster.svc:3000/team/project.git";
  const tls = "https://git.example/team/project.git";
  const clone = (r: string, x: typeof b | null = b) => substrateRepositoryCloneURL(r, x);
  const env = {
    KABIRO_FORGEJO_API_URL: "http://forgejo.cluster.svc:3000/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
    KABIRO_INTERNAL_URL: "http://kabiro.cluster.svc:3000",
  };
  withEnv(env, () => {
    expect([clone(int), clone(tls)]).toEqual([tls, tls]);
    const badR = (
      "https://unrelated.example/team/project.git https://user:s@git.example/team/project.git " +
      "https://git.example/team/project.git?t=s https://git.example/team/project.git#f " +
      "https://git.example//other/project.git https://git.example/team/project.git/ " +
      "https://git.example/team%2Fother/project.git file:///team/project.git"
    ).split(" ");
    for (const r of badR) expect(() => clone(r)).toThrow("Native Git repository");
    const badO = (
      "http://git.example https://git.example:8443 https://git.example/path " +
      "https://user:s@git.example https://git.example?t=s https://not-admitted.example"
    ).split(" ");
    for (const o of badO) {
      process.env["KABIRO_FORGEJO_PUBLIC_URL"] = o;
      expect(() => clone(int)).toThrow("admitted Forge TLS origin");
    }
    process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.example";
    expect(() => clone(tls, { ...b, egressHosts: [] })).toThrow("admitted Forge TLS origin");
    expect(() => clone(tls, null)).toThrow();
    delete process.env["KABIRO_FORGEJO_PUBLIC_URL"];
    expect(() => clone(int)).toThrow("configured Forge HTTPS origin");
  });

  // Cluster-internal Actor Git URL overrides browser-facing *.localhost Forge URL
  withEnv(
    {
      KABIRO_FORGEJO_API_URL: "http://kabiro-forgejo.kabiro-local.svc:3000/api/v1/",
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.kabiro.localhost",
      KABIRO_FORGEJO_ACTOR_URL: "https://kabiro-git-edge.kabiro-local.svc.cluster.local",
    },
    () => {
      const actorBinding = {
        connectorURL: "wss://kabiro-edge.kabiro-local.svc.cluster.local/internal/runtime-connect",
        egressHosts: ["kabiro-git-edge.kabiro-local.svc.cluster.local"],
      };
      expect(
        substrateRepositoryCloneURL(
          "http://kabiro-forgejo.kabiro-local.svc:3000/team/demo.git",
          actorBinding,
        ),
      ).toBe("https://kabiro-git-edge.kabiro-local.svc.cluster.local/team/demo.git");
      expect(
        substrateRepositoryCloneURL("https://git.kabiro.localhost/team/demo.git", actorBinding),
      ).toBe("https://kabiro-git-edge.kabiro-local.svc.cluster.local/team/demo.git");
      // Direct .localhost Actor Git destinations are rejected (RFC 6761 loopback trap)
      delete process.env["KABIRO_FORGEJO_ACTOR_URL"];
      expect(() =>
        substrateRepositoryCloneURL("https://git.kabiro.localhost/team/demo.git", {
          connectorURL: "wss://kabiro.localhost/internal/runtime-connect",
          egressHosts: ["git.kabiro.localhost"],
        }),
      ).toThrow("admitted Forge TLS origin");
    },
  );

  const conn = "wss://frozen-kabiro.example/internal/runtime-connect";
  const kEnv = {
    KABIRO_INTERNAL_URL: "http://kabiro-internal.release.svc:3000",
    KABIRO_BASE_URL: "http://localhost:58000",
  };
  withEnv(kEnv, () => {
    const ps = (
      "/internal/model/attempt/v1 /internal/build-browser/attempt/turn " +
      "/internal/mcp/attempt/turn /internal/personal-git/command/capability"
    ).split(" ");
    for (const p of ps)
      expect(substrateKabiroURL(p, { connectorURL: conn })).toBe(
        `https://frozen-kabiro.example${p}`,
      );
    const pConn = "wss://frozen-kabiro.example:8443/internal/runtime-connect";
    expect(substrateKabiroURL("/internal/model/attempt/v1", { connectorURL: pConn })).toBe(
      "https://frozen-kabiro.example:8443/internal/model/attempt/v1",
    );
  });
  const mp = "/internal/model/attempt/v1";
  const badC = (
    "http://k.example/internal/runtime-connect https://k.example/internal/runtime-connect " +
    "ws://k.example/internal/runtime-connect wss://u:s@k.example/internal/runtime-connect " +
    "wss://k.example/internal/runtime-connect?k=s wss://k.example/internal/runtime-connect#f " +
    "wss://k.example/other"
  ).split(" ");
  for (const connectorURL of badC) expect(() => substrateKabiroURL(mp, { connectorURL })).toThrow();
  for (const x of [null, {}, { connectorURL: "" }])
    expect(() => substrateKabiroURL(mp, x)).toThrow();
  const badP = (
    "https://o.example/internal/model/attempt/v1 //o.example/internal/model/attempt/v1 " +
    "/internal/../../out /internal/../out /out /internal/model?t=s /internal/model#f"
  ).split(" ");
  for (const p of badP) expect(() => substrateKabiroURL(p, b)).toThrow();
});

test("runtimeIdentity and scoped capability tokens are deterministic, distinct, and validated", () => {
  const pid = "20e65e28-8bad-4c05-a063-3b629808d549";
  const id = runtimeIdentity(pid, 3);
  expect(id).toEqual(runtimeIdentity(pid, 3));
  expect(id).not.toEqual(runtimeIdentity(pid, 4));
  expect(id.attemptID).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(Object.keys(id)).toEqual(["attemptID"]);

  const dig = hashConnectorToken("short-lived-token");
  expect(dig).toMatch(/^[0-9a-f]{64}$/);
  expect(dig).not.toContain("short-lived-token");

  const [sec, att] = ["kabiro-secret", "attempt-id"];
  const conn = runtimeConnectorTokens(sec, att, 2);
  expect(conn).toEqual(runtimeConnectorTokens(sec, att, 2));
  expect(conn.parent).not.toBe(conn.child);
  expect(conn).not.toEqual(runtimeConnectorTokens(sec, att, 3));
  expect(conn).not.toEqual(runtimeConnectorTokens("other", att, 2));

  const mod = runtimeModelToken(sec, att, 2);
  expect(mod).toBe(runtimeModelToken(sec, att, 2));
  expect(mod).not.toBe(runtimeModelToken(sec, att, 3));
  expect(mod).not.toContain(sec);

  const br = runtimeBuildBrowserToken(sec, att, 2);
  expect(br).toBe(runtimeBuildBrowserToken(sec, att, 2));
  expect([
    runtimeBuildBrowserToken(sec, att, 3),
    runtimeBuildBrowserToken(sec, "other", 2),
    mod,
    ...Object.values(conn),
  ]).not.toContain(br);

  const entry = runtimeProjectEntryToken(sec, att, 2, "work");
  expect(entry).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(entry).toBe(runtimeProjectEntryToken(sec, att, 2, "work"));
  expect([
    runtimeProjectEntryToken("other", att, 2, "work"),
    runtimeProjectEntryToken(sec, "other", 2, "work"),
    runtimeProjectEntryToken(sec, att, 3, "work"),
    runtimeProjectEntryToken(sec, att, 2, "db"),
    ...Object.values(conn),
    mod,
    br,
    runtimePublicationToken(sec, att),
  ]).not.toContain(entry);
  const drv = runtimeConnectorTokens(entry, att, 2);
  expect([drv.parent === conn.parent, drv.child === conn.child]).toEqual([false, false]);
  expect(entry).not.toContain(sec);

  const badG = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY];
  for (const g of badG)
    expect(() => runtimeProjectEntryToken("s", "a", g, "work")).toThrow("Generation");
  const badC = ["", "Work", "0w", "-w", "w_o", "w:p", "w/c", "w\n", "a".repeat(64)];
  for (const c of badC) expect(() => runtimeProjectEntryToken("s", "a", 1, c)).toThrow("container");
  for (const c of ["a", "work-1", "work-", "a".repeat(63)])
    expect(runtimeProjectEntryToken("s", "a", 1, c)).toHaveLength(43);
  expect(() => runtimeProjectEntryToken("", "a", 1, "work")).toThrow("secret");

  // v2 project-scoped dynamic bootstrap & container entry tokens
  const pBoot = runtimeProjectParentBootstrapToken(sec, pid);
  const pWork = runtimeProjectEntryTokenV2(sec, pid, "work");
  const pDb = runtimeProjectEntryTokenV2(sec, pid, "database");
  expect(pBoot).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(pBoot).toBe(runtimeProjectParentBootstrapToken(sec, pid));
  expect(pWork).toBe(runtimeProjectEntryTokenV2(sec, pid, "work"));
  expect(new Set([pBoot, pWork, pDb, entry, conn.parent, conn.child]).size).toBe(6);
  expect(pBoot).not.toBe(runtimeProjectParentBootstrapToken(sec, "other-project"));
  expect(pWork).not.toBe(runtimeProjectEntryTokenV2(sec, "other-project", "work"));
  expect(() => runtimeProjectParentBootstrapToken("", pid)).toThrow("secret");
  expect(() => runtimeProjectParentBootstrapToken(sec, "BAD_PROJECT")).toThrow("Project");
  expect(() => runtimeProjectEntryTokenV2(sec, pid, "BAD_CONTAINER")).toThrow("container");
});
