import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "./digests";
import {
  computeOpenSSHFingerprint,
  decodeUTF8Text,
  type LocalIDEKind,
  localAgentPrompt,
  parseOpenSSHPublicKey,
  parseWorkspaceSSHUsername,
  UTF8TextPageError,
  utf8TextPage,
  workspaceLocalIDEURL,
  workspaceSSHCommand,
  workspaceSSHConfigBlock,
  workspaceSSHHostAlias,
  workspaceSSHUsername,
} from "./workspace";

const enc = (s: string) => new TextEncoder().encode(s);

test("workspace identities, SSH helpers, key fingerprint, and UTF-8 paging", async () => {
  const pid = "20e65e28-8bad-4c05-a063-3b629808d549";
  const u1 = "01994a7d-0000-7000-8000-000000000001";
  const c1 = "01994a7d-0000-7000-8000-000000000002";
  const p = personalWorkspaceIdentity(pid, u1);
  expect(p).toEqual(personalWorkspaceIdentity(pid, u1));
  expect(p.workspaceID).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(Object.keys(p)).toEqual(["workspaceID"]);
  expect(p).not.toEqual(personalWorkspaceIdentity(pid, "01994a7d-0000-7000-8000-000000000003"));
  expect(p).not.toEqual(personalWorkspaceIdentity("01994a7d-0000-7000-8000-000000000004", u1));
  expect(ticketWorkspaceIdentity(c1)).toEqual(ticketWorkspaceIdentity(c1));
  expect(ticketWorkspaceIdentity(c1)).not.toEqual(
    ticketWorkspaceIdentity("01994a7d-0000-7000-8000-000000000005"),
  );
  expect(p).not.toEqual(ticketWorkspaceIdentity(`${pid}:${u1}`));

  const wid = "12345678-9abc-4def-8012-3456789abcde";
  const host = "ssh.kabiro.example";
  expect(workspaceSSHHostAlias(wid.toUpperCase())).toBe("kabiro-123456789abc");
  expect(workspaceSSHUsername(wid.toUpperCase())).toBe(`ws-${wid}`);
  expect([parseWorkspaceSSHUsername(`ws-${wid}`), parseWorkspaceSSHUsername(wid)]).toEqual([
    wid,
    wid,
  ]);
  expect(parseWorkspaceSSHUsername("root")).toBeNull();
  expect(() => workspaceSSHHostAlias("not-a-uuid")).toThrow(/UUID/);

  const cfg = (port: number) => ({ host, port, workspaceID: wid });
  expect(workspaceSSHCommand(cfg(22))).toBe(`ssh ws-${wid}@${host}`);
  expect(workspaceSSHCommand(cfg(2222))).toBe(`ssh -p 2222 ws-${wid}@${host}`);
  const root = "/var/lib/kabiro/source/project";
  const ides: [LocalIDEKind, number, string][] = [
    ["vscode", 2222, `vscode://vscode-remote/ssh-remote+ws-${wid}@${host}:2222${root}`],
    ["cursor", 22, `cursor://vscode-remote/ssh-remote+ws-${wid}@${host}${root}`],
    ["zed", 2222, `zed://ssh/ws-${wid}@${host}:2222${root}`],
  ];
  for (const [ide, port, want] of ides) expect(workspaceLocalIDEURL(ide, cfg(port))).toBe(want);

  const blk = workspaceSSHConfigBlock(cfg(2222));
  for (const s of ["Host kabiro-123456789abc", `HostName ${host}`, `User ws-${wid}`, "Port 2222"])
    expect(blk).toContain(s);
  expect(blk).not.toMatch(/ProxyCommand|StrictHostKeyChecking no/);

  const dir = await mkdtemp(join(tmpdir(), "kabiro-ssh-key-unit-"));
  try {
    const kf = join(dir, "id_ed25519");
    await Bun.$`ssh-keygen -q -t ed25519 -N "" -C "dev@kabiro.test" -f ${kf}`.quiet();
    const pub = await readFile(`${kf}.pub`, "utf8");
    const fp = (await Bun.$`ssh-keygen -lf ${`${kf}.pub`} -E sha256`.text()).trim().split(/\s+/)[1];
    const parsed = parseOpenSSHPublicKey(pub);
    expect([parsed.keyType, parsed.comment]).toEqual(["ssh-ed25519", "dev@kabiro.test"]);
    expect(fp).toBeDefined();
    expect(await computeOpenSSHFingerprint(parsed.wireBytes)).toBe(fp ?? "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const badKeys = [
    "",
    "ssh-ed25519 AAAA\nssh-ed25519 BBBB",
    "ssh-dss AAAAB3NzaC1kc3MAAACB",
    "ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAAA",
  ];
  for (const k of badKeys) expect(() => parseOpenSSHPublicKey(k)).toThrow();

  const pr = localAgentPrompt({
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

  const text = "A¢€😀\ufeff\ufffd\x00é界🦊B";
  const bytes = enc(text);
  let off = 0;
  for (const ch of text) {
    const w = enc(ch).length;
    for (let lim = 1; lim <= 8; lim++) {
      if (lim < w) {
        expect(() => utf8TextPage(bytes, off, lim)).toThrow("increase limit");
        continue;
      }
      const pg = utf8TextPage(bytes, off, lim);
      const len = enc(pg.content).length;
      expect(len).toBeLessThanOrEqual(lim);
      expect(pg.nextOffset).toBe(off + len < bytes.length ? off + len : null);
      expect(pg.content.startsWith(ch)).toBe(true);
      expect(enc(pg.content)).toEqual(bytes.subarray(off, off + len));
    }
    for (let ct = 1; ct < w; ct++)
      expect(() => utf8TextPage(bytes, off + ct, 4)).toThrow("character boundary");
    off += w;
  }
  expect(utf8TextPage(bytes, off, 1)).toEqual({ content: "", nextOffset: null });
  expect(utf8TextPage(new Uint8Array(), 0, 1)).toEqual({ content: "", nextOffset: null });

  const boms = enc("\ufeff\ufffd\ufeff");
  expect(decodeUTF8Text(boms)).toBe("\ufeff\ufffd\ufeff");
  expect(utf8TextPage(boms, 0, 3)).toEqual({ content: "\ufeff", nextOffset: 3 });
  expect(utf8TextPage(boms, 3, 3)).toEqual({ content: "\ufffd", nextOffset: 6 });
  expect(utf8TextPage(boms, 6, 3)).toEqual({ content: "\ufeff", nextOffset: null });

  const inv = [
    [0x80],
    [0xc0, 0xaf],
    [0xe0, 0x80, 0x80],
    [0xed, 0xa0, 0x80],
    [0xf0, 0x80, 0x80, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
    [0xf5, 0x80, 0x80, 0x80],
    [0xff],
    [0x41, 0xe2, 0x82],
    [0x41, 0xe2, 0x28, 0xa1],
    [0x41, 0xe2, 0x82, 0x42],
  ];
  for (const s of inv)
    expect(() => utf8TextPage(Uint8Array.from(s), 0, 2)).toThrow("invalid encoding");
  expect(() => decodeUTF8Text(Uint8Array.from([0xe2, 0x82]))).toThrow(UTF8TextPageError);
  expect(decodeUTF8Text(enc("valid"))).toBe("valid");

  const smp = enc("A€B");
  for (const o of [-1, 6, 0.5, Number.MAX_SAFE_INTEGER + 1])
    expect(() => utf8TextPage(smp, o, 4)).toThrow(UTF8TextPageError);
  for (const l of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    expect(() => utf8TextPage(smp, 0, l)).toThrow(UTF8TextPageError);
});
