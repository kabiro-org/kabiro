package processes

import (
	"encoding/base64"
	"time"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func emitProcessOutput(name string, data []byte, conn *control.Connection, onMessage func(protocol.Message)) {
	if len(data) == 0 || (conn == nil && onMessage == nil) {
		return
	}
	for start := 0; start < len(data); start += processOutputMaxChunk {
		end := min(start+processOutputMaxChunk, len(data))
		message := protocol.Message{Type: "process-output", Process: name, Data: base64.StdEncoding.EncodeToString(data[start:end])}
		if onMessage != nil {
			onMessage(message)
		}
		if conn != nil {
			_ = conn.Write(message)
		}
	}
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
	manager.recent[name] = append(manager.recent[name], data...)
	if len(manager.recent[name]) > 32<<10 {
		manager.recent[name] = append([]byte(nil), manager.recent[name][len(manager.recent[name])-(32<<10):]...)
	}
}

func (manager *Manager) flushOutput(name string) {
	manager.mutex.Lock()
	process := manager.processes[name]
	manager.mutex.Unlock()
	if process == nil {
		return
	}
	process.emitMu.Lock()
	defer process.emitMu.Unlock()
	manager.mutex.Lock()
	chunk := process.drainPendingLocked()
	conn, onMessage := manager.control, manager.onMessage
	manager.mutex.Unlock()
	emitProcessOutput(name, chunk, conn, onMessage)
}

func (manager *Manager) flushOutputSeq(process *managedProcess, name string, seq uint64) {
	process.emitMu.Lock()
	defer process.emitMu.Unlock()
	manager.mutex.Lock()
	if process.pendingSeq != seq || len(process.pendingOutput) == 0 {
		manager.mutex.Unlock()
		return
	}
	process.pendingTimer = nil
	chunk := process.pendingOutput
	process.pendingOutput = nil
	conn, onMessage := manager.control, manager.onMessage
	manager.mutex.Unlock()
	emitProcessOutput(name, chunk, conn, onMessage)
}

func (manager *Manager) bufferOutput(name string, data []byte) {
	if len(data) == 0 {
		return
	}
	manager.mutex.Lock()
	process := manager.processes[name]
	manager.mutex.Unlock()
	if process != nil {
		process.emitMu.Lock()
		defer process.emitMu.Unlock()
	}
	manager.mutex.Lock()
	manager.appendRecentLocked(name, data)
	var chunk []byte
	if process == nil {
		chunk = data
	} else {
		process.pendingOutput = append(process.pendingOutput, data...)
		if len(process.pendingOutput) >= processOutputFlushBytes {
			chunk = process.drainPendingLocked()
		} else if process.pendingTimer == nil {
			process.pendingSeq++
			seq := process.pendingSeq
			process.pendingTimer = time.AfterFunc(processOutputFlushInterval, func() {
				manager.flushOutputSeq(process, name, seq)
			})
		}
	}
	conn, onMessage := manager.control, manager.onMessage
	manager.mutex.Unlock()
	emitProcessOutput(name, chunk, conn, onMessage)
}

func (manager *Manager) WriteOutput(name string, data []byte) {
	if len(data) == 0 {
		return
	}
	manager.mutex.Lock()
	process := manager.processes[name]
	manager.mutex.Unlock()
	if process != nil {
		process.emitMu.Lock()
		defer process.emitMu.Unlock()
	}
	manager.mutex.Lock()
	manager.appendRecentLocked(name, data)
	chunk := data
	if process != nil && len(process.pendingOutput) > 0 {
		chunk = append(process.drainPendingLocked(), data...)
	}
	conn, onMessage := manager.control, manager.onMessage
	manager.mutex.Unlock()
	emitProcessOutput(name, chunk, conn, onMessage)
}
