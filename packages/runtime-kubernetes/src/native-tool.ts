// Fixed Kabiro tools from the native read-only image volume. This selects a
// shipped ABI, never a Project executable, copied payload or runtime provider.
export function nativeToolShell(tool: "bun" | "node") {
  const directory = tool === "bun" ? "opencode" : "language-tools";
  return `unset BUN_OPTIONS BUN_INSPECT NODE_OPTIONS NODE_PATH LD_PRELOAD LD_AUDIT
kabiro_runtime=
for kabiro_libc in glibc musl; do
  kabiro_candidate="/opt/kabiro-tools/opt/kabiro/${directory}/$kabiro_libc/${tool}"
  ${
    tool === "node"
      ? 'export LD_LIBRARY_PATH="/opt/kabiro-tools/opt/kabiro/language-tools/$kabiro_libc/lib"'
      : "unset LD_LIBRARY_PATH"
  }
  if "$kabiro_candidate" --version >/dev/null 2>&1; then
    kabiro_runtime="$kabiro_candidate"
    break
  fi
done
if [ -z "$kabiro_runtime" ]; then
  printf '%s\\n' 'Kabiro ${tool} requires the read-only tools image and a supported glibc or musl Project runtime.' >&2
  exit 1
fi`;
}
