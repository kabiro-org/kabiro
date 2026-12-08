// Fixed Kabiro tools from the native read-only image volume. This selects a
// shipped ABI, never a Project executable, copied payload or runtime provider.
export function nativeToolShell(tool: "bun" = "bun") {
  return `unset BUN_OPTIONS BUN_INSPECT NODE_OPTIONS NODE_PATH LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH
for kabiro_var in $(env | awk -F= '/^(BUN_INSPECT|BUN_CONFIG|LD_)[A-Za-z0-9_]*=/ {print $1}' 2>/dev/null); do unset "$kabiro_var"; done
unset kabiro_var
kabiro_runtime=
for kabiro_libc in glibc musl; do
  kabiro_candidate="/opt/kabiro-tools/opt/kabiro/opencode/$kabiro_libc/${tool}"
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
