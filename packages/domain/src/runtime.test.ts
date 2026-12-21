import { expect, test } from "bun:test";
import * as RT from "./runtime";

test("substrateRepositoryCloneURL and substrateKabiroURL enforce TLS origin pinning", () => {
  const b = {
    connectorURL: "https://kabiro.example/internal/runtime-ready",
    egressHosts: ["git.example"],
  };
  const [int, tls] = [
    "http://forgejo.cluster.svc:3000/team/project.git",
    "https://git.example/team/project.git",
  ];
  const env = {
    KABIRO_FORGEJO_API_URL: "http://forgejo.cluster.svc:3000/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
  };
  expect([
    RT.substrateRepositoryCloneURL(int, b, env),
    RT.substrateRepositoryCloneURL(tls, b, env),
  ]).toEqual([tls, tls]);

  for (const r of "https://unrelated.example/team/project.git https://user:s@git.example/team/project.git https://git.example/team/project.git?t=s https://git.example//other/project.git https://git.example/team%2Fother/project.git file:///team/project.git".split(
    " ",
  ))
    expect(() => RT.substrateRepositoryCloneURL(r, b, env)).toThrow("Native Git repository");
  for (const o of "http://git.example https://git.example:8443 https://git.example/path https://user:s@git.example https://not-admitted.example".split(
    " ",
  ))
    expect(() =>
      RT.substrateRepositoryCloneURL(int, b, { ...env, KABIRO_FORGEJO_PUBLIC_URL: o }),
    ).toThrow("admitted Forge TLS origin");
  expect(() => RT.substrateRepositoryCloneURL(tls, { ...b, egressHosts: [] }, env)).toThrow(
    "admitted Forge TLS origin",
  );
  expect(() =>
    RT.substrateRepositoryCloneURL(int, b, { KABIRO_FORGEJO_API_URL: env.KABIRO_FORGEJO_API_URL }),
  ).toThrow("configured Forge HTTPS origin");

  const actorEnv = {
    KABIRO_FORGEJO_API_URL: "http://kabiro-forgejo.kabiro-local.svc:3000/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.kabiro.localhost",
    KABIRO_FORGEJO_ACTOR_URL: "https://kabiro-git-edge.kabiro-local.svc.cluster.local",
  };
  expect(
    RT.substrateRepositoryCloneURL(
      "http://kabiro-forgejo.kabiro-local.svc:3000/team/demo.git",
      {
        connectorURL: "https://kabiro-edge.kabiro-local.svc.cluster.local/internal/runtime-ready",
        egressHosts: ["kabiro-git-edge.kabiro-local.svc.cluster.local"],
      },
      actorEnv,
    ),
  ).toBe("https://kabiro-git-edge.kabiro-local.svc.cluster.local/team/demo.git");
  expect(() =>
    RT.substrateRepositoryCloneURL(
      "https://git.kabiro.localhost/team/demo.git",
      {
        connectorURL: "https://kabiro.localhost/internal/runtime-ready",
        egressHosts: ["git.kabiro.localhost"],
      },
      { ...actorEnv, KABIRO_FORGEJO_ACTOR_URL: undefined },
    ),
  ).toThrow("admitted Forge TLS origin");

  expect(
    RT.substrateKabiroURL("/internal/model/attempt/v1", {
      connectorURL: "https://frozen.example:8443/internal/runtime-ready",
    }),
  ).toBe("https://frozen.example:8443/internal/model/attempt/v1");
  for (const connectorURL of "http://k.example/internal/runtime-ready ws://k.example/internal/runtime-ready wss://k.example/internal/runtime-connect https://u:s@k.example/internal/runtime-ready https://k.example/other".split(
    " ",
  ))
    expect(() => RT.substrateKabiroURL("/internal/model/attempt/v1", { connectorURL })).toThrow();
  for (const p of "https://o.example/internal/model/attempt/v1 /internal/../out /out /internal/model?t=s".split(
    " ",
  ))
    expect(() => RT.substrateKabiroURL(p, b)).toThrow();
});

test("runtimeIdentity and domain-separated HMAC capability tokens", () => {
  const [pid, sec, att] = ["20e65e28-8bad-4c05-a063-3b629808d549", "kabiro-secret", "attempt-id"];
  expect(RT.runtimeIdentity(pid, 3)).toEqual(RT.runtimeIdentity(pid, 3));
  expect(RT.runtimeIdentity(pid, 3).attemptID).not.toBe(RT.runtimeIdentity(pid, 4).attemptID);
  const tokens = [
    RT.runtimeConnectorToken(sec, att, 2),
    RT.runtimeModelToken(sec, att, 2),
    RT.runtimeBuildBrowserToken(sec, att, 2),
    RT.runtimeProjectEntryToken(sec, pid, "work"),
    RT.runtimeProjectEntryToken(sec, pid, "database"),
  ];
  expect(new Set(tokens).size).toBe(5);
  expect(() => RT.runtimeProjectEntryToken("", pid, "work")).toThrow("secret");
  expect(() => RT.runtimeProjectEntryToken(sec, "BAD_PROJECT", "work")).toThrow("Project");
  expect(() => RT.runtimeProjectEntryToken(sec, pid, "BAD_CONTAINER")).toThrow("container");
});
