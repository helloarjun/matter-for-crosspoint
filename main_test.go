package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
)

func demoItem() item {
	i := item{ID: "itm_demo", Title: "Notes & observations", URL: "https://example.org/article?a=1&b=2", Updated: "2026-12-01T03:04:05Z",
		Markdown: "# 秋の日 & café\n\nA paragraph with **emphasis**, a [link](https://example.org), and ![Map of Tokyo](https://example.org/map.jpg).\n\n> A quote\n\n- one\n- two\n\n| City | Note |\n|---|---|\n| Tokyo | tea |\n\n<script>example()</script>\n\n" + strings.Repeat("An ordinary paragraph for the long article.\n\n", 1600)}
	i.Author.Name = "Lee & Jo"
	return i
}

func TestEPUB(t *testing.T) {
	body, err := makeEPUB(demoItem())
	if err != nil {
		t.Fatal(err)
	}
	z, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	mime := z.File[0]
	if mime.Name != "mimetype" || mime.Method != zip.Store || len(mime.Extra) != 0 || mime.Flags&8 != 0 {
		t.Fatal("invalid OCF header")
	}
	var chapters strings.Builder
	for _, entry := range z.File {
		if entry.Method != zip.Store {
			t.Fatalf("%s requires decompression", entry.Name)
		}
		f, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(f)
		f.Close()
		if err != nil {
			t.Fatal(err)
		}
		if entry.Name == "mimetype" {
			if string(data) != "application/epub+zip" {
				t.Fatal("MIME type")
			}
			continue
		}
		if entry.Name == "EPUB/reader.css" {
			if string(data) != readerCSS {
				t.Fatal("missing reader styles")
			}
			continue
		}
		reader := xml.NewDecoder(bytes.NewReader(data))
		for {
			_, err := reader.Token()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatalf("%s: %v", entry.Name, err)
			}
		}
		if strings.HasPrefix(entry.Name, "EPUB/part-") {
			chapters.Write(data)
		}
	}
	if _, err = z.Open("EPUB/part-2.xhtml"); err != nil {
		t.Fatal("long article did not split")
	}
	s := chapters.String()
	for _, needle := range []string{"秋の日", "<strong>emphasis</strong>", "<table>", "Map of Tokyo", "Lee &amp; Jo", "1 image omitted for offline reading", "min read"} {
		if !strings.Contains(s, needle) {
			t.Errorf("missing %q", needle)
		}
	}
	for _, needle := range []string{"<script", "<img", "map.jpg", "example()"} {
		if strings.Contains(s, needle) {
			t.Errorf("unexpected %q", needle)
		}
	}
	if dest := os.Getenv("MATTER_TEST_EPUB"); dest != "" {
		if err := os.WriteFile(dest, body, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func call(t *testing.T, h http.Handler, method, route, key, span string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, route, nil)
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	if span != "" {
		req.Header.Set("Range", span)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func TestLongParagraphPreservesText(t *testing.T) {
	prose := strings.TrimSpace(strings.Repeat("旅行 & café ☕ ", 16000))
	parts, err := renderArticleSections(item{Markdown: prose})
	if err != nil || len(parts) < 2 {
		t.Fatalf("expected multiple chapters: %v", err)
	}
	var recovered strings.Builder
	for _, part := range parts {
		if len(part.body) > 33*1024 {
			t.Fatal("oversized chapter")
		}
		p := strings.LastIndex(part.body, "<p>")
		if p < 0 || !strings.HasSuffix(part.body, "</p>\n") {
			t.Fatal("incomplete paragraph")
		}
		recovered.WriteString(part.body[p+3 : len(part.body)-len("</p>\n")])
	}
	if recovered.String() != esc(prose) {
		t.Fatal("lost text while splitting paragraph")
	}
}

func TestNativeReaderFlow(t *testing.T) {
	var apiCalls, books atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiCalls.Add(1)
		if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer mat_fixture" {
			t.Error("unexpected Matter request")
		}
		switch r.URL.Path {
		case "/items":
			q := r.URL.Query()
			if q.Get("order") != "library_position" || q.Get("status") != "queue" || q.Get("limit") != "25" || q.Get("content_type") != "article,newsletter" {
				t.Error(q)
			}
			start, end := 0, 25
			if q.Get("cursor") == "next+/=" {
				start, end = 25, 32
			} else if q.Get("cursor") != "" {
				t.Error("incorrect cursor")
			}
			var rows []item
			for n := start; n < end; n++ {
				rows = append(rows, item{ID: "itm_" + strconv.Itoa(n), Title: "Same title"})
			}
			json.NewEncoder(w).Encode(map[string]any{"results": rows, "has_more": end == 25, "next_cursor": map[bool]string{true: "next+/="}[end == 25]})
		case "/items/itm_demo":
			if r.URL.Query().Get("include") != "markdown" {
				t.Error("missing article text request")
			}
			article := demoItem()
			article.Title = fmt.Sprintf("Revision %d", books.Add(1))
			json.NewEncoder(w).Encode(article)
		default:
			t.Errorf("unexpected %s", r.URL)
			w.WriteHeader(404)
		}
	}))
	defer up.Close()
	api := newClient("mat_fixture")
	api.base = up.URL
	h := newBridge("reader-key", api, io.Discard)
	for _, key := range []string{"", "mat_fixture", "wrong"} {
		if call(t, h, "GET", "/library/queue?offset=0&limit=9", key, "").Code != 401 {
			t.Fatal("accepted wrong reader key")
		}
	}
	if call(t, h, "POST", "/pair", "reader-key", "").Code != 405 || apiCalls.Load() != 0 {
		t.Fatal("unpaired access or unsupported method")
	}
	for page := 0; page < 4; page++ {
		w := call(t, h, "GET", fmt.Sprintf("/library/queue?offset=%d&limit=9", page*8), "reader-key", "")
		var list struct{ Items []row }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &list) != nil {
			t.Fatalf("page %d: %d", page, w.Code)
		}
		want := 9
		if page == 3 {
			want = 8
		}
		if len(list.Items) != want || list.Items[0].ID != fmt.Sprintf("itm_%d", page*8) {
			t.Errorf("bad page %d: %+v", page, list.Items)
		}
	}
	if apiCalls.Load() != 2 {
		t.Errorf("%d upstream requests for four reader pages", apiCalls.Load())
	}
	resolve := func() string {
		t.Helper()
		w := call(t, h, "GET", "/books/itm_demo", "reader-key", "")
		var location struct{ Path string }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &location) != nil || !strings.HasPrefix(location.Path, "/epub/") {
			t.Fatal("invalid resolved path", w.Code)
		}
		return location.Path
	}
	path := resolve()
	w := call(t, h, "GET", path, "reader-key", "")
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/epub+zip" {
		t.Fatal(w.Code)
	}
	part := call(t, h, "GET", path, "reader-key", "bytes=100-199")
	if part.Code != 206 || !bytes.Equal(part.Body.Bytes(), w.Body.Bytes()[100:200]) || books.Load() != 1 {
		t.Fatal("range retry")
	}
	newPath := resolve()
	if newPath == path || books.Load() != 2 {
		t.Fatal("fresh Fetch returned a stale edition")
	}
	old := call(t, h, "GET", path, "reader-key", "bytes=100-199")
	if old.Code != 206 || !bytes.Equal(old.Body.Bytes(), part.Body.Bytes()) {
		t.Fatal("resumed a different edition")
	}
	for n := 0; n < 3; n++ {
		resolve()
	}
	if call(t, h, "GET", path, "reader-key", "bytes=100-199").Code != 410 {
		t.Fatal("an evicted edition was allowed to resume")
	}
	if call(t, h, "GET", "/books/invalid.epub", "reader-key", "").Code != 404 {
		t.Fatal("invalid id")
	}
}

func TestPairingAndPayload(t *testing.T) {
	root := t.TempDir()
	c, folder, changed, err := prepare(root, "https://192.168.1.8:8484")
	if err != nil || !changed || len(c.Key) != 43 || strings.HasPrefix(c.Key, "mat_") {
		t.Fatal("initial pairing", err)
	}
	if _, _, changed, err := prepare(root, c.Server); err != nil || changed {
		t.Fatal("repeat launch", err)
	}
	again, _, changed, err := prepare(root, "https://192.168.1.9:8484")
	if err != nil || !changed || again.Key != c.Key {
		t.Fatal("address change", err)
	}
	var manifest struct {
		Name, Version string
		Files         []string
	}
	blob, err := os.ReadFile(filepath.Join(folder, "manifest.json"))
	if err != nil || json.Unmarshal(blob, &manifest) != nil {
		t.Fatal("manifest")
	}
	if manifest.Name != "matter" || len(manifest.Files) != 5 {
		t.Fatal(manifest)
	}
	for _, file := range manifest.Files {
		if file == "config.json" {
			t.Fatal("shipping private configuration")
		}
		if _, err := os.Stat(filepath.Join(folder, file)); err != nil {
			t.Fatal(err)
		}
	}
	var native struct {
		Browse struct {
			Lists   []struct{ Title, URL string }
			Headers map[string]string
			Size    int `json:"page_size"`
		}
		Download struct {
			URL, Filename string
			Headers       map[string]string
		}
	}
	blob, _ = os.ReadFile(filepath.Join(folder, "device.json"))
	if err := json.Unmarshal(blob, &native); err != nil {
		t.Fatal(err)
	}
	if native.Browse.Size != pageSize || native.Download.URL != "{cfg.server}/books/{id_enc}" || native.Download.Filename != "{id}.epub" {
		t.Fatal("native download contract")
	}
	for _, headers := range []map[string]string{native.Browse.Headers, native.Download.Headers} {
		if headers["Authorization"] != "Bearer {token}" {
			t.Fatal("missing reader credential")
		}
	}
	for _, l := range native.Browse.Lists {
		route := strings.TrimSuffix(strings.ToLower(l.Title), " reads") + "?"
		if kind, ok := strings.CutSuffix(strings.ToLower(l.Title), " digest"); ok {
			route = "digests?kind=" + kind + "&"
		}
		if l.URL != "{cfg.server}/library/"+route+"offset={offset}&limit={limit}" {
			t.Fatal(l.URL)
		}
	}
	if err := os.WriteFile(filepath.Join(folder, "config.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := prepare(root, c.Server); err == nil {
		t.Fatal("corrupt existing key was replaced")
	}
}

func TestMatterErrorsAndRecovery(t *testing.T) {
	for _, tt := range []struct {
		status, want int
		body         string
	}{
		{401, 502, ""}, {403, 502, ""}, {429, 429, ""}, {404, 404, ""}, {200, 422, `{"id":"itm_demo","markdown":null}`},
		{200, 409, `{"id":"itm_demo","processing_status":"processing"}`}, {200, 502, "{"},
	} {
		t.Run(fmt.Sprintf("%d-%d", tt.status, tt.want), func(t *testing.T) {
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Retry-After", "5")
				w.WriteHeader(tt.status)
				fmt.Fprint(w, tt.body)
			}))
			defer up.Close()
			api := newClient("mat_fixture")
			api.base = up.URL
			var messages bytes.Buffer
			h := newBridge("key", api, &messages)
			w := call(t, h, "GET", "/books/itm_demo", "key", "")
			if w.Code != tt.want || messages.Len() == 0 || strings.Contains(messages.String(), "mat_fixture") {
				t.Error(w.Code, messages.String())
			}
			if tt.want == 429 && w.Header().Get("Retry-After") != "5" {
				t.Fatal("lost retry interval")
			}
		})
	}
}

func TestTagIndexAndShelves(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/tags":
			if r.URL.Query().Get("limit") != "64" {
				t.Error(r.URL)
			}
			fmt.Fprint(w, `{"results":[{"id":"tag_demo","name":"Ideas"},{"id":"bad/id","name":"Skip"}]}`)
		case "/items":
			q := r.URL.Query()
			if q.Get("status") != "all" || (q.Get("is_favorite") != "true" && q.Get("tag") != "tag_demo") {
				t.Error(q)
			}
			fmt.Fprint(w, `{"results":[],"has_more":false}`)
		default:
			t.Error(r.URL)
		}
	}))
	defer up.Close()
	api := newClient("test")
	api.base = up.URL
	h := newBridge("reader", api, io.Discard)
	var index struct{ Lists []tagShelf }
	response := call(t, h, "GET", "/tags", "reader", "")
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &index) != nil || len(index.Lists) != 1 || index.Lists[0].Title != "Tag · Ideas" {
		t.Fatal(response.Body.String())
	}
	for _, shelf := range []string{"starred", "tag_demo"} {
		if call(t, h, "GET", "/library/"+shelf+"?offset=0&limit=9", "reader", "").Code != 200 {
			t.Error(shelf)
		}
	}
}

func TestDigestsAndTypeShelves(t *testing.T) {
	var revision, detailCalls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/items":
			q := r.URL.Query()
			if q.Get("content_type") == "article" || q.Get("content_type") == "newsletter" {
				fmt.Fprint(w, `{"results":[{"id":"itm_a","title":"Ready"},{"id":"itm_b","title":"Busy","processing_status":"processing"}],"has_more":false}`)
				return
			}
			fmt.Fprint(w, `{"results":[{"id":"itm_a","title":"Ready"},{"id":"itm_b","title":"Busy","processing_status":"processing"}],"has_more":false}`)
		case "/items/itm_a":
			detailCalls.Add(1)
			art := demoItem()
			art.ID = "itm_a"
			art.Markdown += strconv.Itoa(int(revision.Load()))
			json.NewEncoder(w).Encode(art)
		default:
			t.Errorf("unexpected %s", r.URL)
			w.WriteHeader(404)
		}
	}))
	defer up.Close()
	api := newClient("test")
	api.base = up.URL
	h := newBridge("reader", api, io.Discard)
	for _, shelf := range []string{"articles", "newsletters"} {
		res := call(t, h, "GET", "/library/"+shelf+"?offset=0&limit=9", "reader", "")
		var body struct{ Items []row }
		if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &body) != nil || len(body.Items) != 2 || body.Items[1].Title != "[Processing] Busy" {
			t.Fatalf("%s: %d %s", shelf, res.Code, res.Body.String())
		}
	}
	res := call(t, h, "GET", "/library/digests?offset=0&limit=9", "reader", "")
	var digests struct{ Items []row }
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &digests) != nil || len(digests.Items) != 3 {
		t.Fatalf("digests: %d %s", res.Code, res.Body.String())
	}
	bookRes := call(t, h, "GET", "/books/"+digests.Items[0].ID, "reader", "")
	var loc struct{ Path string }
	if bookRes.Code != 200 || json.Unmarshal(bookRes.Body.Bytes(), &loc) != nil || !strings.HasPrefix(loc.Path, "/epub/") {
		t.Fatalf("digest book: %d %s", bookRes.Code, bookRes.Body.String())
	}
	if dl := call(t, h, "GET", loc.Path, "reader", ""); dl.Code != 200 {
		t.Fatalf("digest download: %d", dl.Code)
	}
	first := digests.Items[0].ID
	stale := httptest.NewRequest("GET", "/books/Queue%20Digest~g2%20-%20dig_queue_20261208", nil)
	stale.Header.Set("Authorization", "Bearer reader")
	stale.Header.Set("User-Agent", "CrossPoint")
	rejected := httptest.NewRecorder()
	h.ServeHTTP(rejected, stale)
	if rejected.Code != 409 {
		t.Fatal("stale native catalog could overwrite its date-only digest")
	}
	for _, digest := range digests.Items {
		if !digestEditionID.MatchString(digest.ID) || len(digest.ID+".epub") > 100 {
			t.Fatalf("invalid edition filename %q", digest.ID)
		}
	}
	queue := func() string {
		t.Helper()
		res := call(t, h, "GET", "/library/digests?kind=queue&offset=0&limit=9", "reader", "")
		if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &digests) != nil || len(digests.Items) != 1 {
			t.Fatalf("queue digest: %s", res.Body.String())
		}
		return digests.Items[0].ID
	}
	if queue() != first || detailCalls.Load() != 4 {
		t.Fatal("unchanged edition or selected-shelf request count")
	}
	revision.Add(1)
	if queue() == first {
		t.Fatal("changed text reused the previous digest's filename")
	}
	// A stale catalog can fetch its original bytes from cache. A cold host
	// must refuse to substitute a newer book under that filename.
	if res := call(t, h, "GET", "/books/"+first, "reader", ""); res.Body.String() != bookRes.Body.String() || detailCalls.Load() != 5 {
		t.Fatal("warm fetch lost the original edition")
	}
	cold := newBridge("reader", api, io.Discard)
	if res := call(t, cold, "GET", "/books/"+first, "reader", ""); res.Code != 410 {
		t.Fatal("served changed digest under an old bookmark path")
	}
}

func TestDigestSkipsMissingAndOversizedArticles(t *testing.T) {
	// One more UTF-8 byte than the limit. The following article fits exactly.
	atLimit := strings.Repeat("界", digestMaxMarkdown/3)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/items":
			fmt.Fprint(w, `{"results":[{"id":"itm_gone"},{"id":"itm_large"},{"id":"itm_fits"},{"id":"itm_unused"}]}`)
		case "/items/itm_gone":
			w.WriteHeader(http.StatusNotFound)
		case "/items/itm_large":
			json.NewEncoder(w).Encode(item{ID: "itm_large", Title: "Too large", Markdown: atLimit + "!"})
		case "/items/itm_fits":
			json.NewEncoder(w).Encode(item{ID: "itm_fits", Title: "Fits exactly", Markdown: atLimit})
		default:
			t.Errorf("unexpected request after digest was full: %s", r.URL)
		}
	}))
	defer up.Close()
	api := newClient("fixture")
	api.base = up.URL
	book, err := api.digestEPUB(t.Context(), "dig_queue_20261208")
	if err != nil || !bytes.Contains(book, []byte("Fits exactly")) || bytes.Contains(book, []byte("Too large")) {
		t.Fatalf("incorrect digest selection: %v", err)
	}
}

func TestSharedFixtureAndDeviceContract(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("tests", "fixtures", "sample-article.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		item
		ExpectedStem string `json:"expected_stem"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	stem := downloadStem(fx.Title, fx.ID)
	if stem != strings.Replace(fx.ExpectedStem, " - ", "~g2 - ", 1) || resolveBookID(fx.ExpectedStem) != fx.ID {
		t.Fatalf("stem = %q, want %q", stem, fx.ExpectedStem)
	}
	book, err := makeEPUB(fx.item)
	if err != nil {
		t.Fatal(err)
	}
	r, err := zip.NewReader(bytes.NewReader(book), int64(len(book)))
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, f := range r.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		files[f.Name] = string(b)
	}
	if !strings.Contains(files["EPUB/package.opf"], "<dc:source>"+fx.URL+"</dc:source>") {
		t.Fatal("missing dc:source in shared fixture EPUB")
	}
	part := files["EPUB/part-1.xhtml"]
	for _, want := range []string{"2 images omitted for offline reading", "min read", `href="reader.css"`, "Ada Lovelace", "Paper Weekly"} {
		if !strings.Contains(part, want) {
			t.Fatalf("shared fixture EPUB missing %q", want)
		}
	}
	// Verify every shelf declared in device.json is served by the Go bridge.
	devRaw, err := os.ReadFile(filepath.Join("matter.crosspoint-plugin", "device.json"))
	if err != nil {
		t.Fatal(err)
	}
	var dev struct {
		Browse struct {
			Lists []struct{ URL string }
		}
	}
	if err := json.Unmarshal(devRaw, &dev); err != nil {
		t.Fatal(err)
	}
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"results":[],"has_more":false}`)
	}))
	defer up.Close()
	api := newClient("test")
	api.base = up.URL
	h := newBridge("reader", api, io.Discard)
	for _, l := range dev.Browse.Lists {
		path := strings.TrimPrefix(l.URL, "{cfg.server}")
		path = strings.ReplaceAll(path, "{offset}", "0")
		path = strings.ReplaceAll(path, "{limit}", "9")
		if res := call(t, h, "GET", path, "reader", ""); res.Code != 200 {
			t.Fatalf("device.json shelf %s returned %d: %s", path, res.Code, res.Body.String())
		}
	}
}

func TestReadingTimeShelvesAndDigestContents(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("status") != "queue" {
			t.Errorf("wrong shelf: %s", r.URL)
		}
		fmt.Fprint(w, `{"results":[{"id":"itm_s","word_count":1150},{"id":"itm_m","word_count":3450},{"id":"itm_l","word_count":3680},{"id":"itm_unknown"}]}`)
	}))
	defer up.Close()
	api := newClient("fixture")
	api.base = up.URL
	h := newBridge("reader", api, io.Discard)
	for _, tc := range []struct{ shelf, minutes string }{{"short", "5"}, {"medium", "15"}, {"long", "16"}} {
		res := call(t, h, "GET", "/library/"+tc.shelf+"?offset=0&limit=9", "reader", "")
		var body struct{ Items []row }
		if json.Unmarshal(res.Body.Bytes(), &body) != nil || len(body.Items) != 1 || body.Items[0].Author != tc.minutes+" min" {
			t.Fatalf("unexpected %s rows: %s", tc.shelf, res.Body)
		}
	}
	book, err := makeDigestEPUB("dig_queue_20261212", "Queue Digest", []item{demoItem(), demoItem()})
	if err != nil || !bytes.Contains(book, []byte("In this edition")) || !bytes.Contains(book, []byte("part-3.xhtml")) {
		t.Fatal("missing digest contents", err)
	}
}
