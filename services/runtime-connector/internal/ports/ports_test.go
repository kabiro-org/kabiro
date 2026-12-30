package ports

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func TestParseProcNetTCP(t *testing.T) {
	for _, tc := range []struct {
		name, address, state string
		ipv6, allowed        bool
	}{
		{"v4 loopback", "0100007F", "0A", false, true},
		{"v4 wildcard", "00000000", "0A", false, true},
		{"v4 private", "0100000A", "0A", false, false},
		{"other loopback", "0200007F", "0A", false, false},
		{"connected", "0100007F", "01", false, false},
		{"v6 loopback", "00000000000000000000000001000000", "0A", true, true},
		{"v6 wildcard", "00000000000000000000000000000000", "0A", true, true},
		{"mapped loopback", "0000000000000000FFFF00000100007F", "0A", true, true},
		{"v6 private", "000080FE000000000000000001000000", "0A", true, false},
		{"malformed", "nothex00", "0A", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseProcNetTCP(fmt.Sprintf(" 0: %s:1436 00000000:0000 %s\n", tc.address, tc.state), tc.ipv6)
			if tc.allowed && !reflect.DeepEqual(got, []int{5174}) || !tc.allowed && len(got) != 0 {
				t.Fatalf("unexpected ports: %v", got)
			}
		})
	}
}

func TestFilteringAndCap(t *testing.T) {
	var rows strings.Builder
	for _, port := range []int{80, 1023, 1024, 4096, 18081, 18082, 65535} {
		fmt.Fprintf(&rows, "0: 0100007F:%04X 00000000:0000 0A\n", port)
	}
	if got := ParseProcNetTCP(rows.String(), false); !reflect.DeepEqual(got, []int{1024, 65535}) {
		t.Fatalf("reserved ports leaked: %v", got)
	}
	found := []int{4096, 18081, 18082, 3000, 3000}
	for p := 3020; p >= 3001; p-- {
		found = append(found, p)
	}
	got := filterPorts(found, []protocol.Channel{{Target: "http://127.0.0.1:3000"}, {Target: "http://[::1]:3002"}, {Name: "app-port-3004", Target: "http://127.0.0.1:9000"}})
	if len(got) != 16 || got[0] != 3001 || got[1] != 3003 || got[15] != 3018 {
		t.Fatalf("unexpected bounded ports: %v", got)
	}
}
