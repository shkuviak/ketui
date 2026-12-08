# 2. The first Frontend is a web app served by the Backend binary

Date: 2026-12-08
Status: Accepted

## Context

The original plan was a terminal TUI as the first Frontend. The main goal is that users save time; polish and clear visualisation, such as relation graphs, are secondary. A terminal makes that kind of visualisation hard. The options were a TUI (Bubble Tea), a desktop app (Tauri or Electron), or a web app.

## Decision

The first Frontend is a React + Vite app, built into the `ketui` Go binary and served by the Backend on `127.0.0.1`. Running `ketui` opens the browser. The terminal TUI is deferred, not dropped. Keyboard-first speed stays the main design goal: every action has a shortcut and the Command Bar is central.

Stack: Tailwind + shadcn/ui, TanStack Table and TanStack Virtual for large live lists, React Flow for the Graph Pane, xterm.js for exec, Monaco for editing, and Zustand fed by Connect streams.

## Consequences

- Visualisation (the Graph Pane, sparklines) and polish are much cheaper to build.
- It works over SSH by forwarding the port. No desktop wrapper is needed for now.
- It does not run inside a terminal or tmux. That waits for the deferred TUI.
- Because the server listens on localhost, the security measures in ADR 0001 are required.
