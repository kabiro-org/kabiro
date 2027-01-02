package ports

import (
	"encoding/hex"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// Allowed excludes privileged, connector-internal, and non-HTTP datastore sidecar listeners.
func Allowed(port int) bool {
	switch port {
	case 3306, 4096, 5432, 5672, 6379, 9092, 11211, 18081, 18082, 18083, 27017:
		return false
	default:
		return port >= 1024 && port <= 65535
	}
}

// ParseProcNetTCP decodes Linux's little-endian address words on every platform.
func ParseProcNetTCP(data string, ipv6 bool) []int {
	var found []int
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 || fields[3] != "0A" {
			continue
		}
		host, rawPort, ok := strings.Cut(fields[1], ":")
		if !ok || (!ipv6 && len(host) != 8) || (ipv6 && len(host) != 32) {
			continue
		}
		b, err := hex.DecodeString(host)
		if err != nil {
			continue
		}
		for i := 0; i < len(b); i += 4 {
			b[i], b[i+1], b[i+2], b[i+3] = b[i+3], b[i+2], b[i+1], b[i]
		}
		addr, ok := netip.AddrFromSlice(b)
		if !ok {
			continue
		}
		addr = addr.Unmap()
		port, err := strconv.ParseUint(rawPort, 16, 16)
		if err == nil && Allowed(int(port)) && (addr.IsUnspecified() || addr == netip.MustParseAddr("127.0.0.1") || addr == netip.IPv6Loopback()) {
			found = append(found, int(port))
		}
	}
	slices.Sort(found)
	return slices.Compact(found)
}

func filterPorts(found []int, channels []protocol.Channel) []int {
	declared := make(map[int]bool, len(channels))
	for _, ch := range channels {
		if strings.HasPrefix(ch.Name, "app-port-") {
			port, _ := strconv.Atoi(strings.TrimPrefix(ch.Name, "app-port-"))
			declared[port] = true
		}
		if u, err := url.Parse(ch.Target); err == nil {
			port, _ := strconv.Atoi(u.Port())
			declared[port] = true
		}
	}
	slices.Sort(found)
	found = slices.Compact(found)
	found = slices.DeleteFunc(found, func(port int) bool { return !Allowed(port) || declared[port] })
	return found[:min(len(found), 16)]
}

// DiscoverPorts returns bounded, sorted listeners not already assigned to channels.
func DiscoverPorts(channels []protocol.Channel) []int {
	return filterPorts(listeningPorts(), channels)
}
