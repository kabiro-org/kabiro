import type { RepositoryMirror } from "#domain/project";
import type { ForgeRepository } from "./contracts";
import {
  boundedJson,
  collectPages,
  type ForgeTransport,
  nullOnNotFound,
  repositoryPath,
  segment,
} from "./forge-http";

type MirrorResponse = {
  remote_name: string;
  remote_address: string;
  sync_on_commit: boolean;
  interval: string;
  branch_filter?: string;
  last_update: string;
  last_error: string;
};

function metadata(value: MirrorResponse): RepositoryMirror {
  // Forgejo stores the native remote's credentials. Never forward userinfo, URL parameters or native Git errors.
  const url = new URL(value.remote_address);
  url.username = url.password = url.search = url.hash = "";
  const ts = Date.parse(value.last_update);
  return {
    remoteName: value.remote_name,
    targetURL: url.toString(),
    syncOnCommit: value.sync_on_commit,
    interval: value.interval,
    branchFilter: value.branch_filter ?? "",
    lastAttempt: Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null,
    failed: value.last_error.length > 0,
  };
}

const parseBody = (res: Response) => boundedJson(res, 262_144, "Mirror metadata");
const writeInit = () => ({ signal: AbortSignal.timeout(180_000) });

export function createForgejoPushMirrors(transport: ForgeTransport) {
  const path = (repo: ForgeRepository) => `${repositoryPath(repo)}/push_mirrors`;
  return {
    list: (repo: ForgeRepository): Promise<RepositoryMirror[]> =>
      collectPages({
        overflowMessage: "Forgejo mirror listing is incomplete",
        async fetchPage(page) {
          const res = await transport.response(`${path(repo)}?limit=50&page=${page}`);
          return ((await parseBody(res)) as MirrorResponse[]).map(metadata);
        },
      }),
    async create(
      repo: ForgeRepository,
      input: { targetURL: string; username: string; token: string },
    ) {
      const res = await transport.sendBody(
        path(repo),
        "POST",
        {
          remote_address: input.targetURL,
          remote_username: input.username,
          remote_password: input.token,
          interval: "1h",
          sync_on_commit: true,
          branch_filter: "",
          use_ssh: false,
        },
        writeInit(),
      );
      return metadata((await parseBody(res)) as MirrorResponse);
    },
    async remove(repo: ForgeRepository, name: string) {
      if (!/^[a-zA-Z0-9_-]{1,200}$/.test(name)) throw new Error("Invalid mirror identity");
      const res = await nullOnNotFound(() =>
        transport.response(`${path(repo)}/${segment(name)}`, { method: "DELETE", ...writeInit() }),
      );
      await res?.body?.cancel();
    },
    async sync(repo: ForgeRepository) {
      // Synchronous on pinned Forgejo; an HTTP acknowledgement is not merely queue admission.
      await (
        await transport.sendBody(`${path(repo)}-sync`, "POST", undefined, writeInit())
      ).body?.cancel();
    },
  };
}
