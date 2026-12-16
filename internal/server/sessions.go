package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"sync"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	ketuiv1 "ketui/gen/ketui/v1"
)

const (
	// LoginCodeTTL is how long a login code works: long enough to paste a printed URL.
	LoginCodeTTL = 2 * time.Minute
	// maxSessions bounds the browser sessions kept; the oldest goes first.
	maxSessions = 64
	maxCodes    = 16
)

// sessions holds browser sign-in (technical-specs §4.1). The launcher gets a single-use login
// code over the unix socket; GET /?code= swaps it for a random session ID, which becomes the
// cookie. Neither is the Backend's token, which stays out of URLs, argv and the browser.
// Only SHA-256 hashes are kept, so a map lookup leaks no timing about the secret itself.
type sessions struct {
	mu    sync.Mutex
	now   func() time.Time
	codes map[[32]byte]time.Time // code hash → expiry
	ids   map[[32]byte]time.Time // session hash → created
}

func newSessions(now func() time.Time) *sessions {
	return &sessions{now: now, codes: map[[32]byte]time.Time{}, ids: map[[32]byte]time.Time{}}
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// newCode returns a fresh login code and when it expires.
func (s *sessions) newCode() (string, time.Time, error) {
	code, err := randomHex(32)
	if err != nil {
		return "", time.Time{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for h, exp := range s.codes {
		if !now.Before(exp) {
			delete(s.codes, h)
		}
	}
	evictOldest(s.codes, maxCodes-1)
	exp := now.Add(LoginCodeTTL)
	s.codes[sha256.Sum256([]byte(code))] = exp
	return code, exp, nil
}

// redeem spends a login code and returns a new session ID; ok is false for an unknown, spent or
// expired code.
func (s *sessions) redeem(code string) (id string, ok bool) {
	if code == "" {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	h := sha256.Sum256([]byte(code))
	exp, found := s.codes[h]
	if !found {
		return "", false
	}
	delete(s.codes, h)
	if !s.now().Before(exp) {
		return "", false
	}
	id, err := randomHex(32)
	if err != nil {
		return "", false
	}
	evictOldest(s.ids, maxSessions-1)
	s.ids[sha256.Sum256([]byte(id))] = s.now()
	return id, true
}

// valid reports whether a session ID is live.
func (s *sessions) valid(id string) bool {
	if id == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.ids[sha256.Sum256([]byte(id))]
	return ok
}

// evictOldest drops the entries with the smallest times until at most keep remain.
func evictOldest(m map[[32]byte]time.Time, keep int) {
	for len(m) > keep {
		var oldest [32]byte
		var t time.Time
		first := true
		for h, v := range m {
			if first || v.Before(t) {
				oldest, t, first = h, v, false
			}
		}
		delete(m, oldest)
	}
}

type trustedKey struct{}

// withTrusted marks requests that came in over the unix socket.
func withTrusted(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), trustedKey{}, true)))
	})
}

func trusted(ctx context.Context) bool {
	v, _ := ctx.Value(trustedKey{}).(bool)
	return v
}

func (s *Server) NewLoginCode(ctx context.Context, _ *connect.Request[ketuiv1.NewLoginCodeRequest]) (*connect.Response[ketuiv1.NewLoginCodeResponse], error) {
	if !trusted(ctx) {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("login codes are only given on the unix socket"))
	}
	code, exp, err := s.sess.newCode()
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&ketuiv1.NewLoginCodeResponse{Code: code, Expires: timestamppb.New(exp)}), nil
}
