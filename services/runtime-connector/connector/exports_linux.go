package connector

import "kabiro.dev/services/runtime-connector/internal/writergate"

func nativeWriterCallerIdentity() (writergate.Identity, error) {
	return writergate.CallerIdentity()
}
