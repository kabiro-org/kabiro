package skills

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/trust"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

func installNativeSkills(ctx context.Context, assignment protocol.Assignment, data string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := workspacefiles.ValidateActorSourceIdentity("/var/lib/kabiro/source"); err != nil {
		return errors.New("skill installation requires the trusted native control PID1")
	}
	uid, err := os.ReadFile("/run/ate/identity/uid")
	if err != nil || strings.TrimSpace(string(uid)) != assignment.NativeActorUID() {
		return errors.New("skill installation native Actor identity changed")
	}
	// Main protects these mounts before Work admission. Installation must never
	// create, chown, chmod or repair a missing/unprotected volume on demand.
	for path, mode := range map[string]uint32{
		trust.BootstrapStateDirectory: 0o700,
		nativeSkillsControlDirectory:  0o755,
	} {
		var info unix.Stat_t
		if unix.Lstat(path, &info) != nil || info.Mode != unix.S_IFDIR|mode ||
			info.Uid != 0 || info.Gid != 0 {
			return errors.New("skill installation native control volume is not protected")
		}
	}
	for _, path := range []string{nativeSkillsControlDirectory, trust.BootstrapStateDirectory} {
		for ; ; path = filepath.Dir(path) {
			var info unix.Stat_t
			if unix.Lstat(path, &info) != nil || info.Mode&unix.S_IFMT != unix.S_IFDIR ||
				info.Uid != 0 || info.Gid != 0 || info.Mode&0o022 != 0 {
				return errors.New("skill installation trusted control path is not protected")
			}
			if path == "/" {
				break
			}
		}
	}
	var rootInfo unix.Stat_t
	if err := unix.Lstat(nativeSkillsRoot, &rootInfo); err == nil {
		if rootInfo.Mode != unix.S_IFDIR|0o555 || rootInfo.Uid != 0 || rootInfo.Gid != 0 {
			return errors.New("admitted skill package changed: storage owner or permissions")
		}
	} else if !errors.Is(err, unix.ENOENT) {
		return err
	}
	return installSkillsToRoot(data, nativeSkillsRoot)
}
