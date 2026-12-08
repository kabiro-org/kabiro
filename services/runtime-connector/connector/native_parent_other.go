//go:build !linux

package connector

import (
	"context"
	"errors"
)

func RunSubstrateParent(context.Context) error {
	return errors.New("native Actor bootstrap requires Linux")
}

func RunSubstrateSource(context.Context) error {
	return errors.New("native Source requires Linux")
}
