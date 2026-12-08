package server

import (
	"io/fs"
	"net/http"
	"path"
	"strings"
)

// staticHandler serves the SPA from Options.Static, falling back to index.html for unknown paths
// (client-side routes) but not for missing files under assets/.
func (s *Server) staticHandler() http.Handler {
	fsys := s.opts.Static
	if fsys == nil {
		return http.NotFoundHandler()
	}
	files := http.FileServerFS(fsys)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if name != "" {
			if fi, err := fs.Stat(fsys, name); err == nil && !fi.IsDir() {
				if strings.HasPrefix(name, "assets/") {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				}
				files.ServeHTTP(w, r)
				return
			}
		}
		// A missing hashed asset (e.g. a lazy chunk requested by a tab loaded before an upgrade)
		// must be a 404, not index.html: HTML served as JS fails in confusing ways.
		if strings.HasPrefix(name, "assets/") {
			w.Header().Set("Cache-Control", "no-store")
			http.NotFound(w, r)
			return
		}
		data, err := fs.ReadFile(fsys, "index.html")
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(data)
	})
}
