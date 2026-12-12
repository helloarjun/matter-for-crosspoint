package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"fmt"
	"hash/crc32"
	"html"
	"strings"
	"time"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/renderer"
	xhtml "github.com/yuin/goldmark/renderer/html"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

// Keep captions and link text. A downloaded article never loads remote media.
type offlineText struct {
	images *int
}

func (o offlineText) RegisterFuncs(r renderer.NodeRendererFuncRegisterer) {
	unwrap := func(util.BufWriter, []byte, ast.Node, bool) (ast.WalkStatus, error) { return ast.WalkContinue, nil }
	r.Register(ast.KindImage, func(_ util.BufWriter, _ []byte, _ ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering && o.images != nil {
			*o.images++
		}
		return ast.WalkContinue, nil
	})
	r.Register(ast.KindLink, unwrap)
	r.Register(ast.KindAutoLink, func(w util.BufWriter, source []byte, n ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering {
			_, _ = w.WriteString(html.EscapeString(string(n.(*ast.AutoLink).Label(source))))
		}
		return ast.WalkContinue, nil
	})
}
func xmlText(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '\t' || r == '\n' || r == '\r' || r >= 0x20 && r != 0xfffe && r != 0xffff {
			return r
		}
		return -1
	}, s)
}
func esc(s string) string { return html.EscapeString(xmlText(s)) }

const xmlHead = `<?xml version="1.0" encoding="UTF-8"?>`
const containerXML = `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
const readerCSS = `body{line-height:1.5;margin:0}h1,h2,h3{line-height:1.25}.meta{font-size:.9em;margin:.25em 0 1em;padding-bottom:.6em;border-bottom:1px solid #888}.meta p{margin:.15em 0}.notice{font-size:.85em;font-style:italic;margin:.5em 0 1em}blockquote{margin:.8em 0;padding-left:.8em;border-left:2px solid #666}pre,code{font-family:monospace;font-size:.9em;white-space:pre-wrap;word-break:break-word}table{border-collapse:collapse;width:100%;margin:.8em 0}th,td{border:1px solid #888;padding:.25em .4em;text-align:left}`

func doc(title, body string) string {
	return xmlHead + `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="und" lang="und"><head><title>` + title + `</title><link rel="stylesheet" type="text/css" href="reader.css"/></head><body>` + body + `</body></html>`
}

type member struct{ name, data string }
type section struct{ label, body string }

const chapterTarget = 32 * 1024

// A whole article can be one paragraph. Split plain prose at existing whitespace
// so words, XML entities, and nested inline formatting stay intact.
func splitPlainParagraph(block string) []string {
	text, paragraph := strings.CutPrefix(block, "<p>")
	text, closed := strings.CutSuffix(text, "</p>\n")
	if !paragraph || !closed || strings.Contains(text, "<") {
		return nil
	}
	const budget = chapterTarget - len("<p></p>\n")
	var parts []string
	for len(text) > budget {
		at := strings.LastIndexAny(text[:budget], " \t\n")
		if at < 0 {
			next := strings.IndexAny(text[budget:], " \t\n")
			if next < 0 {
				break
			}
			at = budget + next
		}
		parts = append(parts, "<p>"+text[:at+1]+"</p>\n")
		text = text[at+1:]
	}
	if len(parts) > 0 && text != "" {
		parts = append(parts, "<p>"+text+"</p>\n")
	}
	return parts
}

func renderArticleSections(i item) ([]section, error) {
	images := 0
	md := goldmark.New(goldmark.WithExtensions(extension.Table),
		goldmark.WithRendererOptions(xhtml.WithXHTML(), renderer.WithNodeRenderers(util.Prioritized(offlineText{images: &images}, 100))))
	cleaned := xmlText(i.Markdown)
	source := []byte(cleaned)
	root := md.Parser().Parse(text.NewReader(source))
	title := esc(i.title())
	var chapter strings.Builder
	var chunks []string
	var block bytes.Buffer
	// Goldmark flushes after each Render call. Reuse its buffer across blocks.
	writer := bufio.NewWriter(&block)
	for n := root.FirstChild(); n != nil; n = n.NextSibling() {
		block.Reset()
		if err := md.Renderer().Render(writer, source, n); err != nil {
			return nil, err
		}
		// Target 32 KiB of rendered UTF-8 without breaking a Markdown block.
		if chapter.Len() > 0 && chapter.Len()+block.Len() > chapterTarget {
			chunks = append(chunks, chapter.String())
			chapter.Reset()
		}
		if block.Len() > chapterTarget {
			if parts := splitPlainParagraph(block.String()); len(parts) > 0 {
				chunks = append(chunks, parts[:len(parts)-1]...)
				chapter.WriteString(parts[len(parts)-1])
				continue
			}
		}
		chapter.Write(block.Bytes())
	}
	chunks = append(chunks, chapter.String())

	words := 0
	for range strings.FieldsSeq(cleaned) {
		words++
	}
	minutes := (words + 115) / 230
	if minutes < 1 {
		minutes = 1
	}
	var byline []string
	if i.Author.Name != "" {
		byline = append(byline, esc(i.Author.Name))
	}
	if i.Site != "" && i.Site != i.Author.Name {
		byline = append(byline, esc(i.Site))
	}
	var details []string
	if updated, err := time.Parse(time.RFC3339, i.Updated); err == nil {
		details = append(details, updated.UTC().Format("2006-01-02"))
	}
	details = append(details, fmt.Sprintf("%d min read", minutes))

	var header strings.Builder
	header.WriteString("<h1>" + title + `</h1><div class="meta">`)
	if len(byline) > 0 {
		header.WriteString("<p>" + strings.Join(byline, " · ") + "</p>")
	}
	header.WriteString("<p>" + strings.Join(details, " · ") + "</p></div>")
	if images == 1 {
		header.WriteString(`<p class="notice">1 image omitted for offline reading.</p>`)
	} else if images > 1 {
		fmt.Fprintf(&header, `<p class="notice">%d images omitted for offline reading.</p>`, images)
	}
	chunks[0] = header.String() + chunks[0]

	sections := make([]section, len(chunks))
	for idx, body := range chunks {
		label := title
		if len(chunks) > 1 {
			label = fmt.Sprintf("%s (%d/%d)", title, idx+1, len(chunks))
		}
		sections[idx] = section{label: label, body: body}
	}
	return sections, nil
}

func packEPUB(id, title, author, sourceURL string, updated time.Time, sections []section) ([]byte, error) {
	if updated.IsZero() {
		updated = time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)
	}
	uid := "urn:matter:" + esc(id)
	var manifest, spine, nav, ncx strings.Builder
	files := []member{{"mimetype", "application/epub+zip"}, {"META-INF/container.xml", xmlHead + containerXML}, {"EPUB/reader.css", readerCSS}}
	manifest.WriteString(`<item id="css" href="reader.css" media-type="text/css"/>`)
	for index, sec := range sections {
		num := index + 1
		name := fmt.Sprintf("part-%d.xhtml", num)
		files = append(files, member{"EPUB/" + name, doc(sec.label, xmlText(sec.body))})
		fmt.Fprintf(&manifest, `<item id="p%d" href="%s" media-type="application/xhtml+xml"/>`, num, name)
		fmt.Fprintf(&spine, `<itemref idref="p%d"/>`, num)
		fmt.Fprintf(&nav, `<li><a href="%s">%s</a></li>`, name, sec.label)
		fmt.Fprintf(&ncx, `<navPoint id="n%d" playOrder="%d"><navLabel><text>%s</text></navLabel><content src="%s"/></navPoint>`, num, num, sec.label, name)
	}
	meta := `<dc:identifier id="uid">` + uid + `</dc:identifier><dc:title>` + title + `</dc:title><dc:language>und</dc:language>`
	if author != "" {
		meta += "<dc:creator>" + author + "</dc:creator>"
	}
	if sourceURL != "" {
		meta += "<dc:source>" + esc(sourceURL) + "</dc:source>"
	}
	meta += `<meta property="dcterms:modified">` + updated.UTC().Format("2006-01-02T15:04:05Z") + `</meta>`
	files = append(files, member{"EPUB/package.opf", xmlHead + `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">` + meta + `</metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>` + manifest.String() + `</manifest><spine toc="ncx">` + spine.String() + `</spine></package>`},
		member{"EPUB/nav.xhtml", doc("Contents", `<nav epub:type="toc"><h1>Contents</h1><ol>`+nav.String()+"</ol></nav>")},
		member{"EPUB/toc.ncx", xmlHead + `<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="` + uid + `"/></head><docTitle><text>` + title + `</text></docTitle><navMap>` + ncx.String() + `</navMap></ncx>`})
	var out bytes.Buffer
	z := zip.NewWriter(&out)
	// Populate the local headers up front. CrossPoint can read stored entries
	// directly and OCF requires mimetype first with no data descriptor.
	for _, f := range files {
		data := []byte(f.data)
		size := uint64(len(data))
		w, err := z.CreateRaw(&zip.FileHeader{
			Name: f.name, Method: zip.Store, CRC32: crc32.ChecksumIEEE(data),
			CompressedSize64: size, UncompressedSize64: size,
			CreatorVersion: 10, ReaderVersion: 10, ModifiedDate: 0x21, // ZIP 1.0, 1980-01-01
		})
		if err != nil {
			return nil, err
		}
		if _, err = w.Write(data); err != nil {
			return nil, err
		}
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func makeEPUB(i item) ([]byte, error) {
	sections, err := renderArticleSections(i)
	if err != nil {
		return nil, err
	}
	updated, _ := time.Parse(time.RFC3339, i.Updated)
	return packEPUB(i.ID, esc(i.title()), esc(i.Author.Name), i.URL, updated, sections)
}

func makeDigestEPUB(id, title string, items []item) ([]byte, error) {
	sections := []section{{label: "Contents"}}
	var contents strings.Builder
	contents.WriteString("<h1>" + esc(title) + "</h1><h2>In this edition</h2><ol>")
	var latest time.Time
	for _, it := range items {
		part, err := renderArticleSections(it)
		if err != nil {
			return nil, err
		}
		fmt.Fprintf(&contents, "<li><a href=\"part-%d.xhtml\">%s</a> · %d min</li>", len(sections)+1, esc(it.title()), max(1, estimatedMinutes(len(strings.Fields(it.Markdown)))))
		sections = append(sections, part...)
		if ts, err := time.Parse(time.RFC3339, it.Updated); err == nil && ts.After(latest) {
			latest = ts
		}
	}
	contents.WriteString("</ol>")
	sections[0].body = contents.String()
	return packEPUB(id, esc(title), "Matter Digest", "", latest, sections)
}
