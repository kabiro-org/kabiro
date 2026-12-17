package processes

import (
	"encoding/base64"
	"slices"
	"time"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func emitProcessOutput(name string, data []byte, conn *control.Connection, onMessage func(protocol.Message)) {
	if len(data) == 0 || (conn == nil && onMessage == nil) {
		return
	}
	_, _ = protocol.WriteChunks(data, processOutputMaxChunk, func(chunk []byte) error {
		deliverMessage(protocol.Message{Type: "process-output", Process: name, Data: base64.StdEncoding.EncodeToString(chunk)}, conn, onMessage)
		return nil
	})
}

func (process *managedProcess) drainPendingLocked() []byte {
	if process.pendingTimer != nil {
		process.pendingTimer.Stop()
		process.pendingTimer = nil
	}
	process.pendingSeq++
	chunk := process.pendingOutput
	process.pendingOutput = nil
	return chunk
}

func (manager *Manager) appendRecentLocked(name string, data []byte) {
	recent := append(manager.recent[name], data...)
	if len(recent) > processRecentLimitBytes {
		recent = append([]byte(nil), recent[len(recent)-processRecentLimitBytes:]...)
	}
	manager.recent[name] = recent
}

func (manager *Manager) withProcessOutput(name string, fn func(*managedProcess) []byte) {
	process := manager.process(name)
	if process != nil {
		process.emitMu.Lock()
		defer process.emitMu.Unlock()
	}
	manager.mutex.Lock()
	chunk := fn(process)
	conn, onMessage := manager.control, manager.onMessage
	manager.mutex.Unlock()
	emitProcessOutput(name, chunk, conn, onMessage)
}

func (manager *Manager) connectOutput(name string, conn *control.Connection) {
	process := manager.process(name)
	if process != nil {
		process.emitMu.Lock()
		defer process.emitMu.Unlock()
	}
	manager.mutex.Lock()
	var pending []byte
	if process != nil {
		pending = process.drainPendingLocked()
	}
	output := slices.Clone(manager.recent[name])
	onMessage := manager.onMessage
	manager.mutex.Unlock()
	emitProcessOutput(name, pending, nil, onMessage)
	if len(output) > 0 {
		_ = conn.Write(protocol.Message{Type: "process-output", Process: name, Data: base64.StdEncoding.EncodeToString(output)})
	}
}

func (manager *Manager) flushOutput(name string) {
	manager.withProcessOutput(name, func(process *managedProcess) []byte {
		if process == nil {
			return nil
		}
		return process.drainPendingLocked()
	})
}

func (manager *Manager) flushOutputSeq(process *managedProcess, name string, seq uint64) {
	process.emitMu.Lock()
	defer process.emitMu.Unlock()
	manager.mutex.Lock()
	if process.pendingSeq != seq || len(process.pendingOutput) == 0 {
		manager.mutex.Unlock()
		return
	}
	chunk := process.drainPendingLocked()
	conn, onMessage := manager.control, manager.onMessage
	manager.mutex.Unlock()
	emitProcessOutput(name, chunk, conn, onMessage)
}

func (manager *Manager) bufferOutput(name string, data []byte) {
	if len(data) == 0 {
		return
	}
	manager.withProcessOutput(name, func(process *managedProcess) []byte {
		manager.appendRecentLocked(name, data)
		if process == nil {
			return data
		}
		process.pendingOutput = append(process.pendingOutput, data...)
		if len(process.pendingOutput) >= processOutputFlushBytes {
			return process.drainPendingLocked()
		}
		if process.pendingTimer == nil {
			process.pendingSeq++
			seq := process.pendingSeq
			process.pendingTimer = time.AfterFunc(processOutputFlushInterval, func() {
				manager.flushOutputSeq(process, name, seq)
			})
		}
		return nil
	})
}

func (manager *Manager) WriteOutput(name string, data []byte) {
	if len(data) == 0 {
		return
	}
	manager.withProcessOutput(name, func(process *managedProcess) []byte {
		manager.appendRecentLocked(name, data)
		if process != nil && len(process.pendingOutput) > 0 {
			return append(process.drainPendingLocked(), data...)
		}
		return data
	})
}
