package daemon

import (
	"fmt"
	"html"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// RedirectFile is the page in the runtime dir that sends the browser to the login URL.
const RedirectFile = "open.html"

// writeRedirect writes a 0600 page that redirects to u and returns its file:// URL. Opening that
// instead of u keeps the login code out of the argv of xdg-open/open and of the browser, which
// other users of the machine can read (ps, /proc). The code it holds works once, briefly.
func writeRedirect(dir, u string) (string, error) {
	p := filepath.Join(dir, RedirectFile)
	tmp, err := os.CreateTemp(dir, ".open-*.html")
	if err != nil {
		return "", fmt.Errorf("writing the browser redirect: %w", err)
	}
	a := html.EscapeString(u)
	page := `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">` +
		`<meta http-equiv="refresh" content="0;url=` + a + `"><title>KETUI</title></head>` +
		`<body><p><a href="` + a + `">Open KETUI</a></p></body></html>`
	_, werr := tmp.WriteString(page)
	cerr := tmp.Close()
	if werr == nil {
		werr = cerr
	}
	if werr == nil {
		werr = os.Rename(tmp.Name(), p) // CreateTemp makes it 0600
	}
	if werr != nil {
		_ = os.Remove(tmp.Name())
		return "", fmt.Errorf("writing the browser redirect: %w", werr)
	}
	return fileURL(p), nil
}

func fileURL(p string) string {
	p = filepath.ToSlash(p)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p // C:/… on Windows
	}
	return (&url.URL{Scheme: "file", Path: p}).String()
}
