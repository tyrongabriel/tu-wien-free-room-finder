package tiss

import (
	"context"
	"fmt"
	"io"
	"math"
	"math/rand"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	DefaultBaseURL = "https://tiss.tuwien.ac.at/events"
	UserAgent      = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

// UpstreamError mirrors the JS TissUpstreamError.
type UpstreamError struct {
	Status      int
	RateLimited bool
	Retryable   bool
	Message     string
	Err         error
}

func (e *UpstreamError) Error() string {
	if e == nil {
		return "TISS upstream error"
	}
	if e.Message != "" {
		if e.Status != 0 && !strings.Contains(e.Message, "HTTP ") && !strings.Contains(e.Message, fmt.Sprintf("HTTP %d", e.Status)) {
			return fmt.Sprintf("%s (HTTP %d)", e.Message, e.Status)
		}
		return e.Message
	}
	if e.Status != 0 {
		return fmt.Sprintf("TISS returned HTTP %d", e.Status)
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return "TISS upstream error"
}

func (e *UpstreamError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

func newUpstreamError(status int, rateLimited, retryable bool, err error, format string, args ...any) *UpstreamError {
	return &UpstreamError{
		Status:      status,
		RateLimited: rateLimited,
		Retryable:   retryable,
		Message:     fmt.Sprintf(format, args...),
		Err:         err,
	}
}

// IsRateLimited reports whether err is a rate-limit UpstreamError.
func IsRateLimited(err error) bool {
	var ue *UpstreamError
	if asUpstream(err, &ue) {
		return ue.RateLimited
	}
	return false
}

// IsRetryable reports whether err should be retried with a fresh session.
// Non-UpstreamError errors are treated as retryable (mirroring JS, where
// only TissUpstreamError with retryable===false / rateLimited short-circuits).
func IsRetryable(err error) bool {
	var ue *UpstreamError
	if asUpstream(err, &ue) {
		if ue.RateLimited {
			return false
		}
		return ue.Retryable
	}
	return true
}

func asUpstream(err error, target **UpstreamError) bool {
	// small wrapper to avoid importing errors in multiple places
	type causer interface{ Unwrap() error }
	for err != nil {
		if ue, ok := err.(*UpstreamError); ok {
			*target = ue
			return true
		}
		u, ok := err.(causer)
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}

func rateLimitCooldownError(remaining time.Duration) *UpstreamError {
	secs := int64(math.Ceil(remaining.Seconds()))
	if secs < 0 {
		secs = 0
	}
	return &UpstreamError{
		Status:      429,
		RateLimited: true,
		Retryable:   false,
		Message:     fmt.Sprintf("TISS rate limit cooldown active; retry in %ds", secs),
	}
}

// Limiter is the global (per-Client) throttle shared across sessions.
type Limiter struct {
	mu               sync.Mutex
	minInterval      time.Duration
	nextRequestAt    time.Time
	rateLimitedUntil time.Time
}

func NewLimiter(minInterval time.Duration) *Limiter {
	if minInterval < 0 {
		minInterval = 0
	}
	return &Limiter{minInterval: minInterval}
}

func (l *Limiter) MinInterval() time.Duration {
	if l == nil {
		return 0
	}
	return l.minInterval
}

// Wait blocks until this goroutine's allocated slot, respecting cooldown and ctx.
func (l *Limiter) Wait(ctx context.Context) error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	if until := l.rateLimitedUntil; !until.IsZero() && time.Now().Before(until) {
		l.mu.Unlock()
		return rateLimitCooldownError(time.Until(until))
	}
	if l.minInterval <= 0 {
		l.mu.Unlock()
		return nil
	}
	now := time.Now()
	scheduled := l.nextRequestAt
	if scheduled.Before(now) {
		scheduled = now
	}
	l.nextRequestAt = scheduled.Add(l.minInterval)
	wait := time.Until(scheduled)
	l.mu.Unlock()

	if wait > 0 {
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}

	l.mu.Lock()
	until := l.rateLimitedUntil
	l.mu.Unlock()
	if !until.IsZero() && time.Now().Before(until) {
		return rateLimitCooldownError(time.Until(until))
	}
	return nil
}

// SetRateLimited extends the cooldown until the given instant (if later).
func (l *Limiter) SetRateLimited(until time.Time) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if until.After(l.rateLimitedUntil) {
		l.rateLimitedUntil = until
	}
}

// RateLimitedUntil returns the current cooldown deadline (zero if none).
func (l *Limiter) RateLimitedUntil() time.Time {
	if l == nil {
		return time.Time{}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.rateLimitedUntil
}

func parseRetryAfter(value string) (time.Duration, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, false
	}
	if secs, err := strconv.ParseFloat(value, 64); err == nil {
		if secs < 0 {
			secs = 0
		}
		return time.Duration(secs * float64(time.Second)), true
	}
	if ts, err := http.ParseTime(value); err == nil {
		d := time.Until(ts)
		if d < 0 {
			d = 0
		}
		return d, true
	}
	return 0, false
}

// CookieJar is a manual cookie jar preserving insertion order.
type CookieJar struct {
	mu    sync.Mutex
	order []string
	m     map[string]string
}

func NewCookieJar() *CookieJar {
	return &CookieJar{m: make(map[string]string)}
}

func (j *CookieJar) Set(name, value string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if _, ok := j.m[name]; !ok {
		j.order = append(j.order, name)
	}
	j.m[name] = value
}

// SetFromHeader captures cookies from a Set-Cookie header value (single line).
func (j *CookieJar) SetFromHeader(line string) {
	pair := line
	if idx := strings.Index(pair, ";"); idx >= 0 {
		pair = pair[:idx]
	}
	sep := strings.Index(pair, "=")
	if sep > 0 {
		j.Set(strings.TrimSpace(pair[:sep]), strings.TrimSpace(pair[sep+1:]))
	}
}

func (j *CookieJar) SetFromHeaders(h http.Header) {
	for _, line := range h.Values("Set-Cookie") {
		j.SetFromHeader(line)
	}
}

func (j *CookieJar) Header() string {
	j.mu.Lock()
	defer j.mu.Unlock()
	parts := make([]string, 0, len(j.order))
	for _, name := range j.order {
		parts = append(parts, name+"="+j.m[name])
	}
	return strings.Join(parts, "; ")
}

// Config configures a Client.
type Config struct {
	BaseURL    string
	Throttle   time.Duration // minimum interval between request starts
	Timeout    time.Duration // per-request timeout; default 15s in NewClient if <=0 handled by caller cfg? see NewClient
	HTTPClient *http.Client
	Limiter    *Limiter
}

// Client holds shared state (limiter, http client) across sessions.
type Client struct {
	baseURL    string
	throttle   time.Duration
	timeout    time.Duration
	httpClient *http.Client
	limiter    *Limiter
}

func NewClient(cfg Config) *Client {
	base := strings.TrimSpace(cfg.BaseURL)
	if base == "" {
		base = DefaultBaseURL
	}
	base = strings.TrimSuffix(base, "/")
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	limiter := cfg.Limiter
	if limiter == nil {
		limiter = NewLimiter(cfg.Throttle)
	}
	var hc *http.Client
	if cfg.HTTPClient != nil {
		cp := *cfg.HTTPClient
		hc = &cp
	} else {
		hc = &http.Client{}
	}
	hc.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &Client{
		baseURL:    base,
		throttle:   cfg.Throttle,
		timeout:    timeout,
		httpClient: hc,
		limiter:    limiter,
	}
}

func (c *Client) BaseURL() string {
	if c == nil {
		return DefaultBaseURL
	}
	return c.baseURL
}

func (c *Client) Limiter() *Limiter {
	if c == nil {
		return nil
	}
	return c.limiter
}

func (c *Client) Timeout() time.Duration {
	if c == nil {
		return 15 * time.Second
	}
	return c.timeout
}

// NewSession creates a session wired to this client (shared limiter).
func (c *Client) NewSession() *Session {
	if c == nil {
		c = NewClient(Config{})
	}
	dswid := strconv.Itoa(1000 + rand.Intn(9000)) // 1000-9999
	dsrid := strconv.Itoa(rand.Intn(999))         // 0-998
	jar := NewCookieJar()
	jar.Set(fmt.Sprintf("dsrwid-%s", dsrid), dswid)
	return &Session{
		client: c,
		jar:    jar,
		dswid:  dswid,
		dsrid:  dsrid,
	}
}

// NewSession is a convenience: create a new Client from cfg and a session from it.
func NewSession(cfg Config) *Session {
	return NewClient(cfg).NewSession()
}

// Field is one ordered form field.
type Field struct {
	Key   string
	Value string
}

// Fields preserves insertion order like JS URLSearchParams from an object.
type Fields []Field

func (f Fields) Encode() string {
	parts := make([]string, 0, len(f))
	for _, field := range f {
		parts = append(parts, url.QueryEscape(field.Key)+"="+url.QueryEscape(field.Value))
	}
	return strings.Join(parts, "&")
}

func (f Fields) Get(key string) (string, bool) {
	for _, field := range f {
		if field.Key == key {
			return field.Value, true
		}
	}
	return "", false
}

func (f Fields) Has(key string) bool {
	_, ok := f.Get(key)
	return ok
}

func (f Fields) Set(key, value string) Fields {
	for i := range f {
		if f[i].Key == key {
			f[i].Value = value
			return f
		}
	}
	return append(f, Field{Key: key, Value: value})
}

// Page is a fetched page.
type Page struct {
	Text string
	URL  string
}

// Session is a TISS session with its own cookie jar and ViewState.
type Session struct {
	client    *Client
	jar       *CookieJar
	dswid     string
	dsrid     string
	viewState string
}

func (s *Session) Dswid() string     { return s.dswid }
func (s *Session) Dsrid() string     { return s.dsrid }
func (s *Session) ViewState() string { return s.viewState }
func (s *Session) SetViewState(v string) {
	s.viewState = v
}
func (s *Session) Client() *Client { return s.client }

func (s *Session) clientOrDefault() *Client {
	if s.client != nil {
		return s.client
	}
	return NewClient(Config{})
}

func (s *Session) buildURL(requestPath string, query url.Values) string {
	base := strings.TrimSuffix(s.clientOrDefault().BaseURL(), "/")
	p := requestPath
	if strings.HasPrefix(p, "/events/") {
		p = strings.TrimPrefix(p, "/events/")
		if !strings.HasPrefix(p, "/") {
			p = "/" + p
		}
	} else if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	u := base + p
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	return u
}

func (s *Session) origin() string {
	base := s.clientOrDefault().BaseURL()
	if parsed, err := url.Parse(base); err == nil && parsed.Scheme != "" && parsed.Host != "" {
		return parsed.Scheme + "://" + parsed.Host
	}
	return base
}

func cloneQuery(q url.Values) url.Values {
	out := make(url.Values, len(q))
	for k, vs := range q {
		cp := make([]string, len(vs))
		copy(cp, vs)
		out[k] = cp
	}
	return out
}

func (s *Session) fetchWithRetry(ctx context.Context, method, urlStr string, body []byte, headers http.Header) (string, error) {
	client := s.clientOrDefault()
	var lastErr error

	for attempt := 0; attempt < 2; attempt++ {
		if err := client.limiter.Wait(ctx); err != nil {
			return "", err
		}

		reqCtx := ctx
		var cancel context.CancelFunc
		if client.timeout > 0 {
			reqCtx, cancel = context.WithTimeout(ctx, client.timeout)
		}

		var bodyReader io.Reader
		if body != nil {
			bodyReader = strings.NewReader(string(body))
		}
		req, err := http.NewRequestWithContext(reqCtx, method, urlStr, bodyReader)
		if err != nil {
			if cancel != nil {
				cancel()
			}
			return "", newUpstreamError(0, false, false, err, "TISS request failed: %v", err)
		}
		if headers != nil {
			req.Header = headers.Clone()
		}

		resp, err := client.httpClient.Do(req)
		if err != nil {
			if cancel != nil {
				cancel()
			}
			lastErr = err
			if attempt == 0 {
				continue
			}
			return "", newUpstreamError(0, false, true, err, "TISS request failed: %v", err)
		}

		// Capture cookies from every response.
		s.jar.SetFromHeaders(resp.Header)

		status := resp.StatusCode

		if status == http.StatusTooManyRequests {
			retryAfter, ok := parseRetryAfter(resp.Header.Get("Retry-After"))
			if !ok {
				retryAfter = 60 * time.Second
			}
			client.limiter.SetRateLimited(time.Now().Add(retryAfter))
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if cancel != nil {
				cancel()
			}
			secs := int64(math.Ceil(retryAfter.Seconds()))
			if secs < 0 {
				secs = 0
			}
			return "", &UpstreamError{
				Status:      429,
				RateLimited: true,
				Retryable:   false,
				Message:     fmt.Sprintf("TISS rate limited the request (HTTP 429); pausing for %ds", secs),
			}
		}

		if status >= 300 && status < 400 {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if cancel != nil {
				cancel()
			}
			return "", newUpstreamError(status, false, false, nil, "TISS redirected with HTTP %d", status)
		}

		if status >= 500 {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if cancel != nil {
				cancel()
			}
			if attempt == 0 {
				continue
			}
			return "", newUpstreamError(status, false, true, nil, "TISS returned HTTP %d", status)
		}

		if status >= 400 {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if cancel != nil {
				cancel()
			}
			return "", newUpstreamError(status, false, false, nil, "TISS returned HTTP %d", status)
		}

		// Success: read body.
		data, readErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if cancel != nil {
			cancel()
		}
		if readErr != nil {
			lastErr = readErr
			if attempt == 0 {
				continue
			}
			return "", newUpstreamError(0, false, true, readErr, "TISS request failed: %v", readErr)
		}
		return string(data), nil
	}

	if lastErr != nil {
		return "", newUpstreamError(0, false, true, lastErr, "TISS request failed: %v", lastErr)
	}
	return "", newUpstreamError(0, false, true, nil, "TISS request failed")
}

func (s *Session) rawGet(ctx context.Context, requestPath string, query url.Values, sendCookies bool) (Page, error) {
	urlStr := s.buildURL(requestPath, query)
	headers := make(http.Header)
	headers.Set("User-Agent", UserAgent)
	headers.Set("Accept-Language", "de")
	headers.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	if sendCookies {
		if cookie := s.jar.Header(); cookie != "" {
			headers.Set("Cookie", cookie)
		}
	}
	text, err := s.fetchWithRetry(ctx, http.MethodGet, urlStr, nil, headers)
	if err != nil {
		return Page{}, err
	}
	return Page{Text: text, URL: urlStr}, nil
}

// Bootstrap performs the two-step session bootstrap.
func (s *Session) Bootstrap(ctx context.Context, requestPath string, query url.Values) (Page, error) {
	if _, err := s.rawGet(ctx, requestPath, query, false); err != nil {
		return Page{}, err
	}
	q := cloneQuery(query)
	q.Set("dswid", s.dswid)
	q.Set("dsrid", s.dsrid)
	page, err := s.rawGet(ctx, requestPath, q, true)
	if err != nil {
		return Page{}, err
	}
	if IsLoading(page.Text) {
		return Page{}, newUpstreamError(0, false, true, nil, "TISS session bootstrap returned the loading page")
	}
	vs := ExtractViewState(page.Text)
	if vs == "" {
		return Page{}, newUpstreamError(0, false, true, nil, "TISS page did not contain a ViewState")
	}
	s.viewState = vs
	return page, nil
}

// Get fetches a page with dswid/dsrid, updating ViewState if present.
func (s *Session) Get(ctx context.Context, requestPath string, query url.Values) (Page, error) {
	q := cloneQuery(query)
	q.Set("dswid", s.dswid)
	q.Set("dsrid", s.dsrid)
	page, err := s.rawGet(ctx, requestPath, q, true)
	if err != nil {
		return Page{}, err
	}
	if IsLoading(page.Text) {
		return Page{}, newUpstreamError(0, false, true, nil, "TISS returned the loading page")
	}
	if vs := ExtractViewState(page.Text); vs != "" {
		s.viewState = vs
	}
	return page, nil
}

// PostForm posts urlencoded fields (ordered) like the JS partial/ajax POST.
func (s *Session) PostForm(ctx context.Context, requestPath string, fields Fields, referer string) (Page, error) {
	urlStr := s.buildURL(requestPath, nil)
	bodyFields := make(Fields, len(fields))
	copy(bodyFields, fields)
	if !bodyFields.Has("jakarta.faces.ClientWindow") {
		bodyFields = append(bodyFields, Field{Key: "jakarta.faces.ClientWindow", Value: s.dswid})
	}
	body := bodyFields.Encode()

	headers := make(http.Header)
	headers.Set("User-Agent", UserAgent)
	headers.Set("Accept-Language", "de")
	headers.Set("Accept", "application/xml, text/xml, */*; q=0.01")
	headers.Set("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
	headers.Set("Faces-Request", "partial/ajax")
	headers.Set("X-Requested-With", "XMLHttpRequest")
	headers.Set("Origin", s.origin())
	if cookie := s.jar.Header(); cookie != "" {
		headers.Set("Cookie", cookie)
	}
	if referer != "" {
		headers.Set("Referer", referer)
	}

	text, err := s.fetchWithRetry(ctx, http.MethodPost, urlStr, []byte(body), headers)
	if err != nil {
		return Page{}, err
	}
	if vs := ExtractViewState(text); vs != "" {
		s.viewState = vs
	}
	return Page{Text: text, URL: urlStr}, nil
}
