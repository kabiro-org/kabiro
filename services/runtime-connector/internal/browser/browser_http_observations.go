package browser

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	browserHTTPHistorySize      = 64
	browserHTTPPageSize         = 8
	maxBrowserObservationCursor = 9_007_199_254_740_991
)

var sameSiteLabels = map[http.SameSite]string{
	http.SameSiteDefaultMode: "default-or-invalid",
	http.SameSiteLaxMode:     "lax",
	http.SameSiteStrictMode:  "strict",
	http.SameSiteNoneMode:    "none",
}

type browserCookieAttributes struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	Domain      string `json:"domain"`
	HTTPOnly    bool   `json:"httpOnly"`
	Secure      bool   `json:"secure"`
	SameSite    string `json:"sameSite"`
	Partitioned bool   `json:"partitioned"`
	MaxAge      int    `json:"maxAge"`
	ExpiresAt   string `json:"expiresAt,omitempty"`
	Valid       bool   `json:"valid"`
	Unparsed    bool   `json:"unparsedAttributes"`
}

type browserCORSAttributes struct {
	AppAllowOrigin       string `json:"appAllowOrigin"`
	BrowserAllowOrigin   string `json:"browserAllowOrigin"`
	AllowCredentials     string `json:"allowCredentials"`
	VaryOrigin           bool   `json:"varyOrigin"`
	AllowOriginHeaders   int    `json:"allowOriginHeaders"`
	BrowserOriginHeaders int    `json:"browserOriginHeaders"`
	CredentialHeaders    int    `json:"credentialHeaders"`
}

type browserHTTPObservation struct {
	Sequence             uint64                    `json:"sequence"`
	ObservedAt           string                    `json:"observedAt"`
	App                  string                    `json:"app"`
	Method               string                    `json:"method"`
	Path                 string                    `json:"path"`
	RequestOrigin        string                    `json:"requestOrigin"`
	Status               int                       `json:"status"`
	CORS                 browserCORSAttributes     `json:"cors"`
	Cookies              []browserCookieAttributes `json:"cookies"`
	OmittedCookieHeaders int                       `json:"omittedCookieHeaders"`
}

type browserHTTPHistory struct {
	mu       sync.Mutex
	sequence uint64
	records  []browserHTTPObservation
}

type browserHTTPObservationPage struct {
	Observations     []browserHTTPObservation `json:"observations"`
	NextAfter        uint64                   `json:"nextAfter"`
	HistoryTruncated bool                     `json:"historyTruncated"`
	More             bool                     `json:"more"`
	Limits           string                   `json:"limits"`
}

func boundedBrowserHTTPPath(value string) string {
	if value == "" {
		return "/"
	}
	if len(value) > 512 || !strings.HasPrefix(value, "/") || strings.ContainsAny(value, "?#\r\n\x00") {
		return "[omitted invalid or oversized path]"
	}
	return value
}

func (proxy *browserAppProxy) safeObservationOrigin(value string) string {
	switch value {
	case "":
		return "absent"
	case "*", "null":
		return value
	}
	origin, err := url.Parse(value)
	if err != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" {
		return "redacted-or-invalid"
	}
	if _, ok := proxy.route(origin); !ok {
		return "redacted-or-invalid"
	}
	return browserOrigin(origin)
}

func (proxy *browserAppProxy) observeHTTP(route browserAppRoute, request *http.Request, response *http.Response, appAllowOrigin string, appOriginHeaders int) {
	record := browserHTTPObservation{
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano), App: route.app,
		Method: request.Method, Path: boundedBrowserHTTPPath(request.URL.EscapedPath()),
		RequestOrigin: proxy.safeObservationOrigin(request.Header.Get("Origin")),
		Status:        response.StatusCode, Cookies: []browserCookieAttributes{},
		CORS: browserCORSAttributes{
			AppAllowOrigin:       proxy.safeObservationOrigin(appAllowOrigin),
			BrowserAllowOrigin:   proxy.safeObservationOrigin(response.Header.Get("Access-Control-Allow-Origin")),
			AllowCredentials:     "absent",
			AllowOriginHeaders:   appOriginHeaders,
			BrowserOriginHeaders: len(response.Header.Values("Access-Control-Allow-Origin")),
			CredentialHeaders:    len(response.Header.Values("Access-Control-Allow-Credentials")),
		},
	}
	switch record.Method {
	case "GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE":
	default:
		record.Method = "OTHER"
	}
	if creds := response.Header.Get("Access-Control-Allow-Credentials"); creds == "true" {
		record.CORS.AllowCredentials = "true"
	} else if creds != "" {
		record.CORS.AllowCredentials = "invalid"
	}
	if record.CORS.AllowOriginHeaders > 1 {
		record.CORS.AppAllowOrigin = "multiple-or-invalid"
	}
	if record.CORS.BrowserOriginHeaders > 1 {
		record.CORS.BrowserAllowOrigin = "multiple-or-invalid"
	}
	if record.CORS.CredentialHeaders > 1 {
		record.CORS.AllowCredentials = "multiple-or-invalid"
	}
	for _, line := range response.Header.Values("Vary") {
		for _, name := range strings.Split(line, ",") {
			record.CORS.VaryOrigin = record.CORS.VaryOrigin || strings.EqualFold(strings.TrimSpace(name), "Origin")
		}
	}
	headers := response.Header.Values("Set-Cookie")
	record.OmittedCookieHeaders = len(headers)
	for i, raw := range headers {
		if i >= 4 {
			break
		}
		if len(raw) > 4096 {
			continue
		}
		cookie, err := http.ParseSetCookie(raw)
		if err != nil || len(cookie.Name) > 128 {
			continue
		}
		attrs := browserCookieAttributes{
			Name: cookie.Name, Path: cookie.Path, Domain: "host-only",
			HTTPOnly: cookie.HttpOnly, Secure: cookie.Secure, Partitioned: cookie.Partitioned,
			MaxAge: cookie.MaxAge, SameSite: "unspecified", Valid: cookie.Valid() == nil,
			Unparsed: len(cookie.Unparsed) > 0,
		}
		if label, ok := sameSiteLabels[cookie.SameSite]; ok {
			attrs.SameSite = label
		}
		if cookie.Path != "" {
			attrs.Path = boundedBrowserHTTPPath(cookie.Path)
		}
		if cookie.Domain != "" {
			attrs.Domain = "redacted-or-invalid"
			trimmed := strings.TrimPrefix(cookie.Domain, ".")
			for _, declared := range proxy.routes {
				if strings.EqualFold(trimmed, declared.target.Hostname()) ||
					strings.EqualFold(trimmed, strings.TrimPrefix(declared.origin, "http://")) {
					attrs.Domain = cookie.Domain
				}
			}
		}
		if !cookie.Expires.IsZero() {
			attrs.ExpiresAt = cookie.Expires.UTC().Format(time.RFC3339)
		}
		record.Cookies = append(record.Cookies, attrs)
		record.OmittedCookieHeaders--
	}
	proxy.observations.mu.Lock()
	defer proxy.observations.mu.Unlock()
	proxy.observations.sequence++
	record.Sequence = proxy.observations.sequence
	if len(proxy.observations.records) == browserHTTPHistorySize {
		copy(proxy.observations.records, proxy.observations.records[1:])
		proxy.observations.records[browserHTTPHistorySize-1] = record
	} else {
		proxy.observations.records = append(proxy.observations.records, record)
	}
}

func (proxy *browserAppProxy) observationPage(app string, after uint64) browserHTTPObservationPage {
	page := browserHTTPObservationPage{
		Observations: []browserHTTPObservation{}, NextAfter: after,
		Limits: "Ephemeral proxied HTTP responses only. Attributes do not prove browser cookie acceptance, an exhaustive write audit or traffic outside this browser. Omitted cookies and truncated history are unknown.",
	}
	proxy.observations.mu.Lock()
	defer proxy.observations.mu.Unlock()
	if records := proxy.observations.records; len(records) > 0 {
		page.HistoryTruncated = records[0].Sequence > after+1
	}
	bytes := 0
	for _, record := range proxy.observations.records {
		if record.Sequence <= after || record.App != app {
			continue
		}
		encoded, _ := json.Marshal(record)
		if len(page.Observations) == browserHTTPPageSize || bytes+len(encoded) > 24<<10 {
			page.More = true
			break
		}
		page.Observations = append(page.Observations, record)
		bytes += len(encoded)
		page.NextAfter = record.Sequence
	}
	if !page.More && proxy.observations.sequence > page.NextAfter {
		page.NextAfter = proxy.observations.sequence
	}
	return page
}
