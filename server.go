package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

type bridge struct {
	key      string
	lib      library
	books    editions
	messages io.Writer
}

// A native range retry may arrive after another Fetch. A digest always denotes the same bytes.
type edition struct {
	path string
	body []byte
}
type editions struct {
	mu     sync.Mutex
	recent [4]edition
	next   int
}

func (e *editions) store(body []byte) string {
	path := fmt.Sprintf("/epub/%x.epub", sha256.Sum256(body))
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, book := range e.recent {
		if book.path == path {
			return path
		}
	}
	e.recent[e.next] = edition{path, body}
	e.next = (e.next + 1) % len(e.recent)
	return path
}
func (e *editions) lookup(path string) []byte {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, book := range e.recent {
		if book.path == path {
			return book.body
		}
	}
	return nil
}

func newBridge(key string, api *apiClient, messages io.Writer) *bridge {
	return &bridge{key: key, lib: library{api: api, shelves: make(map[string]*snapshot)}, messages: messages}
}
func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+b.key)) != 1 {
		http.Error(w, "Pair this reader with the companion.", 401)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(405)
		return
	}
	if r.URL.Path == "/pair" {
		var account struct{ ID string }
		if err := b.lib.api.get(r.Context(), "/me", nil, &account); err != nil {
			b.report(w, err)
			return
		}
		if account.ID == "" {
			http.Error(w, "Could not verify Matter access.", 502)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"service":"matter-crosspoint","version":1}`)
		return
	}
	if r.URL.Path == "/tags" {
		shelves, err := b.lib.api.tags(r.Context())
		if err != nil {
			b.report(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string][]tagShelf{"lists": shelves})
		return
	}
	native := r.UserAgent() == "CrossPoint" || r.Header.Get("X-Matter-Filenames") == "title"
	if shelf, found := strings.CutPrefix(r.URL.Path, "/library/"); found && (shelf == "queue" || shelf == "inbox" || shelf == "archive" || shelf == "starred" || shelf == "articles" || shelf == "newsletters" || shelf == "digests" || isLengthShelf(shelf) || validTag.MatchString(shelf)) {
		q := r.URL.Query()
		offset, err := strconv.Atoi(q.Get("offset"))
		if err != nil || offset < 0 || offset%pageSize != 0 || q.Get("limit") != strconv.Itoa(pageSize+1) {
			http.Error(w, "Unsupported page.", 400)
			return
		}
		if shelf == "digests" {
			rows, err := b.digestRows(r.Context(), offset, q.Get("kind"), time.Now())
			if err != nil {
				b.report(w, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string][]row{"items": rows})
			return
		}
		rows, err := b.lib.list(r.Context(), shelf, offset)
		if err != nil {
			b.report(w, err)
			return
		}
		// Native 0.2 readers identify themselves this way. New manifests also opt in explicitly.
		if native {
			for i := range rows {
				rows[i].ID = downloadStem(rows[i].Title, rows[i].ID)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string][]row{"items": rows})
		return
	}
	if key, found := strings.CutPrefix(r.URL.Path, "/books/"); found {
		if match := digestEditionID.FindStringSubmatch(key); match != nil {
			path := "/epub/" + match[2] + ".epub"
			if b.books.lookup(path) == nil {
				body, err := b.lib.api.digestEPUB(r.Context(), match[1])
				if err != nil {
					b.report(w, err)
					return
				}
				if b.books.store(body) != path {
					http.Error(w, "The digest changed. Reopen its shelf.", http.StatusGone)
					return
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"path": path})
			return
		}
		if native && !strings.Contains(key, layoutSeparator) {
			http.Error(w, "Reopen the shelf to fetch this edition.", http.StatusConflict)
			return
		}
		if dig := resolveDigestID(key); dig != "" {
			if native {
				http.Error(w, "Reopen the shelf to fetch this edition.", http.StatusConflict)
				return
			}
			body, err := b.lib.api.digestEPUB(r.Context(), dig)
			if err != nil {
				b.report(w, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"path": b.books.store(body)})
			return
		}
		id := resolveBookID(key)
		if id == "" {
			http.NotFound(w, r)
			return
		}
		body, err := b.lib.api.currentEPUB(r.Context(), id)
		if err != nil {
			b.report(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"path": b.books.store(body)})
		return
	}
	if strings.HasPrefix(r.URL.Path, "/epub/") {
		body := b.books.lookup(r.URL.Path)
		if body == nil {
			b.report(w, fail(410, "This download has expired. Choose Fetch again on the reader."))
			return
		}
		w.Header().Set("Content-Type", "application/epub+zip")
		http.ServeContent(w, r, "article.epub", time.Time{}, bytes.NewReader(body))
		return
	}
	http.NotFound(w, r)
}
func (b *bridge) report(w http.ResponseWriter, err error) {
	p := &problem{status: 500, message: "Could not prepare the article. Reopen the list and try again."}
	var known *problem
	if errors.As(err, &known) {
		p = known
	}
	if p.retry != "" {
		w.Header().Set("Retry-After", p.retry)
	}
	fmt.Fprintln(b.messages, p.message)
	http.Error(w, p.message, p.status)
}
