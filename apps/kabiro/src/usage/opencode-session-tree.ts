import { z } from "zod";

const nativeDirectory = z.string().trim().min(1).max(1_024);

type SessionTreeClient = {
  session: {
    get(
      input: { sessionID: string },
      options?: { signal?: AbortSignal },
    ): Promise<{ id: string; location: { directory: string } }>;
    list(
      input: { parentID?: string; limit?: number; cursor?: string },
      options?: { signal?: AbortSignal },
    ): Promise<{
      data: ReadonlyArray<{ id: string; parentID?: string; location: { directory: string } }>;
      cursor: { next?: string | null };
    }>;
  };
};

async function resolveRootDirectory(
  client: SessionTreeClient,
  root: string,
  current: string | undefined,
) {
  if (current) return current;
  const session = await client.session.get(
    { sessionID: root },
    { signal: AbortSignal.timeout(5_000) },
  );
  if (session.id !== root) throw new Error("OpenCode root Session has inconsistent ancestry");
  return nativeDirectory.parse(session.location.directory);
}

type SessionTreeState = {
  directory: string | undefined;
  seen: Set<string>;
  result: string[];
};

async function collectParentChildren(
  client: SessionTreeClient,
  root: string,
  parentID: string,
  state: SessionTreeState,
): Promise<void> {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await client.session.list(
      { parentID, limit: 100, ...(cursor ? { cursor } : {}) },
      { signal: AbortSignal.timeout(5_000) },
    );
    for (const child of page.data) {
      state.directory = await resolveRootDirectory(client, root, state.directory);
      if (child.parentID !== parentID || child.location.directory !== state.directory)
        throw new Error("OpenCode child Session has inconsistent ancestry");
      if (!state.seen.has(child.id)) {
        state.seen.add(child.id);
        state.result.push(child.id);
      }
    }
    cursor = page.cursor.next ?? undefined;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error("OpenCode repeated a Session cursor");
      cursors.add(cursor);
    }
    if (state.seen.size > 1_000)
      throw new Error("OpenCode Session tree exceeds its observation bound");
  } while (cursor);
}

// Child Sessions and native shell commands may outlive the primary agent loop.
// The same ancestry check owns lifecycle confirmation and usage attribution.
export async function listOpenCodeSessionTree(
  client: SessionTreeClient,
  root: string,
  rootDirectory?: string,
) {
  const result = [root];
  const state: SessionTreeState = {
    directory: rootDirectory,
    seen: new Set(result),
    result,
  };
  for (let index = 0; index < state.result.length; index++) {
    const parentID = state.result[index];
    if (!parentID) continue;
    await collectParentChildren(client, root, parentID, state);
  }
  return state.result;
}
