package server

import (
	"crypto/subtle"
	"net/http"
	"strconv"
	"strings"
)

// SessionCookie is the cookie that carries the session token.
const SessionCookie = "ketui_session"

// DevOrigin is the Vite dev server, accepted in --dev mode. Its requests still need the token: the
// Vite proxy adds it from backend.json (web/vite.config.ts). An Origin header proves nothing outside
// a browser, so it never replaces authentication.
const DevOrigin = "http://localhost:5173"

// security implements technical-specs §4.1 for the TCP listener.
type security struct {
	token string
	port  func() int
	dev   bool
	next  http.Handler
}

func (h *security) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if path == "/healthz" {
		h.next.ServeHTTP(w, r)
		return
	}
	api := isAPIPath(path)
	bootstrap := path == "/" && r.URL.Query().Has("token")

	// Static assets need neither checks nor auth: they contain no data.
	if !api && !bootstrap {
		h.next.ServeHTTP(w, r)
		return
	}

	if !h.hostAllowed(r.Host) {
		http.Error(w, "forbidden host", http.StatusForbidden)
		return
	}
	origin := r.Header.Get("Origin")
	devOrigin := h.dev && isDevOrigin(origin)
	if origin != "" && !devOrigin && !h.originAllowed(origin) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}

	if bootstrap {
		if !h.tokenOK(r.URL.Query().Get("token")) {
			http.Error(w, "invalid token", http.StatusUnauthorized)
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name:     SessionCookie,
			Value:    h.token,
			Path:     "/",
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
		})
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}

	if !h.authenticated(r) {
		http.Error(w, "unauthenticated", http.StatusUnauthorized)
		return
	}
	h.next.ServeHTTP(w, r)
}

func (h *security) authenticated(r *http.Request) bool {
	if c, err := r.Cookie(SessionCookie); err == nil && h.tokenOK(c.Value) {
		return true
	}
	if a := r.Header.Get("Authorization"); len(a) > 7 && strings.EqualFold(a[:7], "bearer ") {
		return h.tokenOK(strings.TrimSpace(a[7:]))
	}
	return false
}

func (h *security) tokenOK(t string) bool {
	if h.token == "" || t == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(t), []byte(h.token)) == 1
}

func (h *security) hostAllowed(host string) bool {
	p := strconv.Itoa(h.port())
	if host == "127.0.0.1:"+p || host == "localhost:"+p {
		return true
	}
	// The Vite dev server proxies without rewriting Host.
	return h.dev && (host == "localhost:5173" || host == "127.0.0.1:5173")
}

func (h *security) originAllowed(origin string) bool {
	p := strconv.Itoa(h.port())
	return origin == "http://127.0.0.1:"+p || origin == "http://localhost:"+p
}

func isDevOrigin(origin string) bool {
	return origin == DevOrigin || origin == "http://127.0.0.1:5173"
}
