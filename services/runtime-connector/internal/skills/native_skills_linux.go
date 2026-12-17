package skills

import (
	"context"
	"errors"
	"os"
	"strings"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/protocol"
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
	var info unix.Stat_t
	if unix.Lstat(nativeSkillsControlDirectory, &info) != nil || info.Mode != unix.S_IFDIR|0o755 ||
		info.Uid != 0 || info.Gid != 0 {
		return errors.New("skill installation native control volume is not protected")
	}
	return installSkillsToRoot(data, nativeSkillsRoot)
}
