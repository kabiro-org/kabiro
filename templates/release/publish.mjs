// Copy to .kabiro/publish.mjs and adapt its build. Never print credentials or trace shell.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  KABIRO_RELEASE_VERSION: version,
  KABIRO_RELEASE_REGISTRY: registry,
  KABIRO_RELEASE_CREDENTIAL_URL: credUrl,
  KABIRO_RELEASE_CREDENTIAL_TOKEN: credToken,
  KABIRO_RELEASE_REGISTRY_URL: root,
} = process.env;
const owner = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "") || !registry || !/^[a-z0-9-]+$/.test(owner ?? ""))
  throw new Error("An admitted Kabiro publication is required");

const dir = mkdtempSync(join(tmpdir(), "kabiro-publish-"));
process.env.DOCKER_CONFIG = join(dir, "docker");
process.env.HELM_REGISTRY_CONFIG = join(dir, "helm-registry.json");

const run = (cmd, args, input) => {
  const res = spawnSync(cmd, args, {
    stdio: input ? ["pipe", "inherit", "inherit"] : "inherit",
    input,
    env: process.env,
  });
  if (res.error || res.status !== 0) throw new Error(`${cmd} failed`);
};
const fetchOk = async (url, init, msg) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(msg);
  return res;
};

try {
  const credRes = await fetchOk(
    credUrl,
    { method: "POST", headers: { authorization: `Bearer ${credToken}` } },
    "Publication authority was not confirmed",
  );
  const cred = await credRes.json();
  const login = [registry, "--username", cred.username, "--password-stdin"];
  run("docker", ["login", ...login], `${cred.token}\n`);
  run("helm", ["registry", "login", ...login], `${cred.token}\n`);

  const image = `${registry}/${owner}/web`;
  run("docker", ["build", "--tag", `${image}:${version}`, "."]);
  run("docker", ["push", `${image}:${version}`]);

  const basic = Buffer.from(`${cred.username}:${cred.token}`).toString("base64");
  const scope = encodeURIComponent(`repository:${owner}/web:pull`);
  const authRes = await fetchOk(
    `${root}/v2/token?service=container_registry&scope=${scope}`,
    { headers: { authorization: `Basic ${basic}` } },
    "Registry readback authentication failed",
  );
  const { token } = await authRes.json();
  const accept =
    "application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json";
  const manifest = await fetchOk(
    `${root}/v2/${owner}/web/manifests/${version}`,
    { headers: { authorization: `Bearer ${token}`, accept } },
    "Image digest was not confirmed",
  );
  const digest = manifest.headers.get("docker-content-digest");
  await manifest.body?.cancel();
  if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? ""))
    throw new Error("Image digest was not confirmed");

  const chart = join(dir, "app");
  cpSync("deploy/chart", chart, { recursive: true });
  const valuesPath = join(chart, "values.yaml");
  const values = JSON.parse(readFileSync(valuesPath, "utf8"));
  values.image = { repository: image, digest };
  writeFileSync(valuesPath, JSON.stringify(values), { mode: 0o600 });
  run("helm", ["lint", chart]);
  run("helm", ["template", "release-check", chart]);
  run("helm", [
    "package",
    chart,
    "--version",
    version,
    "--app-version",
    version,
    "--destination",
    dir,
  ]);
  run("helm", ["push", join(dir, `app-${version}.tgz`), `oci://${registry}/${owner}`]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
