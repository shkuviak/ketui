// Command ketui is the launcher (`ketui`) and the Backend (`ketui serve`).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"k8s.io/klog/v2"

	"ketui/internal/daemon"
	"ketui/internal/diag"
	"ketui/internal/kube"
	"ketui/web"
)

const (
	kubeconfigHelp = "read only this kubeconfig file (default: $KUBECONFIG files, then the kubeconfig directory)"
	kubeDirHelp    = "kubeconfig directory: config, *.yaml, *.yml, configs/*, kubie/*, or kubie.yaml's configs.include (default ~/.kube)"
)

func absPath(p string) string {
	if a, err := filepath.Abs(p); err == nil {
		return a
	}
	return p
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		os.Exit(serve(os.Args[2:]))
	}
	os.Exit(launch(os.Args[1:]))
}

func launch(args []string) int {
	fs := flag.NewFlagSet("ketui", flag.ExitOnError)
	noOpen := fs.Bool("no-open", false, "print the URL instead of opening a browser")
	kubeconfig := fs.String("kubeconfig", "", kubeconfigHelp)
	kubeDir := fs.String("kubeconfig-dir", "", kubeDirHelp)
	restart := fs.Bool("restart", false, "restart a running backend, so it reads kubeconfig from this shell's environment")
	version := fs.Bool("version", false, "print the version and exit")
	fs.Usage = func() {
		fmt.Fprintf(fs.Output(), "Usage: ketui [--no-open] [--restart] [--kubeconfig PATH | --kubeconfig-dir DIR]\n       ketui serve [--port N] [--dev] [--kubeconfig PATH | --kubeconfig-dir DIR]\n\n")
		fs.PrintDefaults()
	}
	_ = fs.Parse(args)
	if *version {
		fmt.Printf("ketui %s (protocol %d)\n", daemon.Version, daemon.Protocol)
		return 0
	}
	dir, err := daemon.RuntimeDir()
	if err != nil {
		fmt.Fprintln(os.Stderr, "ketui:", err)
		return 1
	}
	spawnArgs := []string{"serve"}
	if *kubeconfig != "" {
		spawnArgs = append(spawnArgs, "--kubeconfig", absPath(*kubeconfig))
	}
	if *kubeDir != "" {
		spawnArgs = append(spawnArgs, "--kubeconfig-dir", absPath(*kubeDir))
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	l := daemon.NewLauncher(dir, spawnArgs, *noOpen)
	l.Restart = *restart
	src := kube.ResolveSources(kube.Options{Kubeconfig: *kubeconfig, KubeconfigDir: *kubeDir})
	l.Kubeconfig, l.KubeconfigDesc = src.Key(), src.Describe()
	if _, err := l.Run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "ketui:", err)
		return 1
	}
	return 0
}

func serve(args []string) int {
	fs := flag.NewFlagSet("ketui serve", flag.ExitOnError)
	port := fs.Int("port", daemon.DefaultPort, "TCP port on 127.0.0.1 (a random free port is used if it is busy)")
	dev := fs.Bool("dev", false, "development mode: also accept the Vite dev server origin (http://localhost:5173); its proxy adds the token")
	kubeconfig := fs.String("kubeconfig", "", kubeconfigHelp)
	kubeDir := fs.String("kubeconfig-dir", "", kubeDirHelp)
	_ = fs.Parse(args)

	logs := diag.NewLogs()
	log := slog.New(logs.Handler(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo})))
	klog.SetSlogLogger(log) // client-go's own logs: failed lists and watches, API warnings
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	err := daemon.Serve(ctx, daemon.ServeOptions{
		Port:        *port,
		Dev:         *dev,
		Static:      web.Dist,
		Logger:      log,
		Logs:        logs,
		NewManager:  kube.NewManager,
		KubeOptions: kube.Options{Kubeconfig: *kubeconfig, KubeconfigDir: *kubeDir},
	})
	switch {
	case errors.Is(err, daemon.ErrLocked):
		log.Error("another ketui backend is already running")
		return 3
	case err != nil:
		log.Error("backend failed", "err", err)
		return 1
	}
	return 0
}
