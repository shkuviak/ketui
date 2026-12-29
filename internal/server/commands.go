package server

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/config"
)

// Custom commands (technical-specs §7.2): local programs run on a selected resource. The
// Frontend only sends a command id and a resource; the command line comes from the config store.

const (
	commandKillDelay   = 5 * time.Second // SIGTERM, then SIGKILL
	commandChunkSize   = 8 << 10
	commandOutputLimit = 4 << 20 // bytes streamed per run; the rest is dropped (the program keeps running)
)

// WatchCommands sends the commands, then again each time commands.yaml changes.
func (s *Server) WatchCommands(ctx context.Context, _ *connect.Request[ketuiv1.WatchCommandsRequest], stream *connect.ServerStream[ketuiv1.WatchCommandsResponse]) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var ch <-chan struct{}
	if s.opts.Config != nil {
		ch = s.opts.Config.Subscribe(ctx, config.TopicCommands)
	}
	for {
		if err := stream.Send(s.commandsResponse()); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case _, ok := <-ch:
			if !ok {
				return nil
			}
		}
	}
}

func (s *Server) commandsResponse() *ketuiv1.WatchCommandsResponse {
	res := &ketuiv1.WatchCommandsResponse{}
	if s.opts.Config == nil {
		return res
	}
	res.Error = s.opts.Config.CommandsError()
	res.Path = s.opts.Config.Path(config.CommandsFile)
	found := map[string]string{} // program -> "" if found, else the reason
	for _, c := range s.opts.Config.Commands() {
		reason, ok := found[c.Command]
		if !ok {
			if _, err := s.opts.LookPath(c.Command); err != nil {
				reason = fmt.Sprintf("%s not found on the Backend's PATH", c.Command)
			}
			found[c.Command] = reason
		}
		pc := &ketuiv1.Command{
			Id: c.ID, Label: c.Label, Description: c.Description, Key: c.Key,
			Command: c.Command, Args: c.Args, Mutating: c.Mutating, Confirm: c.Confirm,
			Output: c.Output, TimeoutSeconds: int32(c.Timeout / time.Second), Builtin: c.Builtin,
			Available: reason == "", UnavailableReason: reason,
		}
		for _, k := range c.Kinds {
			pc.Kinds = append(pc.Kinds, &ketuiv1.KindRef{Group: k.Group, Kind: k.Kind})
		}
		res.Commands = append(res.Commands, pc)
	}
	return res
}

// RunCommand runs a command on one resource and streams its output, then its exit.
func (s *Server) RunCommand(ctx context.Context, req *connect.Request[ketuiv1.RunCommandRequest], stream *connect.ServerStream[ketuiv1.RunCommandEvent]) error {
	ref := req.Msg.GetRef()
	if ref == nil || ref.GetContext() == "" || ref.GetName() == "" || ref.GetKind().GetKind() == "" {
		return invalidArg("ref with context, kind and name is required")
	}
	if s.opts.Config == nil {
		return connect.NewError(connect.CodeFailedPrecondition, errors.New("no commands configured"))
	}
	cmd, ok := s.opts.Config.Command(req.Msg.GetCommandId())
	if !ok {
		return invalidArg(fmt.Sprintf("unknown command %q", req.Msg.GetCommandId()))
	}
	if !cmd.AppliesTo(ref.GetKind().GetGroup(), ref.GetKind().GetKind()) {
		return invalidArg(fmt.Sprintf("command %s does not apply to %s", cmd.ID, ref.GetKind().GetKind()))
	}
	if err := refuseOptionLike(ref); err != nil {
		return err
	}
	path, err := s.opts.LookPath(cmd.Command)
	if err != nil {
		return connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("%s not found on the Backend's PATH", cmd.Command))
	}
	kubeconfig, cleanup := s.commandKubeconfig(ref.GetContext())
	defer cleanup()
	args, env, err := cmd.Render(s.commandVars(ctx, ref, kubeconfig))
	if err != nil {
		return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("command %s: %w", cmd.ID, err))
	}
	return s.runCommand(ctx, cmd, path, args, env, kubeconfig, ref, stream)
}

// refuseOptionLike refuses a ref with a value that starts with "-": rendered as an argument, the
// program would read it as an option (`kubectl delete {{.Resource}} {{.Name}}` on a Role named
// "--all"). Kubernetes allows such names for RBAC objects.
func refuseOptionLike(ref *ketuiv1.ResourceRef) error {
	for _, f := range []struct{ field, value string }{
		{"name", ref.GetName()},
		{"namespace", ref.GetNamespace()},
		{"context", ref.GetContext()},
		{"kind", ref.GetKind().GetKind()},
		{"group", ref.GetKind().GetGroup()},
		{"version", ref.GetKind().GetVersion()},
	} {
		if strings.HasPrefix(f.value, "-") {
			return invalidArg(fmt.Sprintf("commands cannot run on a resource whose %s starts with \"-\": %q", f.field, f.value))
		}
	}
	return nil
}

// commandKubeconfig is the KUBECONFIG of a command: the --kubeconfig file, or else a temporary
// file holding only the Context (KETUI merges several kubeconfig files, which kubectl would merge
// differently). "" leaves the environment alone.
func (s *Server) commandKubeconfig(contextName string) (string, func()) {
	if s.opts.Kubeconfig != "" || s.opts.Manager == nil {
		return s.opts.Kubeconfig, func() {}
	}
	b, err := s.opts.Manager.ContextKubeconfig(contextName)
	if err != nil {
		return "", func() {}
	}
	f, err := os.CreateTemp("", "ketui-kubeconfig-*.yaml") // mode 0600
	if err != nil {
		return "", func() {}
	}
	name := f.Name()
	_, werr := f.Write(b)
	if cerr := f.Close(); werr != nil || cerr != nil {
		_ = os.Remove(name)
		return "", func() {}
	}
	return name, func() { _ = os.Remove(name) }
}

func (s *Server) commandVars(ctx context.Context, ref *ketuiv1.ResourceRef, kubeconfig string) config.CommandVars {
	v := config.CommandVars{
		Name: ref.GetName(), Namespace: ref.GetNamespace(), Context: ref.GetContext(),
		Kind: ref.GetKind().GetKind(), Group: ref.GetKind().GetGroup(), Version: ref.GetKind().GetVersion(),
		Kubeconfig: kubeconfig,
	}
	if s.opts.Manager != nil {
		// Best effort: a local script may not need the cluster at all.
		rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if gvr, _, err := s.opts.Manager.ResolveKind(rctx, ref.GetContext(), ref.GetKind()); err == nil {
			v.Resource, v.Version = gvr.Resource, gvr.Version
			v.APIVersion = config.APIVersion(v.Group, v.Version)
		}
	}
	return v
}

type cmdChunk struct {
	text   string
	stderr bool
}

func (s *Server) runCommand(ctx context.Context, cmd *config.Command, path string, args, env []string, kubeconfig string, ref *ketuiv1.ResourceRef, stream *connect.ServerStream[ketuiv1.RunCommandEvent]) error {
	argv := append([]string{cmd.Command}, args...)
	if err := stream.Send(&ketuiv1.RunCommandEvent{Event: &ketuiv1.RunCommandEvent_Started{Started: &ketuiv1.CommandStarted{Argv: argv}}}); err != nil {
		return err
	}
	runCtx, cancel := context.WithTimeout(ctx, cmd.Timeout)
	defer cancel()

	c := exec.CommandContext(runCtx, path, args...)
	c.Env = os.Environ()
	if kubeconfig != "" {
		c.Env = append(c.Env, "KUBECONFIG="+kubeconfig)
	}
	c.Env = append(c.Env, env...)
	if home, err := os.UserHomeDir(); err == nil {
		c.Dir = home
	}
	// Own process group, so cancelling also stops what the program started.
	inOwnGroup(c)
	c.WaitDelay = commandKillDelay

	chunks := make(chan cmdChunk, 16)
	stdout, stderr := &chunkWriter{out: chunks}, &chunkWriter{out: chunks, stderr: true}
	c.Stdout, c.Stderr = stdout, stderr
	start := s.opts.Now()
	exit := func(code int, msg string) error {
		return stream.Send(&ketuiv1.RunCommandEvent{Event: &ketuiv1.RunCommandEvent_Exit{Exit: &ketuiv1.CommandExit{
			Code: int32(code), Error: msg, DurationMs: s.opts.Now().Sub(start).Milliseconds(),
		}}})
	}
	log := s.log.With("command", cmd.ID, "context", ref.GetContext(), "namespace", ref.GetNamespace(), "name", ref.GetName())
	if err := c.Start(); err != nil {
		log.Warn("command failed to start", "argv", argv, "err", err)
		return exit(-1, err.Error())
	}
	log.Info("command started", "argv", argv, "pid", c.Process.Pid)

	// Wait returns once the program exited and its output was copied (or WaitDelay after a
	// cancel, when a child still holds the pipes).
	var waitErr error
	go func() {
		waitErr = c.Wait()
		stdout.flush()
		stderr.flush()
		close(chunks)
	}()

	sent, truncated := 0, false
	var sendErr error
	for ch := range chunks {
		if sendErr != nil || truncated {
			continue // keep draining so the program never blocks on a full pipe
		}
		if sent+len(ch.text) > commandOutputLimit {
			truncated = true
			ch = cmdChunk{text: fmt.Sprintf("\n… output truncated after %d MiB\n", commandOutputLimit>>20), stderr: true}
		}
		sent += len(ch.text)
		sendErr = stream.Send(&ketuiv1.RunCommandEvent{Event: &ketuiv1.RunCommandEvent_Output{Output: &ketuiv1.CommandOutput{Text: ch.text, Stderr: ch.stderr}}})
		if sendErr != nil {
			cancel() // the client is gone: stop the program
		}
	}
	code := -1
	if c.ProcessState != nil {
		code = c.ProcessState.ExitCode()
	}
	msg := ""
	switch {
	case errors.Is(runCtx.Err(), context.DeadlineExceeded):
		msg = fmt.Sprintf("timed out after %s", cmd.Timeout)
	case ctx.Err() != nil || sendErr != nil:
		msg = "cancelled"
	case waitErr != nil && code == -1:
		msg = waitErr.Error()
	}
	log.Info("command ended", "code", code, "err", msg, "duration", s.opts.Now().Sub(start).Round(time.Millisecond))
	if sendErr != nil {
		return sendErr
	}
	return exit(code, msg)
}

// chunkWriter sends what a program writes as output chunks, keeping UTF-8 sequences whole.
// exec copies each stream from a single goroutine, so it needs no lock.
type chunkWriter struct {
	out    chan<- cmdChunk
	stderr bool
	carry  []byte
}

func (w *chunkWriter) Write(p []byte) (int, error) {
	data := append(w.carry, p...)
	cut := len(data)
	// Hold back an incomplete trailing rune (at most 3 bytes).
	for i := 1; i <= 3 && i <= len(data); i++ {
		if b := data[len(data)-i]; b&0xC0 != 0x80 { // a rune start (or ASCII)
			if !utf8.FullRune(data[len(data)-i:]) {
				cut = len(data) - i
			}
			break
		}
	}
	w.carry = append([]byte(nil), data[cut:]...)
	for len(data[:cut]) > 0 {
		n := min(cut, commandChunkSize)
		for n < cut && n > 0 && data[n]&0xC0 == 0x80 { // don't split a rune
			n--
		}
		if n == 0 { // invalid input: split anywhere
			n = min(cut, commandChunkSize)
		}
		w.out <- cmdChunk{text: strings.ToValidUTF8(string(data[:n]), "\uFFFD"), stderr: w.stderr}
		data, cut = data[n:], cut-n
	}
	return len(p), nil
}

func (w *chunkWriter) flush() {
	if len(w.carry) > 0 {
		w.out <- cmdChunk{text: strings.ToValidUTF8(string(w.carry), "\uFFFD"), stderr: w.stderr}
		w.carry = nil
	}
}
