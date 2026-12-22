import { diffLines } from "diff";
import type { WorkspaceGitCommit } from "./ide-client";

type GitGraphEdge = {
  readonly fromLane: number;
  readonly toLane: number;
  readonly colorIndex: number;
};

export type GitGraphRow = {
  readonly commit: WorkspaceGitCommit;
  readonly lane: number;
  readonly colorIndex: number;
  readonly laneCount: number;
  readonly incoming: readonly GitGraphEdge[];
  readonly outgoing: readonly GitGraphEdge[];
  readonly isHead: boolean;
  readonly isMerge: boolean;
};

export const GIT_GRAPH_COLORS = [
  "var(--color-river-deep)",
  "var(--color-success)",
  "var(--color-warning)",
  "#9b72cf",
  "#d97742",
] as const;

type LaneSlot = { sha: string; color: number } | null;

function assignParentsToLanes(
  lanes: LaneSlot[],
  lane: number,
  colorIndex: number,
  parents: readonly string[],
  allocColor: () => number,
  outgoing: GitGraphEdge[],
) {
  const findFreeLane = () => {
    const idx = lanes.indexOf(null);
    return idx >= 0 ? idx : lanes.length;
  };
  if (parents.length === 0) return;

  const firstParent = parents[0] as string;
  const existingFirst = lanes.findIndex((s) => s?.sha === firstParent);
  if (existingFirst >= 0) {
    outgoing.push({ fromLane: lane, toLane: existingFirst, colorIndex });
  } else {
    lanes[lane] = { sha: firstParent, color: colorIndex };
    outgoing.push({ fromLane: lane, toLane: lane, colorIndex });
  }

  for (let p = 1; p < parents.length; p++) {
    const parentSha = parents[p] as string;
    const existing = lanes.findIndex((s) => s?.sha === parentSha);
    if (existing >= 0) {
      outgoing.push({
        fromLane: lane,
        toLane: existing,
        colorIndex: lanes[existing]?.color ?? colorIndex,
      });
    } else {
      const targetLane = findFreeLane();
      const pColor = allocColor();
      lanes[targetLane] = { sha: parentSha, color: pColor };
      outgoing.push({ fromLane: lane, toLane: targetLane, colorIndex: pColor });
    }
  }
}

function computeRowMaxLane(
  lane: number,
  lanesLen: number,
  incoming: readonly GitGraphEdge[],
  outgoing: readonly GitGraphEdge[],
): number {
  let max = Math.max(lane + 1, lanesLen);
  for (const e of incoming) max = Math.max(max, e.fromLane + 1, e.toLane + 1);
  for (const e of outgoing) max = Math.max(max, e.fromLane + 1, e.toLane + 1);
  return Math.min(max, 6);
}

function claimCommitLane(
  lanes: LaneSlot[],
  sha: string,
  allocColor: () => number,
  incoming: GitGraphEdge[],
): { lane: number; colorIndex: number } {
  const matches: number[] = [];
  for (let i = 0; i < lanes.length; i++) {
    if (lanes[i]?.sha === sha) matches.push(i);
  }
  if (matches.length === 0) {
    const freeIdx = lanes.indexOf(null);
    return { lane: freeIdx >= 0 ? freeIdx : lanes.length, colorIndex: allocColor() };
  }
  const lane = matches[0] as number;
  const colorIndex = lanes[lane]?.color ?? allocColor();
  for (const idx of matches) {
    incoming.push({ fromLane: idx, toLane: lane, colorIndex: lanes[idx]?.color ?? colorIndex });
    lanes[idx] = null;
  }
  return { lane, colorIndex };
}

export function layoutGitGraph(
  commits: readonly WorkspaceGitCommit[],
  headSha?: string,
): GitGraphRow[] {
  const lanes: LaneSlot[] = [];
  let nextColor = 0;
  const allocColor = () => nextColor++ % GIT_GRAPH_COLORS.length;
  const rows: GitGraphRow[] = [];

  for (const commit of commits) {
    const incoming: GitGraphEdge[] = [];
    const outgoing: GitGraphEdge[] = [];
    const { lane, colorIndex } = claimCommitLane(lanes, commit.sha, allocColor, incoming);

    for (let i = 0; i < lanes.length; i++) {
      const slot = lanes[i];
      if (!slot || i === lane) continue;
      incoming.push({ fromLane: i, toLane: i, colorIndex: slot.color });
      outgoing.push({ fromLane: i, toLane: i, colorIndex: slot.color });
    }

    const parents = commit.parents ?? [];
    assignParentsToLanes(lanes, lane, colorIndex, parents, allocColor, outgoing);
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    rows.push({
      commit,
      lane,
      colorIndex,
      laneCount: computeRowMaxLane(lane, lanes.length, incoming, outgoing),
      incoming,
      outgoing,
      isHead: Boolean(headSha && commit.sha === headSha),
      isMerge: parents.length > 1,
    });
  }

  return rows;
}

export type GitGutterHunks = {
  readonly added: readonly (readonly [start: number, end: number])[];
  readonly modified: readonly (readonly [start: number, end: number])[];
  readonly deleted: readonly number[];
};

export function computeGitGutterHunks(original: string, current: string): GitGutterHunks {
  if (original === current) return { added: [], modified: [], deleted: [] };
  const added: Array<[number, number]> = [];
  const modified: Array<[number, number]> = [];
  const deleted: number[] = [];
  const maxLines = Math.max(1, current.replace(/\n$/, "").split("\n").length);
  const parts = diffLines(original, current);
  let line = 1;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const count = part.count ?? 0;
    if (part.removed) {
      const next = parts[i + 1];
      if (next?.added) {
        const addedCount = next.count ?? 0;
        if (addedCount > 0) modified.push([line, line + addedCount - 1]);
        line += addedCount;
        i++;
      } else {
        deleted.push(Math.min(Math.max(1, line), maxLines));
      }
    } else if (part.added) {
      if (count > 0) added.push([line, line + count - 1]);
      line += count;
    } else {
      line += count;
    }
  }

  return { added, modified, deleted };
}
