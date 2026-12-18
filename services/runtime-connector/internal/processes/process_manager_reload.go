package processes

import (
	"fmt"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const maximumAppRestarts = 5

func (manager *Manager) applyAssignmentLocked(assignment protocol.Assignment) {
	manager.workspace = assignment.WorkspaceFolder
	manager.environment = assignment.RuntimeEnvironment
	manager.development = false
	manager.supervised = len(assignment.Channels) > 0
	for _, channel := range assignment.Channels {
		if channel.Kind == "ide" {
			manager.development = true
		}
		if channel.Kind != "app" {
			manager.supervised = false
		}
	}
	manager.supervising = false
	manager.processes = make(map[string]*managedProcess, len(assignment.Processes))
	manager.order = make([]string, 0, len(assignment.Processes))
	manager.recent = make(map[string][]byte, len(assignment.Processes))
	for _, spec := range assignment.Processes {
		manager.processes[spec.Name] = &managedProcess{spec: spec, state: "stopped"}
		manager.order = append(manager.order, spec.Name)
	}
}

// Reconfigure replaces declared process specs, workspace, supervision mode, and
// environment after StopAll() has stopped previous processes.
func (manager *Manager) Reconfigure(assignment protocol.Assignment) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	for _, proc := range manager.processes {
		if proc.pendingTimer != nil {
			proc.pendingTimer.Stop()
			proc.pendingTimer = nil
		}
		proc.pendingSeq++
		proc.pendingOutput = nil
	}
	manager.applyAssignmentLocked(assignment)
	for {
		select {
		case err := <-manager.fatal:
			_ = err
		default:
			return
		}
	}
}

// Supervise turns restarts on after the runtime reported its Apps ready, so a failing start is
// still reported as a start failure instead of being retried behind the caller's back.
func (manager *Manager) Supervise() {
	manager.mutex.Lock()
	manager.supervising = manager.supervised
	manager.mutex.Unlock()
}

func (manager *Manager) shouldRestart(name string) bool {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return manager.supervising && isAppProcess(name)
}

func (manager *Manager) restartAfterFailure(name string, generation uint64, ranFor time.Duration) {
	manager.mutex.Lock()
	process := manager.processes[name]
	if process == nil || process.generation != generation || process.state != "failed" {
		manager.mutex.Unlock()
		return
	}
	if ranFor >= time.Minute {
		process.restarts = 0
	}
	process.restarts++
	attempt := process.restarts
	manager.mutex.Unlock()
	if attempt > maximumAppRestarts {
		manager.WriteOutput(name, []byte("Kabiro stopped restarting this App after repeated failures. Restart the runtime to retry.\n"))
		return
	}
	delay := min(time.Duration(1<<attempt)*time.Second, 30*time.Second)
	manager.WriteOutput(name, fmt.Appendf(nil, "The App exited. Kabiro restarts it in %d seconds (attempt %d of %d).\n", int(delay/time.Second), attempt, maximumAppRestarts))
	select {
	case <-manager.ctx.Done():
		return
	case <-time.After(delay):
	}
	_ = manager.startProcess(name, scheduledProcessRestart, generation)
}
