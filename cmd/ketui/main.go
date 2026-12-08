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
	"syscall"

	"ketui/internal/daemon"
	"ketui/internal/kube"
	"ketui/web"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		os.Exit(serve(os.Args[2:]))
	}
	os.Exit(launch(os.Args[1:]))
}

func launch(args []string) int {
	fs := flag.NewFlagSet("ketui", flag.ExitOnError)
	noOpen := fs.Bool("no-open", false, "print the URL instead of opening a browser")
	kubeconfig := fs.String("kubeconfig", "", "path to the kubeconfig file (default: $KUBECONFIG or ~/.kube/config)")
	version := fs.Bool("version", false, "print the version and exit")
	fs.Usage = func() {
		fmt.Fprintf(fs.Output(), "Usage: ketui [--no-open] [--kubeconfig PATH]\n       ketui serve [--port N] [--dev] [--kubeconfig PATH]\n\n")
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
		spawnArgs = append(spawnArgs, "--kubeconfig", *kubeconfig)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if _, err := daemon.NewLauncher(dir, spawnArgs, *noOpen).Run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "ketui:", err)
		return 1
	}
	return 0
}

func serve(args []string) int {
	fs := flag.NewFlagSet("ketui serve", flag.ExitOnError)
	port := fs.Int("port", 7787, "TCP port on 127.0.0.1 (a random free port is used if it is busy)")
	dev := fs.Bool("dev", false, "development mode: also accept the Vite dev server origin (http://localhost:5173)")
	kubeconfig := fs.String("kubeconfig", "", "path to the kubeconfig file (default: $KUBECONFIG or ~/.kube/config)")
	_ = fs.Parse(args)

	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	err := daemon.Serve(ctx, daemon.ServeOptions{
		Port:        *port,
		Dev:         *dev,
		Static:      web.Dist,
		Logger:      log,
		NewManager:  kube.NewManager,
		KubeOptions: kube.Options{Kubeconfig: *kubeconfig},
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
