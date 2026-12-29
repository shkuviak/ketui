package server

import (
	"context"
	"io"
	"io/fs"
	"net/http"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
)

func mapFS(files map[string]string) fs.FS {
	m := fstest.MapFS{}
	for k, v := range files {
		m[k] = &fstest.MapFile{Data: []byte(v)}
	}
	return m
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

const helloPath = "/ketui.v1.SystemService/Hello"

// rawHello posts a Connect JSON Hello with the given header tweaks and returns the status code.
func rawHello(t *testing.T, h *harness, mod func(*http.Request)) int {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, h.http.URL+helloPath, strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	if mod != nil {
		mod(req)
	}
	resp, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode
}

func TestSecurity(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	port := h.http.URL[strings.LastIndex(h.http.URL, ":")+1:]
	auth := func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+h.token) }

	cases := []struct {
		name string
		mod  func(*http.Request)
		want int
	}{
		{"no token", nil, http.StatusUnauthorized},
		{"bearer", auth, http.StatusOK},
		{"bearer lowercase scheme", func(r *http.Request) { r.Header.Set("Authorization", "bearer "+h.token) }, http.StatusOK},
		{"wrong bearer", func(r *http.Request) { r.Header.Set("Authorization", "Bearer nope") }, http.StatusUnauthorized},
		// The cookie holds a session ID from a login code, never the token itself.
		{"token as cookie", func(r *http.Request) { r.AddCookie(&http.Cookie{Name: SessionCookie, Value: h.token}) }, http.StatusUnauthorized},
		{"wrong cookie", func(r *http.Request) { r.AddCookie(&http.Cookie{Name: SessionCookie, Value: "x"}) }, http.StatusUnauthorized},
		{"localhost host", func(r *http.Request) { auth(r); r.Host = "localhost:" + port }, http.StatusOK},
		{"rebinding host", func(r *http.Request) { auth(r); r.Host = "evil.example:" + port }, http.StatusForbidden},
		{"wrong port host", func(r *http.Request) { auth(r); r.Host = "127.0.0.1:1" }, http.StatusForbidden},
		{"same origin", func(r *http.Request) { auth(r); r.Header.Set("Origin", "http://127.0.0.1:"+port) }, http.StatusOK},
		{"localhost origin", func(r *http.Request) { auth(r); r.Header.Set("Origin", "http://localhost:"+port) }, http.StatusOK},
		{"foreign origin", func(r *http.Request) { auth(r); r.Header.Set("Origin", "http://evil.example") }, http.StatusForbidden},
		{"dev origin without --dev", func(r *http.Request) { r.Header.Set("Origin", DevOrigin) }, http.StatusForbidden},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := rawHello(t, h, c.mod); got != c.want {
				t.Fatalf("status %d, want %d", got, c.want)
			}
		})
	}

	// /healthz needs nothing, not even a valid Host.
	req, _ := http.NewRequest(http.MethodGet, h.http.URL+"/healthz", nil)
	req.Host = "evil.example"
	resp, err := http.DefaultTransport.RoundTrip(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("healthz: %v %v", err, resp)
	}

	// The unix socket handler needs no token.
	resp, err = http.Post(h.sock.URL+helloPath, "application/json", strings.NewReader("{}"))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("socket hello: %v %v", err, resp.StatusCode)
	}
}

func TestDevOrigin(t *testing.T) {
	h := newHarness(t, harnessOpts{dev: true})
	bearer := func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+h.token) }
	if got := rawHello(t, h, func(r *http.Request) { r.Header.Set("Origin", DevOrigin); bearer(r) }); got != 200 {
		t.Fatalf("dev origin: %d", got)
	}
	if got := rawHello(t, h, func(r *http.Request) { r.Header.Set("Origin", DevOrigin); r.Host = "localhost:5173"; bearer(r) }); got != 200 {
		t.Fatalf("dev origin via vite proxy host: %d", got)
	}
	// Any local process can send this Origin: it never stands in for the token.
	if got := rawHello(t, h, func(r *http.Request) { r.Header.Set("Origin", DevOrigin); r.Host = "localhost:5173" }); got != 401 {
		t.Fatalf("dev origin without a token: %d", got)
	}
	if got := rawHello(t, h, nil); got != 401 {
		t.Fatalf("no origin still needs a token: %d", got)
	}
}

// loginCode asks the unix socket for a login code, as the launcher does.
func loginCode(t *testing.T, h *harness) string {
	t.Helper()
	c := ketuiv1connect.NewSystemServiceClient(http.DefaultClient, h.sock.URL)
	res, err := c.NewLoginCode(context.Background(), connect.NewRequest(&ketuiv1.NewLoginCodeRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	return res.Msg.Code
}

func TestLoginCode(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	h := newHarness(t, harnessOpts{static: map[string]string{"index.html": "<html>app</html>"}, now: func() time.Time { return now }})
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	get := func(url string, cookie *http.Cookie) *http.Response {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, url, nil)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		resp, err := noRedirect.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp
	}

	if resp := get(h.http.URL+"/?code=wrong", nil); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad code: %d", resp.StatusCode)
	}
	// The token is not a login code.
	if resp := get(h.http.URL+"/?code="+h.token, nil); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("token as code: %d", resp.StatusCode)
	}

	code := loginCode(t, h)
	resp := get(h.http.URL+"/?code="+code, nil)
	if resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != "/" {
		t.Fatalf("got %d %q", resp.StatusCode, resp.Header.Get("Location"))
	}
	var cookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == SessionCookie {
			cookie = c
		}
	}
	if cookie == nil || cookie.Value == h.token || cookie.Value == code || len(cookie.Value) != 64 || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode || cookie.Path != "/" {
		t.Fatalf("bad cookie: %+v", cookie)
	}
	if got := rawHello(t, h, func(r *http.Request) { r.AddCookie(cookie) }); got != 200 {
		t.Fatalf("cookie auth: %d", got)
	}

	// Single use: a second browser can't reuse the link; the signed-in one is sent home.
	if resp := get(h.http.URL+"/?code="+code, nil); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("spent code: %d", resp.StatusCode)
	}
	if resp := get(h.http.URL+"/?code="+code, cookie); resp.StatusCode != http.StatusFound {
		t.Fatalf("spent code, signed in: %d", resp.StatusCode)
	}

	// Expiry.
	late := loginCode(t, h)
	now = now.Add(LoginCodeTTL)
	if resp := get(h.http.URL+"/?code="+late, nil); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired code: %d", resp.StatusCode)
	}

	// Codes are only given on the unix socket, not to an authenticated TCP client.
	c := ketuiv1connect.NewSystemServiceClient(h.bearer(), h.http.URL)
	if _, err := c.NewLoginCode(context.Background(), connect.NewRequest(&ketuiv1.NewLoginCodeRequest{})); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("tcp NewLoginCode: %v", err)
	}
}

func TestSessionsBounded(t *testing.T) {
	now := time.Unix(0, 0)
	s := newSessions(func() time.Time { now = now.Add(time.Second); return now })
	var first string
	for i := 0; i < maxSessions+1; i++ {
		code, _, _ := s.newCode()
		id, ok := s.redeem(code)
		if !ok {
			t.Fatal("redeem")
		}
		if i == 0 {
			first = id
		}
	}
	if len(s.ids) != maxSessions || s.valid(first) {
		t.Fatalf("%d sessions, oldest valid %v", len(s.ids), s.valid(first))
	}
	for i := 0; i < 3*maxCodes; i++ {
		_, _, _ = s.newCode()
	}
	if len(s.codes) > maxCodes {
		t.Fatalf("%d codes", len(s.codes))
	}
}

func TestStaticFallback(t *testing.T) {
	h := newHarness(t, harnessOpts{static: map[string]string{
		"index.html":    "<html>app</html>",
		"assets/app.js": "console.log(1)",
	}})
	get := func(p string) (int, string) {
		resp, err := http.Get(h.http.URL + p)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	if c, b := get("/"); c != 200 || b != "<html>app</html>" {
		t.Fatalf("/: %d %q", c, b)
	}
	if c, b := get("/tabs/1"); c != 200 || b != "<html>app</html>" {
		t.Fatalf("fallback: %d %q", c, b)
	}
	if c, b := get("/assets/app.js"); c != 200 || b != "console.log(1)" {
		t.Fatalf("asset: %d %q", c, b)
	}
	// A missing chunk (stale tab after an upgrade) is a 404, never index.html.
	if c, b := get("/assets/LogsPane-deadbeef.js"); c != 404 || strings.Contains(b, "<html>") {
		t.Fatalf("missing asset: %d %q", c, b)
	}
}

func TestSecurityHeaders(t *testing.T) {
	h := newHarness(t, harnessOpts{static: map[string]string{
		"index.html":    "<html>app</html>",
		"assets/app.js": "console.log(1)",
	}})
	want := map[string]string{
		"Content-Security-Policy": "frame-ancestors 'none'",
		"X-Frame-Options":         "DENY",
		"X-Content-Type-Options":  "nosniff",
	}
	// The page, an asset, the expired sign-in page and a refused API call.
	for _, p := range []string{"/", "/assets/app.js", "/?code=wrong", helloPath} {
		resp, err := http.Get(h.http.URL + p)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		for k, v := range want {
			if got := resp.Header.Get(k); got != v {
				t.Errorf("%s: %s = %q, want %q", p, k, got, v)
			}
		}
	}
}

func TestHelloAndActivity(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := ketuiv1connect.NewSystemServiceClient(h.bearer(), h.http.URL)
	res, err := c.Hello(context.Background(), connect.NewRequest(&ketuiv1.HelloRequest{ClientVersion: "1.2.3"}))
	if err != nil {
		t.Fatal(err)
	}
	if !res.Msg.Compatible || res.Msg.BackendVersion != "1.2.3" || res.Msg.Protocol != 1 {
		t.Fatalf("hello: %v", res.Msg)
	}
	res, _ = c.Hello(context.Background(), connect.NewRequest(&ketuiv1.HelloRequest{ClientVersion: "9.9.9"}))
	if res.Msg.Compatible {
		t.Fatal("different release versions should be incompatible")
	}
	if h.srv.Activity().Idle(time.Second) {
		t.Fatal("should not be idle right after a call")
	}
	if !h.srv.Activity().Idle(0) || h.srv.Activity().Open() != 0 {
		t.Fatal("nothing should be in flight")
	}
}

func TestCompatible(t *testing.T) {
	cases := []struct {
		bv, cv string
		bp, cp int32
		want   bool
	}{
		{"1.0", "1.0", 1, 1, true},
		{"1.0", "1.1", 1, 1, false},
		{"dev", "1.1", 1, 1, true},
		{"1.0", "dev", 1, 1, true},
		{"dev", "dev", 1, 2, false},
	}
	for _, c := range cases {
		if got := Compatible(c.bv, c.bp, c.cv, c.cp); got != c.want {
			t.Errorf("Compatible(%q,%d,%q,%d) = %v", c.bv, c.bp, c.cv, c.cp, got)
		}
	}
}
