import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeOpenSSHFingerprint,
  type LocalIDEKind,
  localAgentPrompt,
  parseOpenSSHPublicKey,
  parseWorkspaceSSHUsername,
  workspaceLocalIDEURL,
  workspaceSSHCommand,
  workspaceSSHConfigBlock,
  workspaceSSHHostAlias,
  workspaceSSHUsername,
} from "./ssh";

const workspaceID = "12345678-9abc-4def-8012-3456789abcde";

test("workspaceSSHHostAlias and workspaceSSHUsername normalize workspace UUIDs", () => {
  expect(workspaceSSHHostAlias(workspaceID.toUpperCase())).toBe("kabiro-123456789abc");
  expect(workspaceSSHUsername(workspaceID.toUpperCase())).toBe(`ws-${workspaceID}`);
  expect(parseWorkspaceSSHUsername(`ws-${workspaceID}`)).toBe(workspaceID);
  expect(parseWorkspaceSSHUsername(workspaceID)).toBe(workspaceID);
  expect(parseWorkspaceSSHUsername("root")).toBeNull();
  expect(() => workspaceSSHHostAlias("not-a-uuid")).toThrow(/UUID/);
});

test.each<[number, string]>([
  [22, `ssh ws-${workspaceID}@ssh.kabiro.example`],
  [2222, `ssh -p 2222 ws-${workspaceID}@ssh.kabiro.example`],
])(
  "workspaceSSHCommand formats port %i cleanly without a CLI or ProxyCommand",
  (port, expected) => {
    expect(workspaceSSHCommand({ host: "ssh.kabiro.example", port, workspaceID })).toBe(expected);
  },
);

test.each<[LocalIDEKind, number, string]>([
  [
    "vscode",
    2222,
    `vscode://vscode-remote/ssh-remote+ws-${workspaceID}@ssh.kabiro.example:2222/var/lib/kabiro/source/project`,
  ],
  [
    "cursor",
    22,
    `cursor://vscode-remote/ssh-remote+ws-${workspaceID}@ssh.kabiro.example/var/lib/kabiro/source/project`,
  ],
  [
    "zed",
    2222,
    `zed://ssh/ws-${workspaceID}@ssh.kabiro.example:2222/var/lib/kabiro/source/project`,
  ],
])("workspaceLocalIDEURL builds native %s remote URI (port %i)", (ide, port, expected) => {
  expect(workspaceLocalIDEURL(ide, { host: "ssh.kabiro.example", port, workspaceID })).toBe(
    expected,
  );
});

test("workspaceSSHConfigBlock produces a native zero-ProxyCommand OpenSSH block", () => {
  const block = workspaceSSHConfigBlock({
    host: "ssh.kabiro.example",
    port: 2222,
    workspaceID,
  });
  expect(block).toContain("Host kabiro-123456789abc");
  expect(block).toContain("HostName ssh.kabiro.example");
  expect(block).toContain(`User ws-${workspaceID}`);
  expect(block).toContain("Port 2222");
  expect(block).not.toContain("ProxyCommand");
  expect(block).not.toContain("StrictHostKeyChecking no");
});

test("parseOpenSSHPublicKey and computeOpenSSHFingerprint match real ssh-keygen output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kabiro-ssh-key-unit-"));
  try {
    const keyFile = join(dir, "id_ed25519");
    await Bun.$`ssh-keygen -q -t ed25519 -N "" -C "dev@kabiro.test" -f ${keyFile}`.quiet();
    const pub = await readFile(`${keyFile}.pub`, "utf8");
    const keygenFingerprint = (await Bun.$`ssh-keygen -lf ${`${keyFile}.pub`} -E sha256`.text())
      .trim()
      .split(/\s+/)[1];

    const parsed = parseOpenSSHPublicKey(pub);
    expect(parsed.keyType).toBe("ssh-ed25519");
    expect(parsed.comment).toBe("dev@kabiro.test");
    const fingerprint = await computeOpenSSHFingerprint(parsed.wireBytes);
    expect(keygenFingerprint).toBeDefined();
    expect(fingerprint).toBe(keygenFingerprint ?? "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([
  ["empty", ""],
  ["multiline", "ssh-ed25519 AAAA\nssh-ed25519 BBBB"],
  ["unsupported type", "ssh-dss AAAAB3NzaC1kc3MAAACB"],
  ["mismatched inner type", "ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAAA"],
])("parseOpenSSHPublicKey rejects %s keys", (_label, input) => {
  expect(() => parseOpenSSHPublicKey(input)).toThrow();
});

test("localAgentPrompt builds ticket-aware prompt", () => {
  const prompt = localAgentPrompt({
    ticketID: "t-1",
    ticketTitle: "Add billing webhook",
    changeID: "c-1",
    workspaceID,
  });
  expect(prompt).toContain('ticket t-1 ("Add billing webhook")');
  expect(prompt).toContain("getTicket");
  expect(prompt).toContain("takeOverTicketEditing");
});
