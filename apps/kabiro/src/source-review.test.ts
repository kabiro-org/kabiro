import { expect, test } from "bun:test";
import { forgejoSsoURL, sourceReviewURL } from "./source-review";

test("source review opens the exact Forgejo pull request's changed files", () => {
  expect(sourceReviewURL("http://127.0.0.1:33030/owned/project/pulls/7")).toBe(
    "http://127.0.0.1:33030/owned/project/pulls/7/files",
  );
  expect(
    sourceReviewURL("https://forge.example/prefix/owned/project/pulls/12/?tab=conversation#latest"),
  ).toBe("https://forge.example/prefix/owned/project/pulls/12/files");
  for (const value of [
    undefined,
    "",
    "javascript:alert(1)",
    "https://secret@forge.example/a/b/pulls/1",
    "https://forge.example/a/b",
    "https://forge.example/a/b/pulls/0",
  ])
    expect(sourceReviewURL(value)).toBeUndefined();
});

test("forgejoSsoURL wraps Forgejo links with Factory OIDC sign-in redirect", () => {
  expect(forgejoSsoURL("https://git.kabiro.local/org/repo/pulls/2/files")).toBe(
    "https://git.kabiro.local/user/oauth2/Factory?redirect_to=%2Forg%2Frepo%2Fpulls%2F2%2Ffiles",
  );
  expect(forgejoSsoURL("https://git.kabiro.local/org/repo/actions/runs/5?job=1")).toBe(
    "https://git.kabiro.local/user/oauth2/Factory?redirect_to=%2Forg%2Frepo%2Factions%2Fruns%2F5%3Fjob%3D1",
  );
  expect(
    forgejoSsoURL("https://git.kabiro.local/user/oauth2/Factory?redirect_to=%2Forg%2Frepo"),
  ).toBe("https://git.kabiro.local/user/oauth2/Factory?redirect_to=%2Forg%2Frepo");
  expect(forgejoSsoURL("javascript:alert(1)")).toBeUndefined();
});
