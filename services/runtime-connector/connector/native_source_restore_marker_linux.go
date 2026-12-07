package connector

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
)

func syncSourceRestoreDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

func writeSourceRestoredMarker(ctx context.Context, b bootstrap, actorUID string, reply sourceRestoreResponse) error {
	if err := os.MkdirAll(b.Assignment.ConnectorStateDir, 0700); err != nil {
		return err
	}
	marker, _ := json.Marshal(sourceRestored{AttemptID: b.Assignment.RuntimeAttemptID, Generation: b.Assignment.Generation, ActorUID: actorUID, WriterEpoch: reply.WriterEpoch, ChangeWriterEpoch: reply.ChangeWriterEpoch, ReadOnly: reply.ReadOnly, InputStop: reply.InputStop})
	temporary, err := os.CreateTemp(b.Assignment.ConnectorStateDir, ".source-restored-")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(marker); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		temporary.Close()
		return err
	}
	temporary.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), filepath.Join(b.Assignment.ConnectorStateDir, "source-restored.json"))
}
