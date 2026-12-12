package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const matterBase = "https://api.getmatter.com/public/v1"
const pageSize = 8

var validTag = regexp.MustCompile(`^tag_[A-Za-z0-9_-]{1,64}$`)
var validID = regexp.MustCompile(`^itm_[A-Za-z0-9_-]{1,64}$`)
var validDigest = regexp.MustCompile(`^dig_(queue|starred|newsletters)_(\d{8})$`)
var digestEditionID = regexp.MustCompile(`^(dig_(?:queue|starred|newsletters)_\d{8})_([a-f0-9]{64})$`)

const digestMaxItems = 5
const digestMaxMarkdown = 180 * 1024

type apiClient struct {
	base  string
	token string
	http  *http.Client
}

func newClient(token string) *apiClient {
	return &apiClient{matterBase, token, &http.Client{
		Timeout:       30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

type problem struct {
	status  int
	message string
	retry   string
}

func (p *problem) Error() string            { return p.message }
func fail(status int, message string) error { return &problem{status: status, message: message} }

func (c *apiClient) get(ctx context.Context, path string, query url.Values, result any) error {
	u := c.base + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return fail(502, "Could not reach Matter. Check your computer’s internet connection and retry.")
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case 200:
	case 401:
		if path == "/me" {
			return fail(403, "Matter rejected the token. Enter your current token.")
		}
		return fail(502, "Matter declined the API token. Restart the companion and enter your current token.")
	case 403:
		if path == "/me" {
			return fail(403, "Check your Matter Pro access and token.")
		}
		return fail(502, "Matter denied API access. Check your Pro subscription and token in Matter settings.")
	case 404:
		return fail(404, "This item is unavailable. Reopen your Matter list on the reader.")
	case 429:
		wait := resp.Header.Get("Retry-After")
		message := "Matter’s request limit was reached. Wait a minute and try again."
		if n, err := strconv.ParseUint(wait, 10, 32); err == nil {
			message = fmt.Sprintf("Matter’s request limit was reached. Try again in %d seconds.", n)
		}
		return &problem{429, message, wait}
	default:
		return fail(502, fmt.Sprintf("Matter returned HTTP %d. Try again later.", resp.StatusCode))
	}
	const maxJSON = 16 << 20
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxJSON+1))
	if len(body) > maxJSON {
		return fail(413, "This item exceeds the companion’s 16 MiB response limit. Open it in Matter.")
	}
	if err != nil || json.Unmarshal(body, result) != nil {
		return fail(502, "Matter returned an incomplete response. Try again.")
	}
	return nil
}

type item struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Author struct {
		Name string `json:"name"`
	} `json:"author"`
	Site       string `json:"site_name"`
	URL        string `json:"url"`
	Markdown   string `json:"markdown"`
	Words      int    `json:"word_count"`
	Processing string `json:"processing_status"`
	Updated    string `json:"updated_at"`
}

func estimatedMinutes(words int) int {
	if words <= 0 {
		return 0
	}
	return max(1, (words+115)/230)
}

func readingShelf(minutes int) string {
	switch {
	case minutes <= 0:
		return ""
	case minutes <= 5:
		return "short"
	case minutes <= 15:
		return "medium"
	default:
		return "long"
	}
}

func isLengthShelf(shelf string) bool {
	return shelf == "short" || shelf == "medium" || shelf == "long"
}

func (i item) title() string {
	if strings.TrimSpace(i.Title) != "" {
		return i.Title
	}
	if i.Site != "" {
		return i.Site
	}
	return "Untitled article"
}

type row struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Author string `json:"author"`
}

type snapshot struct {
	rows    []row
	known   map[string]bool
	cursors map[string]bool
	next    string
	done    bool
}

type library struct {
	api     *apiClient
	mu      sync.Mutex
	shelves map[string]*snapshot
}

// CrossPoint asks for eight visible rows and one lookahead. Matter returns opaque cursors.
func (l *library) list(ctx context.Context, shelf string, offset int) ([]row, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.shelves[shelf]
	if offset == 0 || s == nil {
		s = &snapshot{known: make(map[string]bool), cursors: make(map[string]bool)}
	}
	if offset < 0 || offset > len(s.rows) {
		return nil, fail(409, "Reopen this list on the reader to refresh its pages.")
	}
	order := "library_position"
	if shelf == "inbox" {
		order = "inbox_position"
	}
	for calls := 0; len(s.rows)-offset < pageSize+1 && !s.done; calls++ {
		if calls >= 45 && isLengthShelf(shelf) {
			return nil, fail(409, "Choose a smaller shelf or tag to narrow this list.")
		}
		q := url.Values{"status": {shelf}, "content_type": {"article,newsletter"}, "order": {order}, "limit": {"25"}}
		switch {
		case isLengthShelf(shelf):
			q.Set("status", "queue")
			q.Set("limit", "100")
		case shelf == "starred":
			q.Set("status", "all")
			q.Set("is_favorite", "true")
		case shelf == "articles":
			q.Set("status", "queue")
			q.Set("content_type", "article")
		case shelf == "newsletters":
			q.Set("status", "queue")
			q.Set("content_type", "newsletter")
		case validTag.MatchString(shelf):
			q.Set("status", "all")
			q.Set("tag", shelf)
		}
		if s.next != "" {
			q.Set("cursor", s.next)
		}
		var page struct {
			Results *[]item `json:"results"`
			More    bool    `json:"has_more"`
			Next    string  `json:"next_cursor"`
		}
		if err := l.api.get(ctx, "/items", q, &page); err != nil {
			return nil, err
		}
		if page.Results == nil || (page.More && (page.Next == "" || s.cursors[page.Next])) {
			return nil, fail(502, "Matter returned an incomplete list. Reopen it on the reader.")
		}
		for _, i := range *page.Results {
			if validID.MatchString(i.ID) && !s.known[i.ID] {
				minutes := estimatedMinutes(i.Words)
				if isLengthShelf(shelf) && readingShelf(minutes) != shelf {
					continue
				}
				author := i.Author.Name
				if author == "" {
					author = i.Site
				}
				if minutes > 0 {
					if author != "" {
						author += " · "
					}
					author += fmt.Sprintf("%d min", minutes)
				}
				title := i.title()
				if i.Processing == "processing" {
					title = "[Processing] " + title
				}
				s.rows = append(s.rows, row{i.ID, title, author})
				s.known[i.ID] = true
			}
		}
		s.next, s.done = page.Next, !page.More
		s.cursors[page.Next] = true
	}
	l.shelves[shelf] = s
	end := min(offset+pageSize+1, len(s.rows))
	return append([]row{}, s.rows[offset:end]...), nil
}

func (b *bridge) digestRows(ctx context.Context, offset int, kind string, now time.Time) ([]row, error) {
	if offset > 0 {
		return []row{}, nil
	}
	u := now.UTC()
	code := u.Format("20060102")
	label := u.Format("Jan 2")
	specs := []struct{ kind, title, author string }{
		{"queue", "Queue Digest · " + label, "Top 5 from Queue"},
		{"starred", "Starred Digest · " + label, "Top 5 from Starred"},
		{"newsletters", "Newsletters Digest · " + label, "Top 5 Newsletters"},
	}
	rows := make([]row, 0, len(specs))
	for _, s := range specs {
		if kind != "" && kind != s.kind {
			continue
		}
		id := "dig_" + s.kind + "_" + code
		body, err := b.lib.api.digestEPUB(ctx, id)
		if err != nil {
			var p *problem
			if errors.As(err, &p) && (p.status == 404 || (kind == "" && p.status == 413)) {
				continue
			}
			return nil, err
		}
		path := b.books.store(body)
		hash := strings.TrimSuffix(strings.TrimPrefix(path, "/epub/"), ".epub")
		id += "_" + hash
		rows = append(rows, row{ID: id, Title: s.title, Author: s.author})
	}
	return rows, nil
}

func resolveDigestID(key string) string {
	if validDigest.MatchString(key) {
		return key
	}
	pos := strings.LastIndex(key, nameSeparator)
	if pos < 1 || strings.ContainsAny(key, "/\\") {
		return ""
	}
	suffix := key[pos+len(nameSeparator):]
	if validDigest.MatchString(suffix) {
		return suffix
	}
	return ""
}

func (api *apiClient) digestEPUB(ctx context.Context, id string) ([]byte, error) {
	m := validDigest.FindStringSubmatch(id)
	if m == nil {
		return nil, fail(404, "Unknown digest.")
	}
	kind, code := m[1], m[2]
	label := code
	if parsed, err := time.Parse("20060102", code); err == nil {
		label = parsed.Format("Jan 2")
	}
	titles := map[string]string{
		"queue":       "Queue Digest",
		"starred":     "Starred Digest",
		"newsletters": "Newsletters Digest",
	}
	q := url.Values{"status": {"queue"}, "content_type": {"article,newsletter"}, "order": {"library_position"}, "limit": {"15"}}
	if kind == "starred" {
		q.Set("status", "all")
		q.Set("is_favorite", "true")
	}
	if kind == "newsletters" {
		q.Set("content_type", "newsletter")
	}
	var page struct {
		Results *[]item `json:"results"`
	}
	if err := api.get(ctx, "/items", q, &page); err != nil {
		return nil, err
	}
	if page.Results == nil {
		return nil, fail(502, "Matter returned an incomplete list. Reopen it on the reader.")
	}
	var collected []item
	totalMarkdown := 0
	oversized := false
	for _, row := range *page.Results {
		if len(collected) >= digestMaxItems || totalMarkdown == digestMaxMarkdown {
			break
		}
		if !validID.MatchString(row.ID) || row.Processing == "processing" {
			continue
		}
		var full item
		if err := api.get(ctx, "/items/"+row.ID, url.Values{"include": {"markdown"}}, &full); err != nil {
			var p *problem
			if errors.As(err, &p) && p.status == 404 {
				continue
			}
			return nil, err
		}
		if full.ID != row.ID || strings.TrimSpace(full.Markdown) == "" {
			continue
		}
		if totalMarkdown+len(full.Markdown) > digestMaxMarkdown {
			if len(collected) == 0 {
				oversized = true
				continue
			}
			break
		}
		collected = append(collected, full)
		totalMarkdown += len(full.Markdown)
	}
	if len(collected) == 0 {
		if oversized {
			return nil, fail(413, "These articles exceed the 180 KiB digest limit. Fetch them individually.")
		}
		return nil, fail(404, "No readable articles found for this digest.")
	}
	return makeDigestEPUB(id, titles[kind]+" · "+label, collected)
}

func (api *apiClient) currentEPUB(ctx context.Context, id string) ([]byte, error) {
	var i item
	if err := api.get(ctx, "/items/"+id, url.Values{"include": {"markdown"}}, &i); err != nil {
		return nil, err
	}
	if i.ID != id {
		return nil, errors.New("Matter returned a different article. Refresh the list and retry.")
	}
	if strings.TrimSpace(i.Markdown) == "" {
		if i.Processing == "processing" {
			return nil, fail(409, "Matter is still preparing this article. Try it again later.")
		}
		return nil, fail(422, "Matter has no readable text for this item. Open it in Matter to check the original.")
	}
	return makeEPUB(i)
}

type tagShelf struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// The firmware accepts 64 fetched shelves and a 16 KiB JSON index.
func (c *apiClient) tags(ctx context.Context) ([]tagShelf, error) {
	var page struct {
		Results *[]struct{ ID, Name string } `json:"results"`
	}
	if err := c.get(ctx, "/tags", url.Values{"limit": {"64"}}, &page); err != nil {
		return nil, err
	}
	if page.Results == nil {
		return nil, fail(502, "Matter returned an incomplete tag list. Reopen the catalog.")
	}
	shelves := []tagShelf{}
	// Include the encoder's trailing newline in the firmware's 16 KiB limit.
	size := len(`{"lists":[]}`) + 1
	for _, tag := range *page.Results {
		if !validTag.MatchString(tag.ID) || strings.TrimSpace(tag.Name) == "" {
			continue
		}
		title := "Tag · " + strings.TrimSpace(tag.Name)
		runes := []rune(title)
		if len(runes) > 60 {
			title = string(runes[:59]) + "…"
		}
		entry := tagShelf{tag.ID, title}
		data, _ := json.Marshal(entry)
		size += len(data)
		if len(shelves) > 0 {
			size++ // comma
		}
		if size > 16*1024 {
			break
		}
		shelves = append(shelves, entry)
		if len(shelves) == 64 {
			break
		}
	}
	return shelves, nil
}
