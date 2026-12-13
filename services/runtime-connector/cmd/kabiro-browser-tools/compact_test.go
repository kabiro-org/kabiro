package main

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"io"
	"slices"
	"strings"
	"testing"
)

func testFrame(t *testing.T, red uint8) []byte {
	t.Helper()
	pic := image.NewNRGBA(image.Rect(0, 0, 8, 8))
	pic.Set(7, 7, color.NRGBA{R: red, A: 255})
	var data bytes.Buffer
	if err := png.Encode(&data, pic); err != nil {
		t.Fatal(err)
	}
	return data.Bytes()
}

func TestCompactRecordingShortensOnlyExactRepeatedFrames(t *testing.T) {
	first, changed := testFrame(t, 1), testFrame(t, 2)
	var in, out bytes.Buffer
	in.Write(bytes.Repeat(first, 7*60*15))
	in.Write(changed)
	in.Write(bytes.Repeat(first, 60*15))
	var positions []int64
	if err := compactRecording(&in, &out, func(p int64) error { positions = append(positions, p); return nil }); err != nil {
		t.Fatal(err)
	}
	want := append(append(bytes.Repeat(first, maximumStillFrames), changed...), bytes.Repeat(first, maximumStillFrames)...)
	if !bytes.Equal(out.Bytes(), want) {
		t.Fatal("compaction removed a changed frame or retained idle duplicates")
	}
	for i, pos := range positions {
		if pos != int64(i+1)*1000/recordingFPS {
			t.Fatal("presentation positions depend on wall time or encoder lag", positions)
		}
	}
	if positions[len(positions)-1] >= 1000 {
		t.Fatal("idle intervals were not condensed", positions)
	}
}

func TestCompactRecordingKeepsEveryChangingFrame(t *testing.T) {
	var in, out bytes.Buffer
	for i := range 120 {
		in.Write(testFrame(t, uint8(i)))
	}
	want := bytes.Clone(in.Bytes())
	if err := compactRecording(&in, &out, func(int64) error { return nil }); err != nil || !bytes.Equal(out.Bytes(), want) {
		t.Fatal("motion or a changing loading/error state was shortened", err)
	}
}

func TestCompactRecordingRejectsIncompleteOrUnboundedInput(t *testing.T) {
	oversized := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 8)...)
	binary.BigEndian.PutUint32(oversized[8:], maximumPNGBytes+1)
	for _, in := range [][]byte{[]byte("not a PNG"), testFrame(t, 1)[:20], oversized} {
		var out bytes.Buffer
		if compactRecording(bytes.NewReader(in), &out, func(int64) error { return nil }) == nil || out.Len() != 0 {
			t.Fatal("invalid input was accepted or published partial frame")
		}
	}
	if compactRecording(bytes.NewReader(testFrame(t, 1)), io.Discard, func(int64) error { return io.ErrClosedPipe }) == nil {
		t.Fatal("missing timeline publication was accepted")
	}
}

func TestRecordingArgumentsKeepPresentationFramesAndVersionProbe(t *testing.T) {
	if args, rec := recordingArguments([]string{"-version"}, 2); rec || !slices.Equal(args, []string{"-version"}) {
		t.Fatal("upstream executable probe was changed", args)
	}
	args, rec := recordingArguments([]string{"-avioflags", "direct", "-fflags", "nobuffer", "-framerate", "15", "-f", "image2pipe", "-vcodec", "png", "-i", "pipe:0", "-an", "-vcodec", "vp9", "-f", "webm", "-vf", "crop=1280:720:0:0", "pipe:1"}, 2)
	joined := strings.Join(args, " ")
	if !rec || slices.Contains(args, "nobuffer") || slices.Contains(args, "direct") || args[len(args)-1] != "pipe:1" ||
		slices.Contains(args, "-progress") || slices.Contains(args, "-stats_period") ||
		!strings.Contains(joined, "scale=1280:720") || !strings.Contains(joined, "-threads 2 -filter_threads 2") {
		t.Fatal("recording arguments shifted frames or lost dynamic thread sizing", args)
	}
	for _, tc := range []struct {
		cpus int
		want string
	}{{0, "1"}, {1, "1"}, {2, "2"}, {4, "4"}, {16, "4"}} {
		if got := encoderThreads(tc.cpus); got != tc.want {
			t.Fatalf("encoderThreads(%d) = %q, want %q", tc.cpus, got, tc.want)
		}
	}
}
