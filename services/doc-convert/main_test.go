// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"strings"
	"testing"

	xwebp "golang.org/x/image/webp"
)

func pngImage(t *testing.T, w, h int, c color.Color) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.Set(x, y, c)
		}
	}
	var out bytes.Buffer
	if err := png.Encode(&out, img); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func decoded(t *testing.T, data []byte) image.Image {
	t.Helper()
	img, _, err := image.Decode(bytes.NewReader(data))
	if len(data) >= 12 && string(data[8:12]) == "WEBP" {
		// Check encoder interoperability using an independent pure-Go decoder.
		img, err = xwebp.Decode(bytes.NewReader(data))
		if yuv, ok := img.(*image.YCbCr); ok {
			// VP8 uses BT.601 video range. Go's color.YCbCr assumes JPEG full
			// range, so apply the VP8 conversion before checking rendered pixels.
			rgb := image.NewRGBA(yuv.Bounds())
			channel := func(value float64) uint8 { return uint8(max(0, min(255, math.Round(value)))) }
			for y := yuv.Bounds().Min.Y; y < yuv.Bounds().Max.Y; y++ {
				for x := yuv.Bounds().Min.X; x < yuv.Bounds().Max.X; x++ {
					c := yuv.YCbCrAt(x, y)
					luma, cb, cr := 1.16438356*(float64(c.Y)-16), float64(c.Cb)-128, float64(c.Cr)-128
					rgb.SetRGBA(x, y, color.RGBA{channel(luma + 1.59602678*cr), channel(luma - 0.39176229*cb - 0.81296764*cr), channel(luma + 2.01723214*cb), 255})
				}
			}
			img = rgb
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	return img
}

func TestImage(t *testing.T) {
	for _, tc := range []struct {
		name, format string
		w, h, maxDim int
		c            color.Color
		wantW, wantH int
	}{
		{"downscale", "webp", 200, 100, 100, color.NRGBA{0, 85, 255, 255}, 100, 50},
		{"no upscale", "jpeg", 80, 40, 1600, color.NRGBA{255, 0, 0, 255}, 80, 40},
		{"alpha white", "webp", 80, 40, 1600, color.NRGBA{0, 0, 0, 0}, 80, 40},
		{"alpha blended", "jpeg", 80, 40, 1600, color.NRGBA{255, 0, 0, 128}, 80, 40},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			err := run([]string{"image", fmt.Sprintf("--max-dim=%d", tc.maxDim), "--format=" + tc.format}, bytes.NewReader(pngImage(t, tc.w, tc.h, tc.c)), &out)
			if err != nil {
				t.Fatal(err)
			}
			img := decoded(t, out.Bytes())
			if img.Bounds().Dx() != tc.wantW || img.Bounds().Dy() != tc.wantH {
				t.Fatal(img.Bounds())
			}
			r, g, b, a := img.At(20, 20).RGBA()
			if a != 65535 {
				t.Fatal("not opaque", a)
			}
			switch tc.name {
			case "downscale":
				if b < 59000 || r > 5000 || g < 18000 {
					t.Fatal(r, g, b)
				}
			case "no upscale":
				if r < 61000 {
					t.Fatal(r, g, b)
				}
			case "alpha white":
				if r < 63000 || g < 63000 || b < 63000 {
					t.Fatal(r, g, b)
				}
			case "alpha blended":
				if r < 61000 || g < 30000 || g > 35000 {
					t.Fatal(r, g, b)
				}
			}
			// All supported output types must also work as input.
			if _, err := decode(out.Bytes()); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestImageLimits(t *testing.T) {
	data := pngImage(t, 1, 1, color.White)
	// A valid IHDR advertises 40MP+ without allocating those pixels.
	oversized := bytes.Clone(data)
	binary.BigEndian.PutUint32(oversized[16:20], 10000)
	binary.BigEndian.PutUint32(oversized[20:24], 4001)
	binary.BigEndian.PutUint32(oversized[29:33], crc32.ChecksumIEEE(oversized[12:29]))
	wide := bytes.Clone(data[:33])
	binary.BigEndian.PutUint32(wide[16:20], 16385)
	binary.BigEndian.PutUint32(wide[29:33], crc32.ChecksumIEEE(wide[12:29]))
	tall := bytes.Clone(data[:33])
	binary.BigEndian.PutUint32(tall[20:24], 16385)
	binary.BigEndian.PutUint32(tall[29:33], crc32.ChecksumIEEE(tall[12:29]))
	for _, tc := range []struct {
		name string
		data []byte
		want string
	}{
		{"oversized", oversized, imageLimit}, {"invalid", []byte("bad"), "This image could not be decoded."},
		// Header-only images must hit the axis limit before attempting pixel decode.
		{"wide axis", wide, imageLimit}, {"tall axis", tall, imageLimit},
		{"truncated", data[:33], "This image could not be decoded."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := decode(tc.data)
			if err == nil || err.Error() != tc.want {
				t.Fatal(err)
			}
		})
	}
	for _, args := range [][]string{nil, {"bogus"}, {"image", "--quality=0"}, {"image", "--max-dim=999999"}, {"image", "--format=png"}} {
		if err := run(args, bytes.NewReader(data), &bytes.Buffer{}); err == nil {
			t.Fatal(args)
		}
	}
}

func testPDF(objects ...[]byte) []byte {
	var out bytes.Buffer
	out.WriteString("%PDF-1.4\n")
	offsets := []int{0}
	for i, obj := range objects {
		offsets = append(offsets, out.Len())
		fmt.Fprintf(&out, "%d 0 obj\n%s\nendobj\n", i+1, obj)
	}
	xref := out.Len()
	fmt.Fprintf(&out, "xref\n0 %d\n0000000000 65535 f \n", len(offsets))
	for _, offset := range offsets[1:] {
		fmt.Fprintf(&out, "%010d 00000 n \n", offset)
	}
	fmt.Fprintf(&out, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offsets), xref)
	return out.Bytes()
}

func digitalPDF(pages int) []byte {
	var kids strings.Builder
	objects := [][]byte{[]byte("<< /Type /Catalog /Pages 2 0 R >>"), nil}
	for i := range pages {
		n := 3 + i*3
		fmt.Fprintf(&kids, "%d 0 R ", n)
		stream := "BT /F1 18 Tf 30 100 Td (Reference 7319) Tj ET"
		objects = append(objects, []byte(fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 150] /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>", n+1, n+2)),
			[]byte("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"), []byte(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(stream), stream)))
	}
	objects[1] = []byte(fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", kids.String(), pages))
	return testPDF(objects...)
}

func scannedPDF(t *testing.T) []byte {
	t.Helper()
	img := decoded(t, pngImage(t, 160, 80, color.NRGBA{0, 85, 255, 255}))
	var jpegBytes bytes.Buffer
	if err := jpeg.Encode(&jpegBytes, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	stream := "q 160 0 0 80 0 0 cm /Image Do Q"
	object := []byte(fmt.Sprintf("<< /Type /XObject /Subtype /Image /Width 160 /Height 80 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n", jpegBytes.Len()))
	object = append(object, jpegBytes.Bytes()...)
	object = append(object, []byte("\nendstream")...)
	return testPDF([]byte("<< /Type /Catalog /Pages 2 0 R >>"), []byte("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
		[]byte("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 160 80] /Resources << /XObject << /Image 4 0 R >> >> /Contents 5 0 R >>"), object,
		[]byte(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(stream), stream)))
}

func markedPDF(widget bool) []byte {
	catalog := "<< /Type /Catalog /Pages 2 0 R >>"
	subtype := "/Subtype /Stamp"
	if widget {
		catalog = "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /DR << /Font << /F1 4 0 R >> >> >> >>"
		subtype = "/Subtype /Widget /FT /Tx /T (Field) /V (Approved)"
	}
	text := "BT /F1 18 Tf 30 100 Td (Reference 7319) Tj ET"
	appearance := "1 0 0 rg 0 0 60 30 re f"
	return testPDF([]byte(catalog), []byte("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
		[]byte("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 150] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [6 0 R] >>"),
		[]byte("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
		[]byte(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(text), text)),
		[]byte("<< /Type /Annot "+subtype+" /Rect [30 30 90 60] /F 4 /P 3 0 R /AP << /N 7 0 R >> >>"),
		[]byte(fmt.Sprintf("<< /Type /XObject /Subtype /Form /BBox [0 0 60 30] /Resources << >> /Length %d >>\nstream\n%s\nendstream", len(appearance), appearance)))
}

func TestPDF(t *testing.T) {
	for _, tc := range []struct {
		name  string
		data  []byte
		pages int
		text  string
		w, h  int
	}{
		{"digital", digitalPDF(2), 2, "Reference 7319", 600, 300}, {"scanned", scannedPDF(t), 1, "", 320, 160},
		{"annotation", markedPDF(false), 1, "Reference 7319", 600, 300},
		{"form widget", markedPDF(true), 1, "Reference 7319", 600, 300},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			if err := run([]string{"pdf"}, bytes.NewReader(tc.data), &out); err != nil {
				t.Fatal(err)
			}
			var result pdfResult
			if err := json.Unmarshal(out.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if len(result.Previews) != tc.pages || !strings.Contains(result.Text, "\n\n## Page 1\n"+tc.text) {
				t.Fatal(result.Text, len(result.Previews))
			}
			img := decoded(t, result.Previews[0].Data)
			if img.Bounds().Dx() != tc.w || img.Bounds().Dy() != tc.h {
				t.Fatal(img.Bounds())
			}
			r, g, b, _ := img.At(30, 30).RGBA()
			if tc.name == "scanned" {
				if b < 59000 || r > 5000 || g < 18000 {
					t.Fatal(r, g, b)
				}
			} else if r < 63000 || g < 63000 || b < 63000 {
				t.Fatal("background", r, g, b)
			}
			if tc.name == "annotation" || tc.name == "form widget" {
				r, g, b, _ = img.At(80, 200).RGBA()
				if r < 60000 || g > 5000 || b > 5000 {
					t.Fatal("visible markup was omitted", r, g, b)
				}
			}
		})
	}
}

func TestPDFLimits(t *testing.T) {
	for _, tc := range []struct {
		name string
		data []byte
		args []string
		want string
	}{
		{"page cap", digitalPDF(201), nil, "200-page"},
		{"derived cap", digitalPDF(1), []string{"--max-derived=1"}, derivedLimit},
		{"text cap", digitalPDF(1), []string{"--max-text=1"}, textLimit},
		{"invalid", []byte("%PDF-bad"), nil, "This PDF could not be opened."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := run(append([]string{"pdf"}, tc.args...), bytes.NewReader(tc.data), &bytes.Buffer{})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatal(err)
			}
		})
	}
}

func TestStillThumb(t *testing.T) {
	for _, tc := range []struct {
		name            string
		w, h, threshold int
		changed         bool
	}{
		{"wide", 1600, 800, 122880, true}, {"unchanged", 80, 40, 122880, false}, {"png recompress", 800, 400, 1, true},
		{"tiny portrait no upscale", 1, 390, 122880, false}, {"tall", 10, 1600, 122880, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data := pngImage(t, tc.w, tc.h, color.NRGBA{0, 85, 255, 255})
			result, err := stillThumb(data, "image/png", 1280, 320, tc.threshold, 82)
			if err != nil {
				t.Fatal(err)
			}
			if (len(result.FullBase64) > 0) != tc.changed {
				t.Fatal("unexpected adoption", len(data), len(result.FullBase64))
			}
			if tc.changed && result.FullType != "image/jpeg" {
				t.Fatal(result.FullType)
			}
			if tc.w > 1280 || tc.h > 1280 {
				full := decoded(t, result.FullBase64).Bounds()
				if max(full.Dx(), full.Dy()) != 1280 {
					t.Fatal("full dimensions not bounded", full)
				}
			}
			thumb := decoded(t, result.ThumbBase64)
			scale := math.Min(1, math.Min(320/float64(tc.w), 1280/float64(tc.h)))
			if thumb.Bounds().Dx() != max(1, int(math.Round(float64(tc.w)*scale))) || thumb.Bounds().Dy() != max(1, int(math.Round(float64(tc.h)*scale))) {
				t.Fatal(thumb.Bounds())
			}
			var out bytes.Buffer
			if err := run([]string{"still-thumb", "--media-type=image/png"}, bytes.NewReader(data), &out); err != nil {
				t.Fatal(err)
			}
			if !tc.changed && bytes.Contains(out.Bytes(), []byte("fullBase64")) {
				t.Fatal("unchanged bytes serialized")
			}
			var wire stillResult
			if err := json.Unmarshal(out.Bytes(), &wire); err != nil {
				t.Fatal(err)
			}
			if tc.name == "tiny portrait no upscale" && decoded(t, wire.ThumbBase64).Bounds() != image.Rect(0, 0, 1, 390) {
				t.Fatal("tiny portrait upscaled")
			}
		})
	}
}

func TestResizeOpaque(t *testing.T) {
	img := image.NewRGBA(image.Rect(10, 20, 30, 40))
	for y := 20; y < 40; y++ {
		for x := 10; x < 30; x++ {
			img.SetRGBA(x, y, color.RGBA{R: 255, A: 255})
		}
	}
	if resize(img, 1) != img {
		t.Fatal("opaque RGBA unnecessarily copied")
	}
	for _, src := range []image.Image{img, image.NewYCbCr(image.Rect(10, 20, 30, 40), image.YCbCrSubsampleRatio420)} {
		if got := resize(src, 0.5); got.Bounds() != image.Rect(0, 0, 10, 10) || !got.Opaque() {
			t.Fatal("opaque source resize", got.Bounds())
		}
	}
}

func TestBoundedWriter(t *testing.T) {
	var out bytes.Buffer
	w := boundedWriter{out: &out, remaining: 3}
	if n, err := w.Write([]byte("ab")); n != 2 || err != nil {
		t.Fatal(n, err)
	}
	if n, err := w.Write([]byte("cd")); n != 0 || err == nil || out.String() != "ab" {
		t.Fatal("output limit not enforced", n, err, out.String())
	}
	if n, err := w.Write([]byte("c")); n != 1 || err != nil {
		t.Fatal(n, err)
	}
}
