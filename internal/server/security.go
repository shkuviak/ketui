package server

import (
	"crypto/subtle"
	"net/http"
	"strconv"
	"strings"
)

// SessionCookie is the cookie that carries a browser's session ID (never the Backend's token).
const SessionCookie = "ketui_session"

// DevOrigin is the Vite dev server, accepted in --dev mode. Its requests still need the token: the
// Vite proxy adds it from backend.json (web/vite.config.ts). An Origin header proves nothing outside
// a browser, so it never replaces authentication.
const DevOrigin = "http://localhost:5173"

// security implements technical-specs §4.1 for the TCP listener.
type security struct {
	token string // the Backend's token: Authorization: Bearer only
	sess  *sessions
	port  func() int
	dev   bool
	next  http.Handler
}

func (h *security) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	setSecurityHeaders(w.Header())
	path := r.URL.Path
	if path == "/healthz" {
		h.next.ServeHTTP(w, r)
		return
	}
	api := isAPIPath(path)
	bootstrap := path == "/" && r.URL.Query().Has("code")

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
		id, ok := h.sess.redeem(r.URL.Query().Get("code"))
		if !ok {
			// A spent link reopened (history, a reload) by a browser that is signed in already.
			if h.sessionOK(r) {
				http.Redirect(w, r, "/", http.StatusFound)
				return
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(expiredPage))
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name:     SessionCookie,
			Value:    id,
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

// setSecurityHeaders forbids framing and content sniffing. SameSite ignores ports, so a page on
// another port of 127.0.0.1 (a port-forwarded pod) could otherwise frame a signed-in KETUI and
// steal clicks and keys.
func setSecurityHeaders(h http.Header) {
	h.Set("Content-Security-Policy", "frame-ancestors 'none'")
	h.Set("X-Frame-Options", "DENY")
	h.Set("X-Content-Type-Options", "nosniff")
}

func (h *security) authenticated(r *http.Request) bool {
	if h.sessionOK(r) {
		return true
	}
	if a := r.Header.Get("Authorization"); len(a) > 7 && strings.EqualFold(a[:7], "bearer ") {
		return h.tokenOK(strings.TrimSpace(a[7:]))
	}
	return false
}

func (h *security) sessionOK(r *http.Request) bool {
	c, err := r.Cookie(SessionCookie)
	return err == nil && h.sess.valid(c.Value)
}

const expiredPage = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>KETUI</title></head>
<body style="font:15px system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1rem;color:#333">
<h1 style="font-size:1.2rem">This sign-in link has expired or was already used</h1>
<p>Links that open KETUI work once, for 2 minutes. Run <code>ketui</code> again to open it.</p>
</body></html>`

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
