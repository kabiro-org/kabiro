import { expect, test } from "bun:test";
import * as RT from "./runtime";

test("actor URL helpers resolve configured Kabiro callback and Forge clone origins", () => {
  expect(
    RT.substrateKabiroURL("/internal/model/attempt/v1", {
      connectorURL: "https://kabiro.example:8443/internal/runtime-ready",
    }),
  ).toBe("https://kabiro.example:8443/internal/model/attempt/v1");
  expect(() => RT.substrateKabiroURL("/internal/model/attempt/v1", {})).toThrow();

  expect(
    RT.substrateRepositoryCloneURL("http://forgejo.cluster.svc:3000/team/project.git", undefined, {
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
    }),
  ).toBe("https://git.example/team/project.git");
  expect(
    RT.substrateRepositoryCloneURL("http://forgejo.cluster.svc:3000/team/demo.git", undefined, {
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.kabiro.localhost",
      KABIRO_FORGEJO_ACTOR_URL: "https://kabiro-git-edge.kabiro-local.svc.cluster.local",
    }),
  ).toBe("https://kabiro-git-edge.kabiro-local.svc.cluster.local/team/demo.git");
});

test("runtimeIdentity and domain-separated HMAC capability tokens", () => {
  const [pid, sec, att] = ["20e65e28-8bad-4c05-a063-3b629808d549", "kabiro-secret", "attempt-id"];
  expect(RT.runtimeIdentity(pid)).toEqual(RT.runtimeIdentity(pid, 1));
  expect(RT.runtimeIdentity(pid, 3).attemptID).not.toBe(RT.runtimeIdentity(pid, 4).attemptID);
  const tokens = [
    RT.runtimeConnectorToken(sec, att),
    RT.runtimeModelToken(sec, att),
    RT.runtimeBuildBrowserToken(sec, att),
    RT.runtimeProjectEntryToken(sec, pid, "work"),
    RT.runtimeProjectEntryToken(sec, pid, "database"),
  ];
  expect(new Set(tokens).size).toBe(5);
  expect(() => RT.runtimeProjectEntryToken("", pid, "work")).toThrow("secret");
  expect(() => RT.runtimeProjectEntryToken(sec, "BAD_PROJECT", "work")).toThrow("Project");
  expect(() => RT.runtimeProjectEntryToken(sec, pid, "BAD_CONTAINER")).toThrow("container");
});
