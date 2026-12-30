package ports

import "os"

func listeningPorts() []int {
	v4, _ := os.ReadFile("/proc/net/tcp")
	v6, _ := os.ReadFile("/proc/net/tcp6")
	return append(ParseProcNetTCP(string(v4), false), ParseProcNetTCP(string(v6), true)...)
}
