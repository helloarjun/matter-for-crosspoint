package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestDownloadStem(t *testing.T) {
	for _, sample := range []struct{ title, id, want string }{
		{"Quit Your Job", "itm_2rznA", "Quit Your Job - wxi7y8"},
		{"A / B: Who?", "itm_a", "A B Who - 2i"},
		{"../../{token}#?", "itm_A", "token - 1s"},
		{"会う & Café", "itm_x", "会う & Café - 35"},
		{"...", "itm_A", "Article - 1s"},
	} {
		got := downloadStem(sample.title, sample.id)
		if got != strings.Replace(sample.want, " - ", "~g2 - ", 1) || resolveBookID(got) != sample.id || resolveBookID(sample.want) != sample.id {
			t.Fatalf("%q returned %q", sample.title, got)
		}
	}
	for _, id := range []string{"itm_" + strings.Repeat("A", 64), "itm_" + strings.Repeat("_", 64), "itm_a", "itm_A"} {
		stem := downloadStem(strings.Repeat("界", 120), id)
		if !utf8.ValidString(stem) || len(stem+".epub") > 100 || resolveBookID(stem) != id {
			t.Fatal(stem)
		}
	}
	for _, bad := range []string{"x - 0", "x - 2", "x - 01s", "x - +1s", "x - " + strings.Repeat("z", 88), "bad/name - 1s"} {
		if resolveBookID(bad) != "" {
			t.Error("accepted invalid key", bad)
		}
	}
}

func TestNativeTitleFilenameFlow(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/items" {
			fmt.Fprint(w, `{"results":[{"id":"itm_demo","title":"One & Two"},{"id":"itm_Demo","title":"One & Two"}],"has_more":false}`)
			return
		}
		if r.URL.Path != "/items/itm_demo" {
			t.Errorf("wrong article: %s", r.URL.Path)
		}
		json.NewEncoder(w).Encode(demoItem())
	}))
	defer up.Close()
	api := newClient("test")
	api.base = up.URL
	h := newBridge("reader", api, io.Discard)
	for _, headers := range []http.Header{{"User-Agent": {"CrossPoint"}}, {"X-Matter-Filenames": {"title"}}} {
		req := httptest.NewRequest("GET", "/library/queue?offset=0&limit=9", nil)
		req.Header = headers
		req.Header.Set("Authorization", "Bearer reader")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		var result struct{ Items []row }
		if json.Unmarshal(w.Body.Bytes(), &result) != nil || len(result.Items) != 2 {
			t.Fatal(w.Body.String())
		}
		first, second := result.Items[0], result.Items[1]
		if !strings.HasPrefix(first.ID, "One & Two~g2 - ") || strings.EqualFold(first.ID, second.ID) {
			t.Fatal(result)
		}
		// Model the firmware's destination from the catalog row. A stale
		// catalog must never replace the file that owns an old bookmark.
		for _, key := range []string{first.ID, strings.Replace(first.ID, "~g2", "", 1), strings.Replace(first.ID, "~g2", "~j2", 1), "itm_demo"} {
			get := httptest.NewRequest("GET", "/books/"+url.PathEscape(key), nil)
			get.Header = req.Header.Clone()
			res := httptest.NewRecorder()
			h.ServeHTTP(res, get)
			if key == first.ID && res.Code != 200 || key != first.ID && res.Code != 409 {
				t.Fatalf("%s: %d", key, res.Code)
			}
		}
	}
}
