// One Kubernetes implementation in every environment. Selection belongs to the
// installation, never to a Project or a runtime recovery decision.
export function kubernetesCommand(
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
) {
  const context = env["KABIRO_KUBERNETES_CONTEXT"] ?? "";
  if (context.includes("\0") || context.trim() !== context)
    throw new Error("Invalid Kabiro Kubernetes context");
  return ["kubectl", ...(context ? ["--context", context] : []), ...args];
}
