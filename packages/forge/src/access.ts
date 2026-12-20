import {
  createForgeTransport,
  type ForgeClientOptions,
  type ForgeTransport,
  type ProtectBranchInput,
  protectBranch,
} from "./forge-http";

// Native Forgejo administration is a separate infrastructure credential, never a user token.
export function createForgejoAccess(
  options: ForgeClientOptions & { readonly transport?: ForgeTransport },
) {
  const transport =
    options.transport ??
    createForgeTransport({
      formatError: (status) => `Forge access operation failed with HTTP ${status}`,
      ...options,
    });

  return {
    protectBranch: (input: ProtectBranchInput) => protectBranch(transport, input),
  };
}
