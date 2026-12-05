import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgeBrowserLogoutPage } from "#forge/browser-logout";

export async function installForgeBrowserLogout(options: {
  kabiroURL: string;
  execute: (args: string[]) => Promise<unknown>;
  copy: (source: string, destination: string) => Promise<unknown>;
}) {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-forge-logout-"));
  try {
    const page = join(directory, "kabiro-sign-out.html");
    await writeFile(page, forgeBrowserLogoutPage(options.kabiroURL), { mode: 0o644 });
    await chmod(page, 0o644);
    const assets = "/var/lib/gitea/custom/public/assets";
    await options.execute(["mkdir", "-p", assets]);
    await options.copy(page, `${assets}/kabiro-sign-out.html`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
