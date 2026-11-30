//go:build !linux

package connector

import (
	"context"
	"errors"
	"io"
)

func RunSubstrateParent(context.Context) error {
	return errors.New("native Actor bootstrap requires Linux")
}

func RunSubstrateSource(context.Context) error {
	return errors.New("native Source requires Linux")
}

func RunSourceHost(context.Context) error    { return errors.New("Source host requires Linux") }
func RunSourceService(context.Context) error { return errors.New("Source service requires Linux") }
func RunSourceInitialize(context.Context, io.Reader) error {
	return errors.New("Source initialization requires Linux")
}
func RunSourceMaterialize(string, string) error {
	return errors.New("Source materialization requires Linux")
}
