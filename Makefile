# From git (cmd/version): see `task version`.
VERSION ?= $(shell go run ./cmd/version)
export PATH := $(PATH):$(HOME)/go/bin

.PHONY: gen web build test dev
gen:
	buf lint && buf generate
web:
	pnpm -C web build
build: web
	go build -ldflags "-X ketui/internal/daemon.Version=$(VERSION)" -o bin/ketui ./cmd/ketui
test:
	go test ./... && pnpm -C web test --run
dev:
	(go run ./cmd/ketui serve --dev --port 7787 & pnpm -C web dev; wait)
