import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "./digests";
import * as W from "./workspace";

test("workspace identities, SSH helpers, and key fingerprint", async () => {
  const [pid, u1, c1] = [
    "20e65e28-8bad-4c05-a063-3b629808d549",
    "01994a7d-0000-7000-8000-000000000001",
    "01994a7d-0000-7000-8000-000000000002",
  ];
  const p = personalWorkspaceIdentity(pid, u1);
  expect([
    p,
    p.workspaceID !== personalWorkspaceIdentity(pid, c1).workspaceID,
    ticketWorkspaceIdentity(c1),
  ]).toEqual([personalWorkspaceIdentity(pid, u1), true, ticketWorkspaceIdentity(c1)]);
  expect(p).not.toEqual(ticketWorkspaceIdentity(`${pid}:${u1}`));

  const [wid, host] = ["12345678-9abc-4def-8012-3456789abcde", "ssh.kabiro.example"];
  expect([
    W.workspaceSSHHostAlias(wid.toUpperCase()),
    W.workspaceSSHUsername(wid.toUpperCase()),
    W.parseWorkspaceSSHUsername(`ws-${wid}`),
    W.parseWorkspaceSSHUsername(wid),
    W.parseWorkspaceSSHUsername("root"),
  ]).toEqual(["kabiro-123456789abc", `ws-${wid}`, wid, wid, null]);
  expect(() => W.workspaceSSHHostAlias("not-a-uuid")).toThrow(/UUID/);

  const cfg = (port: number) => ({ host, port, workspaceID: wid });
  const root = "/var/lib/kabiro/source/project";
  expect([
    W.workspaceSSHCommand(cfg(22)),
    W.workspaceSSHCommand(cfg(2222)),
    W.workspaceLocalIDEURL("vscode", cfg(2222)),
    W.workspaceLocalIDEURL("cursor", cfg(22)),
    W.workspaceLocalIDEURL("zed", cfg(2222)),
  ]).toEqual([
    `ssh ws-${wid}@${host}`,
    `ssh -p 2222 ws-${wid}@${host}`,
    `vscode://vscode-remote/ssh-remote+ws-${wid}@${host}:2222${root}`,
    `cursor://vscode-remote/ssh-remote+ws-${wid}@${host}${root}`,
    `zed://ssh/ws-${wid}@${host}:2222${root}`,
  ]);

  const blk = W.workspaceSSHConfigBlock(cfg(2222));
  for (const s of ["Host kabiro-123456789abc", `HostName ${host}`, `User ws-${wid}`, "Port 2222"])
    expect(blk).toContain(s);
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

  const pr = W.localAgentPrompt({
    ticketID: "t-1",
    ticketTitle: "Add billing webhook",
    changeID: "c-1",
    workspaceID: wid,
  });
  for (const s of [
    'ticket t-1 ("Add billing webhook")',
    'ticket({ action: "get" })',
    'workspace({ action: "ssh" })',
  ])
    expect(pr).toContain(s);
});
