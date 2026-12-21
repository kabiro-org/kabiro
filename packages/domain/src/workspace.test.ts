import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "./digests";
import * as W from "./workspace";

test("workspace identity separation, SSH username/config safety, and OpenSSH key fingerprinting", async () => {
  const [pid, u1, c1] = [
    "20e65e28-8bad-4c05-a063-3b629808d549",
    "01994a7d-0000-7000-8000-000000000001",
    "01994a7d-0000-7000-8000-000000000002",
  ];
  expect(personalWorkspaceIdentity(pid, u1)).not.toEqual(ticketWorkspaceIdentity(`${pid}:${u1}`));
  expect(personalWorkspaceIdentity(pid, u1)).not.toEqual(personalWorkspaceIdentity(pid, c1));

  const wid = "12345678-9abc-4def-8012-3456789abcde";
  expect([W.parseWorkspaceSSHUsername(`ws-${wid}`), W.parseWorkspaceSSHUsername("root")]).toEqual([
    wid,
    null,
  ]);
  expect(() => W.workspaceSSHHostAlias("not-a-uuid")).toThrow(/UUID/);
  const blk = W.workspaceSSHConfigBlock({
    host: "ssh.kabiro.example",
    port: 2222,
    workspaceID: wid,
  });
  expect(blk).toContain(`User ws-${wid}`);
  expect(blk).not.toMatch(/ProxyCommand|StrictHostKeyChecking no/);

  const dir = await mkdtemp(join(tmpdir(), "kabiro-ssh-key-unit-"));
  try {
    const kf = join(dir, "id_ed25519");
    await Bun.$`ssh-keygen -q -t ed25519 -N "" -C "dev@kabiro.test" -f ${kf}`.quiet();
    const pub = await readFile(`${kf}.pub`, "utf8");
    const fp =
      (await Bun.$`ssh-keygen -lf ${`${kf}.pub`} -E sha256`.text()).trim().split(/\s+/)[1] ?? "";
    const parsed = W.parseOpenSSHPublicKey(pub);
    expect([
      parsed.keyType,
      parsed.comment,
      await W.computeOpenSSHFingerprint(parsed.wireBytes),
    ]).toEqual(["ssh-ed25519", "dev@kabiro.test", fp]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  for (const k of [
    "",
    "ssh-ed25519 AAAA\nssh-ed25519 BBBB",
    "ssh-dss AAAAB3NzaC1kc3MAAACB",
    "ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAAA",
  ])
    expect(() => W.parseOpenSSHPublicKey(k)).toThrow();
});
