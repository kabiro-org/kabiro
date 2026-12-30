//go:build !linux

package ports

func listeningPorts() []int { return nil }
