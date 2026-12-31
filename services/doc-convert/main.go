// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png"
	"io"
	"math"
	"os"
	"strings"
	"time"

	"github.com/deepteams/webp"
	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/enums"
	"github.com/klippa-app/go-pdfium/requests"
	"github.com/klippa-app/go-pdfium/webassembly"
	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/experimental"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const inputLimit = 100 * 1024 * 1024
const maxStdoutBytes = 160 * 1024 * 1024
const imageLimit = "This image exceeds the 40 megapixel processing limit."
const textLimit = "Extracted text exceeds 1 MiB. Attach a smaller document."
const derivedLimit = "Rendered pages exceed the 100 MiB processing limit. Attach a smaller PDF."

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("File processing requires image, pdf, docx, or still-thumb.")
	}
	f := flag.NewFlagSet(args[0], flag.ContinueOnError)
	f.SetOutput(io.Discard)
	quality := f.Int("quality", 82, "encoding quality")
	maxDim := f.Int("max-dim", 1600, "maximum dimension")
	format := f.String("format", "webp", "image output format")
	maxPages := f.Int("max-pages", 200, "maximum PDF pages")
	maxDerived := f.Int("max-derived", 100*1024*1024, "maximum rendered bytes")
	maxText := f.Int("max-text", 1024*1024, "maximum text bytes")
	mediaType := f.String("media-type", "image/jpeg", "input media type")
	maxWidth := f.Int("max-width", 1280, "maximum still width")
	thumbWidth := f.Int("thumb-width", 320, "thumbnail width")
	pngThreshold := f.Int("png-threshold", 122880, "PNG recompression threshold")
	if err := f.Parse(args[1:]); err != nil || f.NArg() != 0 || *quality < 1 || *quality > 100 ||
		*maxDim < 1 || *maxDim > 1600 || *maxWidth < 1 || *maxWidth > 1600 ||
		*thumbWidth < 1 || *thumbWidth > 1600 || *maxPages < 1 || *maxPages > 200 ||
		*maxDerived < 1 || *maxDerived > 100*1024*1024 || *maxText < 1 || *maxText > 1024*1024 || *pngThreshold < 0 {
		return errors.New("File processing options are invalid.")
	}
	if args[0] != "image" && args[0] != "pdf" && args[0] != "docx" && args[0] != "still-thumb" {
		return errors.New("File processing requires image, pdf, docx, or still-thumb.")
	}
	data, err := io.ReadAll(io.LimitReader(in, inputLimit+1))
	if err != nil || len(data) == 0 || len(data) > inputLimit {
		return errors.New("File processing input is empty, unreadable, or exceeds 100 MiB.")
	}
	switch args[0] {
	case "image":
		img, err := decode(data)
		if err != nil {
			return err
		}
		scale := math.Min(1, float64(*maxDim)/float64(max(img.Bounds().Dx(), img.Bounds().Dy())))
		encoded, err := encode(resize(img, scale), *format, *quality)
		if err != nil {
			return err
		}
		_, err = out.Write(encoded)
		return err
	case "pdf":
		result, err := convertPDF(data, *maxDim, *maxPages, *maxDerived, *maxText, *quality)
		if err != nil {
			return err
		}
		return json.NewEncoder(&boundedWriter{out: out, remaining: maxStdoutBytes}).Encode(result)
	case "docx":
		result, err := convertDOCX(data, *maxDim, *maxDerived, *maxText, *quality)
		if err != nil {
			return err
		}
		return json.NewEncoder(&boundedWriter{out: out, remaining: maxStdoutBytes}).Encode(result)
	default:
		if *mediaType != "image/png" && *mediaType != "image/jpeg" && *mediaType != "image/webp" {
			return errors.New("This image type is not supported.")
		}
		result, err := stillThumb(data, *mediaType, *maxWidth, *thumbWidth, *pngThreshold, *quality)
		if err != nil {
			return err
		}
		return json.NewEncoder(&boundedWriter{out: out, remaining: maxStdoutBytes}).Encode(result)
	}
}

func decode(data []byte) (image.Image, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, errors.New("This image could not be decoded.")
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 16384 || cfg.Height > 16384 || int64(cfg.Width)*int64(cfg.Height) > 40_000_000 {
		return nil, errors.New(imageLimit)
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, errors.New("This image could not be decoded.")
	}
	return img, nil
}

// Composite transparent sources before scaling so edges are filtered against white.
func resize(img image.Image, scale float64) *image.RGBA {
	b := img.Bounds()
	opacity, ok := img.(interface{ Opaque() bool })
	if !ok || !opacity.Opaque() {
		opaque := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
		draw.Draw(opaque, opaque.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
		draw.Draw(opaque, opaque.Bounds(), img, b.Min, draw.Over)
		img = opaque
	}
	w, h := max(1, int(math.Round(float64(b.Dx())*scale))), max(1, int(math.Round(float64(b.Dy())*scale)))
	if w == b.Dx() && h == b.Dy() {
		if rgba, ok := img.(*image.RGBA); ok {
			return rgba
		}
	}
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.CatmullRom.Scale(dst, dst.Bounds(), img, img.Bounds(), draw.Src, nil)
	return dst
}

func encode(img image.Image, format string, quality int) ([]byte, error) {
	var out bytes.Buffer
	var err error
	switch format {
	case "jpeg":
		err = jpeg.Encode(&out, img, &jpeg.Options{Quality: quality})
	case "webp":
		opts := webp.DefaultOptions()
		opts.Quality = float32(quality)
		err = webp.Encode(&out, img, opts)
	default:
		return nil, errors.New("This image output format is not supported.")
	}
	if err != nil {
		return nil, errors.New("This image could not be encoded.")
	}
	return out.Bytes(), nil
}

type stillResult struct {
	FullType    string `json:"fullType"`
	FullBase64  []byte `json:"fullBase64,omitempty"`
	ThumbBase64 []byte `json:"thumbBase64"`
}

func stillThumb(data []byte, mediaType string, maxWidth, thumbWidth, threshold, quality int) (stillResult, error) {
	result := stillResult{FullType: mediaType}
	img, err := decode(data)
	if err != nil {
		return result, err
	}
	w := img.Bounds().Dx()
	h := img.Bounds().Dy()
	if w > maxWidth || h > maxWidth || (mediaType == "image/png" && len(data) > threshold) {
		encoded, err := encode(resize(img, math.Min(1, math.Min(float64(maxWidth)/float64(w), float64(maxWidth)/float64(h)))), "jpeg", quality)
		if err != nil {
			return result, err
		}
		if len(encoded) < len(data) || w > maxWidth || h > maxWidth {
			result.FullType, result.FullBase64 = "image/jpeg", encoded
		}
	}
	thumbScale := math.Min(1, math.Min(float64(thumbWidth)/float64(w), float64(maxWidth)/float64(h)))
	result.ThumbBase64, err = encode(resize(img, thumbScale), "jpeg", 72)
	return result, err
}

type preview struct {
	Name      string `json:"name"`
	MediaType string `json:"mediaType"`
	Data      []byte `json:"data"`
}
type pdfResult struct {
	Text     string    `json:"text"`
	Previews []preview `json:"previews"`
}

type boundedWriter struct {
	out       io.Writer
	remaining int
}

func (w *boundedWriter) Write(p []byte) (int, error) {
	if len(p) > w.remaining {
		return 0, errors.New("File processing output exceeds the 160 MiB limit.")
	}
	n, err := w.out.Write(p)
	w.remaining -= n
	return n, err
}

func convertPDF(data []byte, maxDim, maxPages, maxDerived, maxText, quality int) (pdfResult, error) {
	result := pdfResult{Previews: []preview{}}
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	pool, err := webassembly.Init(webassembly.Config{Context: ctx, MinIdle: 1, MaxIdle: 1, MaxTotal: 1,
		FSConfig: wazero.NewFSConfig(), Stdout: io.Discard, Stderr: io.Discard,
		RuntimeConfig: wazero.NewRuntimeConfig().WithCloseOnContextDone(true).WithMemoryLimitPages(8192).
			WithCoreFeatures(api.CoreFeaturesV2 | experimental.CoreFeaturesExceptionHandling)})
	if err != nil {
		return result, errors.New("This PDF could not be opened.")
	}
	defer func() { _ = pool.Close() }()
	instance, err := pool.GetInstance(30 * time.Second)
	if err != nil {
		return result, errors.New("This PDF could not be opened.")
	}
	defer func() { _ = instance.Close() }()
	doc, err := instance.OpenDocument(&requests.OpenDocument{File: &data})
	data = nil
	if err != nil {
		return result, errors.New("This PDF could not be opened.")
	}
	defer func() { _, _ = instance.FPDF_CloseDocument(&requests.FPDF_CloseDocument{Document: doc.Document}) }()
	count, err := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{Document: doc.Document})
	if err != nil {
		return result, errors.New("This PDF could not be read.")
	}
	if count.PageCount > maxPages {
		return result, fmt.Errorf("This PDF exceeds the %d-page processing limit. Attach a smaller document.", maxPages)
	}
	var text strings.Builder
	derived := 0
	for i := 0; i < count.PageCount; i++ {
		page := requests.Page{ByIndex: &requests.PageByIndex{Document: doc.Document, Index: i}}
		encoded, pageText, err := convertPage(instance, page, i, maxDim, maxText-text.Len(), quality)
		if err != nil {
			return result, err
		}
		derived += len(encoded)
		if derived > maxDerived {
			return result, errors.New(derivedLimit)
		}
		if text.Len()+len(pageText) > maxText {
			return result, errors.New(textLimit)
		}
		text.WriteString(pageText)
		result.Previews = append(result.Previews, preview{fmt.Sprintf("Page %d", i+1), "image/webp", encoded})
	}
	result.Text = text.String()
	return result, nil
}

func convertPage(instance pdfium.Pdfium, page requests.Page, index, maxDim, remainingText, quality int) ([]byte, string, error) {
	w, err := instance.FPDF_GetPageWidth(&requests.FPDF_GetPageWidth{Page: page})
	if err != nil {
		return nil, "", errors.New("This PDF page could not be read.")
	}
	h, err := instance.FPDF_GetPageHeight(&requests.FPDF_GetPageHeight{Page: page})
	if err != nil {
		return nil, "", errors.New("This PDF page could not be read.")
	}
	if w.Width <= 0 || h.Height <= 0 || math.IsInf(w.Width, 0) || math.IsInf(h.Height, 0) || math.IsNaN(w.Width) || math.IsNaN(h.Height) {
		return nil, "", errors.New("This PDF page has invalid dimensions.")
	}
	scale := math.Min(2, float64(maxDim)/math.Max(w.Width, h.Height))
	render, err := instance.RenderPageInPixels(&requests.RenderPageInPixels{Page: page,
		Width: min(maxDim, max(1, int(math.Ceil(w.Width*scale)))), Height: min(maxDim, max(1, int(math.Ceil(h.Height*scale)))),
		RenderFlags: enums.FPDF_RENDER_FLAG_ANNOT, RenderForm: true, Document: &page.ByIndex.Document})
	if err != nil {
		return nil, "", errors.New("This PDF page could not be rendered.")
	}
	defer render.Cleanup()
	encoded, err := encode(resize(render.Result.RenderedImage, 1), "webp", quality)
	if err != nil {
		return nil, "", err
	}
	tp, err := instance.FPDFText_LoadPage(&requests.FPDFText_LoadPage{Page: page})
	if err != nil {
		return nil, "", errors.New("This PDF text could not be read.")
	}
	defer func() { _, _ = instance.FPDFText_ClosePage(&requests.FPDFText_ClosePage{TextPage: tp.TextPage}) }()
	chars, err := instance.FPDFText_CountChars(&requests.FPDFText_CountChars{TextPage: tp.TextPage})
	if err != nil {
		return nil, "", errors.New("This PDF text could not be read.")
	}
	// Bound the WASM allocation before asking PDFium to materialize text.
	if chars.Count > remainingText {
		return nil, "", errors.New(textLimit)
	}
	var pageText string
	if chars.Count > 0 {
		text, err := instance.FPDFText_GetText(&requests.FPDFText_GetText{TextPage: tp.TextPage, Count: chars.Count})
		if err != nil {
			return nil, "", errors.New("This PDF text could not be read.")
		}
		pageText = text.Text
	}
	return encoded, fmt.Sprintf("\n\n## Page %d\n%s", index+1, pageText), nil
}
