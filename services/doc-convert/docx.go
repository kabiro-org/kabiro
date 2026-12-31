// SPDX-License-Identifier: Apache-2.0
package main

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"path"
	"strings"
)

const (
	docxMaxEntries    = 500
	docxMaxTotalBytes = 32 * 1024 * 1024
	docxMaxDocBytes   = 8 * 1024 * 1024
	docxMaxImages     = 64
	errInvalidDocxZip = "This DOCX has an invalid or oversized ZIP archive."
	errDocxImageLimit = "This DOCX exceeds the 64 embedded image processing limit."
	errDocxBadImage   = "This DOCX contains an unsupported embedded image. Export it as PDF."
	errDocxDerivedCap = "Image processing exceeds 100 MiB. Attach a smaller document."
)

type docxRels struct {
	Items []struct {
		ID         string `xml:"Id,attr"`
		Type       string `xml:"Type,attr"`
		Target     string `xml:"Target,attr"`
		TargetMode string `xml:"TargetMode,attr"`
	} `xml:"Relationship"`
}

func isSupportedImageBytes(data []byte) bool {
	if len(data) >= 8 && bytes.Equal(data[:8], []byte{137, 80, 78, 71, 13, 10, 26, 10}) {
		return true
	}
	if len(data) >= 3 && data[0] == 255 && data[1] == 216 && data[2] == 255 {
		return true
	}
	if len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return true
	}
	return false
}

func readValidatedDocxEntries(data []byte) (map[string][]byte, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil || len(zr.File) > docxMaxEntries {
		return nil, errors.New(errInvalidDocxZip)
	}
	entries := make(map[string][]byte, len(zr.File))
	var total uint64
	docCount := 0
	for _, f := range zr.File {
		if f.Flags&1 != 0 || (f.Method != zip.Store && f.Method != zip.Deflate) {
			return nil, errors.New(errInvalidDocxZip)
		}
		capLimit := uint64(docxMaxTotalBytes) - total
		if f.Name == "word/document.xml" {
			docCount++
			if capLimit > docxMaxDocBytes {
				capLimit = docxMaxDocBytes
			}
		}
		if f.UncompressedSize64 > capLimit {
			return nil, errors.New(errInvalidDocxZip)
		}
		rc, err := f.Open()
		if err != nil {
			return nil, errors.New(errInvalidDocxZip)
		}
		// Read up to capLimit+1 bytes to detect spoofed Central Directory sizes (deflate bombs).
		buf, readErr := io.ReadAll(io.LimitReader(rc, int64(capLimit)+1))
		closeErr := rc.Close()
		if readErr != nil || closeErr != nil || uint64(len(buf)) > capLimit || uint64(len(buf)) != f.UncompressedSize64 {
			return nil, errors.New(errInvalidDocxZip)
		}
		total += uint64(len(buf))
		if f.Name == "word/document.xml" || f.Name == "word/_rels/document.xml.rels" || strings.HasPrefix(f.Name, "word/media/") {
			entries[f.Name] = buf
		}
	}
	if docCount != 1 {
		return nil, errors.New(errInvalidDocxZip)
	}
	return entries, nil
}

func parseDocxImageRels(relsXML []byte) map[string]string {
	out := map[string]string{}
	if len(relsXML) == 0 {
		return out
	}
	dec := xml.NewDecoder(bytes.NewReader(relsXML))
	dec.Strict = true
	dec.Entity = map[string]string{}
	var rels docxRels
	if err := dec.Decode(&rels); err != nil {
		return out
	}
	for _, r := range rels.Items {
		if strings.EqualFold(r.TargetMode, "External") || !strings.HasSuffix(r.Type, "/image") {
			continue
		}
		raw := strings.ReplaceAll(strings.TrimSpace(r.Target), "\\", "/")
		var target string
		if strings.HasPrefix(raw, "/") {
			target = strings.TrimPrefix(path.Clean(raw), "/")
		} else {
			target = strings.TrimPrefix(path.Clean("word/"+raw), "/")
		}
		if strings.HasPrefix(target, "word/media/") {
			out[r.ID] = target
		}
	}
	return out
}

func attrValue(attrs []xml.Attr, local string) string {
	for _, a := range attrs {
		if a.Name.Local == local {
			return a.Value
		}
	}
	return ""
}

func headingPrefix(style string) string {
	lower := strings.ToLower(strings.TrimSpace(style))
	if strings.HasPrefix(lower, "heading") && len(lower) == 8 && lower[7] >= '1' && lower[7] <= '6' {
		return strings.Repeat("#", int(lower[7]-'0')) + " "
	}
	if lower == "title" {
		return "# "
	}
	return ""
}

type docxPara struct {
	buf    strings.Builder
	prefix string
}

func convertDOCX(data []byte, maxDim, maxDerived, maxText, quality int) (pdfResult, error) {
	result := pdfResult{Previews: []preview{}}
	entries, err := readValidatedDocxEntries(data)
	if err != nil {
		return result, err
	}
	docXML := entries["word/document.xml"]
	imageRels := parseDocxImageRels(entries["word/_rels/document.xml.rels"])

	dec := xml.NewDecoder(bytes.NewReader(docXML))
	dec.Strict = true
	dec.Entity = map[string]string{}

	var out strings.Builder
	var paras []docxPara
	inText := false
	fallbackDepth := 0
	tableDepth := 0
	var tableRows [][]string
	var curRow []string
	var cellBuf strings.Builder
	inCell := false
	tableTextBytes := 0
	derivedBytes := 0
	imageCache := map[string][]byte{}

	writeBlock := func(block string) error {
		block = strings.TrimSpace(block)
		if block == "" {
			return nil
		}
		if out.Len() > 0 {
			out.WriteString("\n\n")
		}
		if out.Len()+len(block) > maxText {
			return errors.New(textLimit)
		}
		out.WriteString(block)
		return nil
	}

	embedImage := func(relID string) (string, error) {
		target, ok := imageRels[relID]
		if !ok {
			return "", nil
		}
		idx := len(result.Previews) + 1
		if idx > docxMaxImages {
			return "", errors.New(errDocxImageLimit)
		}
		raw, ok := entries[target]
		if !ok || !isSupportedImageBytes(raw) {
			return "", errors.New(errDocxBadImage)
		}
		encoded, cached := imageCache[target]
		if !cached {
			img, decErr := decode(raw)
			if decErr != nil {
				return "", decErr
			}
			scale := math.Min(1, float64(maxDim)/float64(max(img.Bounds().Dx(), img.Bounds().Dy())))
			encoded, decErr = encode(resize(img, scale), "webp", quality)
			if decErr != nil {
				return "", decErr
			}
			imageCache[target] = encoded
		}
		derivedBytes += len(encoded)
		if derivedBytes > maxDerived {
			return "", errors.New(errDocxDerivedCap)
		}
		result.Previews = append(result.Previews, preview{
			Name:      fmt.Sprintf("Embedded image %d", idx),
			MediaType: "image/webp",
			Data:      encoded,
		})
		return fmt.Sprintf("![Embedded image %d](attachment-image-%d)", idx, idx), nil
	}

	for {
		tok, tokErr := dec.Token()
		if errors.Is(tokErr, io.EOF) {
			break
		}
		if tokErr != nil {
			return result, errors.New("This DOCX document XML could not be parsed.")
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if t.Name.Local == "Fallback" {
				fallbackDepth++
				continue
			}
			if fallbackDepth > 0 {
				continue
			}
			switch t.Name.Local {
			case "tbl":
				tableDepth++
				if tableDepth == 1 {
					tableRows = nil
					tableTextBytes = 0
				}
			case "tr":
				if tableDepth == 1 {
					curRow = nil
				}
			case "tc":
				if tableDepth == 1 {
					inCell = true
					cellBuf.Reset()
				}
			case "p":
				paras = append(paras, docxPara{})
			case "pStyle":
				if n := len(paras); n > 0 && paras[n-1].prefix == "" {
					paras[n-1].prefix = headingPrefix(attrValue(t.Attr, "val"))
				}
			case "numPr":
				if n := len(paras); n > 0 && paras[n-1].prefix == "" {
					paras[n-1].prefix = "- "
				}
			case "t":
				inText = true
			case "br":
				if n := len(paras); n > 0 {
					paras[n-1].buf.WriteByte('\n')
				}
			case "tab":
				if n := len(paras); n > 0 {
					paras[n-1].buf.WriteByte('\t')
				}
			case "blip", "imagedata":
				relID := attrValue(t.Attr, "embed")
				if relID == "" {
					relID = attrValue(t.Attr, "id")
				}
				if relID != "" {
					md, imgErr := embedImage(relID)
					if imgErr != nil {
						return result, imgErr
					}
					if md != "" {
						if n := len(paras); n > 0 {
							paras[n-1].buf.WriteString(md)
						} else if err := writeBlock(md); err != nil {
							return result, err
						}
					}
				}
			}
		case xml.CharData:
			if fallbackDepth > 0 {
				continue
			}
			if inText && len(paras) > 0 {
				cur := &paras[len(paras)-1]
				cur.buf.Write(t)
				if out.Len()+tableTextBytes+cur.buf.Len() > maxText {
					return result, errors.New(textLimit)
				}
			}
		case xml.EndElement:
			if t.Name.Local == "Fallback" && fallbackDepth > 0 {
				fallbackDepth--
				continue
			}
			if fallbackDepth > 0 {
				continue
			}
			switch t.Name.Local {
			case "t":
				inText = false
			case "p":
				if len(paras) == 0 {
					continue
				}
				done := paras[len(paras)-1]
				paras = paras[:len(paras)-1]
				text := strings.TrimSpace(done.buf.String())
				if text != "" {
					if inCell {
						if cellBuf.Len() > 0 {
							cellBuf.WriteByte(' ')
						}
						cellBuf.WriteString(strings.ReplaceAll(text, "|", "\\|"))
						if out.Len()+tableTextBytes+cellBuf.Len() > maxText {
							return result, errors.New(textLimit)
						}
					} else if err := writeBlock(done.prefix + text); err != nil {
						return result, err
					}
				}
			case "tc":
				if tableDepth == 1 && inCell {
					inCell = false
					cell := strings.TrimSpace(cellBuf.String())
					tableTextBytes += len(cell) + 3
					if out.Len()+tableTextBytes > maxText {
						return result, errors.New(textLimit)
					}
					curRow = append(curRow, cell)
				}
			case "tr":
				if tableDepth == 1 && len(curRow) > 0 {
					tableRows = append(tableRows, curRow)
				}
			case "tbl":
				if tableDepth > 0 {
					if tableDepth == 1 {
						tableDepth = 0
						formatted, fmtErr := formatMarkdownTable(tableRows, maxText-out.Len())
						tableRows = nil
						tableTextBytes = 0
						if fmtErr != nil {
							return result, fmtErr
						}
						if err := writeBlock(formatted); err != nil {
							return result, err
						}
					} else {
						tableDepth--
					}
				}
			}
		}
	}
	result.Text = out.String()
	return result, nil
}

func formatMarkdownTable(rows [][]string, maxBytes int) (string, error) {
	if len(rows) == 0 {
		return "", nil
	}
	cols := 0
	for _, r := range rows {
		if len(r) > cols {
			cols = len(r)
		}
	}
	if cols == 0 {
		return "", nil
	}
	// Reject oversized R*C grids before allocating (each cell emits at least "|  " = 3 bytes, plus separator row).
	if maxBytes < 0 || int64(len(rows)+1)*int64(cols)*3 > int64(maxBytes)+64 {
		return "", errors.New(textLimit)
	}
	var b strings.Builder
	writeRow := func(r []string) error {
		b.WriteByte('|')
		for i := 0; i < cols; i++ {
			b.WriteByte(' ')
			if i < len(r) {
				b.WriteString(strings.ReplaceAll(r[i], "\n", " "))
			}
			b.WriteString(" |")
			if b.Len() > maxBytes {
				return errors.New(textLimit)
			}
		}
		b.WriteByte('\n')
		return nil
	}
	if err := writeRow(rows[0]); err != nil {
		return "", err
	}
	b.WriteByte('|')
	for i := 0; i < cols; i++ {
		b.WriteString(" --- |")
		if b.Len() > maxBytes {
			return "", errors.New(textLimit)
		}
	}
	b.WriteByte('\n')
	for _, r := range rows[1:] {
		if err := writeRow(r); err != nil {
			return "", err
		}
	}
	return strings.TrimRight(b.String(), "\n"), nil
}
