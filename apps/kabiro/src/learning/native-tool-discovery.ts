export type DiscoveryCategory = "port-discovery" | "process-discovery" | "config-discovery";

const configurationFiles = new Set([
  "actor-template.json",
  "system.json",
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mts",
  "vite.config.mjs",
  "compose.yaml",
  "compose.yml",
  "docker-compose.yml",
  "docker-compose.yaml",
  "Dockerfile",
]);

function configurationPath(path: string) {
  return configurationFiles.has(path.slice(path.lastIndexOf("/") + 1));
}

function discovery(command: string): DiscoveryCategory | null {
  // Finite simple-command hints, never a shell parser. In particular do not
  // interpret quoting, expansion, pipelines, redirection or command sequences.
  if (!/^[\t A-Za-z0-9_./:=,+%@-]+$/.test(command)) return null;
  const executable = command.match(
    /^\s*(?:\/(?:usr\/)?s?bin\/)?(ss|netstat|lsof|ps|pgrep|cat)(?=\s|$)/,
  )?.[1];
  if (executable === "ps" || executable === "pgrep") return "process-discovery";
  if (
    executable === "ss" ||
    executable === "netstat" ||
    (executable === "lsof" && /\s-[a-zA-Z]*i(?:TCP|UDP|\b)/.test(command))
  )
    return "port-discovery";
  if (executable === "cat") {
    const args = command.trim().split(/\s+/).slice(1);
    if (args[0] === "--") args.shift();
    if (args.length === 1 && args[0] && !args[0].startsWith("-") && configurationPath(args[0]))
      return "config-discovery";
  }
  return null;
}

type DiscoveryCounters = {
  classifiedShellCalls: number;
  oversizedShellInputs: number;
  unavailableMethodInputs: number;
};

function isValidShellOptions(
  workdir: unknown,
  timeout: unknown,
  background: unknown,
  commandCharacters: number,
) {
  if (workdir !== undefined && (typeof workdir !== "string" || workdir.length > commandCharacters))
    return false;
  if (
    timeout !== undefined &&
    (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0)
  )
    return false;
  return background === undefined || typeof background === "boolean";
}

export function extractShellDiscovery(
  tool: string,
  input: Record<string, unknown>,
  coverage: DiscoveryCounters,
  commandCharacters: number,
) {
  const command = input["command"];
  if (typeof command !== "string") {
    coverage.unavailableMethodInputs++;
    return null;
  }
  if (command.length > commandCharacters) {
    coverage.oversizedShellInputs++;
    return null;
  }
  const workdir = input["workdir"];
  const timeout = input["timeout"];
  const background = input["background"];
  if (!isValidShellOptions(workdir, timeout, background, commandCharacters)) {
    coverage.unavailableMethodInputs++;
    return null;
  }
  const category = discovery(command);
  if (category) coverage.classifiedShellCalls++;
  return { category, key: JSON.stringify([tool, command, workdir, timeout, background]) };
}

function isValidReadBound(value: unknown) {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
  );
}

export function extractReadDiscovery(
  tool: string,
  input: Record<string, unknown>,
  coverage: DiscoveryCounters,
  commandCharacters: number,
) {
  const path = input["path"];
  const offset = input["offset"];
  const limit = input["limit"];
  const invalid =
    typeof path !== "string" ||
    path.length > commandCharacters ||
    !isValidReadBound(offset) ||
    !isValidReadBound(limit) ||
    (typeof limit === "number" && limit > 2_000);
  if (invalid) {
    coverage.unavailableMethodInputs++;
    return null;
  }
  return {
    category: configurationPath(path) ? ("config-discovery" as const) : null,
    key: JSON.stringify([tool, path, offset, limit]),
  };
}
