# RustExplorer — Design Specification

**Date:** 2026-12-07
**Status:** Approved for planning
**Location:** `2_Incomplete/RustExplorer`

## 1. Goal & Vision
RustExplorer is a high-speed, multi-threaded, open-source Windows file manager modeled closely after the UX and layout of XYplorer (dark theme, left folder tree, dual-pane split view with independent tabs, large thumbnails, right preview panel with hold-LMB fullscreen preview, top menu/toolbar, live filter, status bar), built on Rust + Tauri v2 (WebView2) + Win32 APIs, and augmented with an agentic layer (both a local MCP/HTTP bridge for external agents like Antigravity and an embedded AI command bar for Ollama / LM Studio / OpenAI-compatible APIs).

## 2. Target Toolchain & Windows Deployment Constraints
- **Rust toolchain:** `cargo +stable-x86_64-pc-windows-gnullvm` (LLVM-MinGW on this machine).
- **WebView2 deployment:** `webview2-com-sys` dynamically links `WebView2Loader.dll` on `gnullvm`. Any deployed `.exe` outside `target/release/` must include the `x64\WebView2Loader.dll` next to the binary, verified via `llvm-objdump -p`.
- **Frontend build:** Vanilla TypeScript + Vite (minimal dependencies, virtualized grid/table rendering for 50k+ items without lag).

## 3. Workspace Architecture (Rust Crates)
```text
RustExplorer/
├── Cargo.toml                  # Workspace root
├── crates/
│   ├── rx-core/                # Fast directory scanning (jwalk), sorting/filtering, FS watcher (notify), file ops + Undo stack
│   ├── rx-thumbs/              # Multi-threaded thumbnail pool (rayon) + SQLite/disk LRU cache + Win32 IShellItemImageFactory + image crate
│   ├── rx-preview/             # Local HTTP range server for video/GIF streaming, ZIP/7z listing, text/HTML/PDF preview helpers
│   ├── rx-win32/               # Native Explorer context menu (IContextMenu), shell icons, Drag & Drop (DoDragDrop), Trash
│   ├── rx-agent/               # Live UI state store, MCP server (stdio/HTTP), local HTTP API, Ollama/LM Studio client
│   └── rx-app/                 # Tauri v2 host binary + IPC commands
├── ui/                         # TypeScript + Vite frontend (XYplorer-style dark UI)
└── docs/
    ├── specs/                  # Design specs
    └── plans/                  # Implementation plans
```

### 3.1 `rx-core`
- **Directory listing:** Multi-threaded/async directory reading with `std::fs` / `jwalk` for recursive search, returning `FileEntry` (`name`, `path`, `is_dir`, `size`, `modified`, `extension`, `attributes`).
- **Live filtering & sorting:** In-memory case-insensitive substring/glob/regex filtering and natural sorting (folders first, numeric-aware name sort, size, date, type).
- **File operations:** `copy_items`, `move_items`, `rename_item`, `create_dir`, `delete_to_trash` (`trash` crate), with an in-memory `UndoStack` for reversing moves/renames/creates.
- **FS Watcher:** `notify` crate watching active tab directories and pushing incremental refresh events to UI.

### 3.2 `rx-thumbs`
- **Thread pool:** Bounded `rayon` worker pool with cancellation tokens when the user navigates away or scrolls out of range (prevents XYplorer's `creating thumb 25/90` UI freeze).
- **Extractors:**
  - Images (`png`, `jpg`, `jpeg`, `webp`, `bmp`, `ico`): decoded & resized via `image` crate (`fast_image_resize` or `image::imageops::Triangle`).
  - Animated GIF/WebP: first-frame thumbnail for grid; full animated playback in preview panel.
  - Videos (`mp4`, `mkv`, `webm`, `avi`, `mov`) & fallback filetypes: Win32 `IShellItemImageFactory::GetImage` (uses Windows codecs/Explorer cache natively), with optional `ffmpeg` CLI fallback if configured.
- **Disk Cache:** SQLite index (`path`, `mtime`, `size`, `cache_key`, `last_accessed`) + WebP/PNG files in `%LOCALAPPDATA%\RustExplorer\thumbs` with configurable max size (e.g. 1 GB) and LRU eviction.

### 3.3 `rx-preview`
- **Local Range-HTTP Media Server:** Axum/Tiny-HTTP server bound to `127.0.0.1:<ephemeral_port>` with `Range` header support so `<video>` tags in WebView2 stream large local `.mp4`/`.webm`/`.mkv` files immediately with instant scrubbing.
- **Document & Archive Previews:**
  - Text / Code / HTML: safe bounded read (e.g., first 256 KB) with syntax/plain display (and sandboxed HTML preview toggle).
  - ZIP archives: entry list (name, compressed/uncompressed size, ratio) via `zip` crate.

### 3.4 `rx-win32` (Phase 2)
- Native Windows Shell `IContextMenu` popup at cursor coordinates.
- Native `DoDragDrop` for dragging files from RustExplorer out to Telegram, browsers, or media players.
- Shell system icons extraction for file types without thumbnails.

### 3.5 `rx-agent` (Phase 3)
- **Live UI State Snapshot:** Synchronized from frontend on tab switch, navigation, or selection change (`active_pane`, `left_tabs`, `right_tabs`, `left_path`, `right_path`, `selected_paths`, `filter_query`).
- **Agent Tools:**
  - `get_ui_state()`
  - `list_directory(path, filter?, recursive?)`
  - `search_files(root, pattern, extensions?, min_size?, max_size?)`
  - `plan_file_operations(ops[])` -> dry-run preview
  - `execute_file_operations(ops[])` -> executes copy/move/mkdir/rename/trash and records in `UndoStack`
  - `open_tab(pane, path)`
- **Transports:**
  1. **Local MCP / HTTP bridge** (`127.0.0.1:47321` + optional stdio MCP binary `rx-mcp`) so external agents (Antigravity, Claude, etc.) can inspect open folders and organize files.
  2. **Embedded AI Command Bar** inside the UI, talking to Ollama (`http://127.0.0.1:11434`), LM Studio (`http://127.0.0.1:1234/v1`), or custom OpenAI-compatible endpoints, with a mandatory confirmation card before executing destructive/move operations.

## 4. UI & UX Specification (XYplorer Fidelity)
- **Theme:** Dark mode matching XYplorer screenshot (`#2b2b2b` panels, `#1e1e1e` inputs, `#7c4dff` / `#5e35b1` active selection accents, yellow classic folder icons).
- **Top Chrome:**
  - Menu bar: `File  Edit  View  Go  Panes  Tools  Agent  Help`
  - Icon toolbar: Back, Forward, Up, Refresh, Copy, Cut, Paste, Delete, Undo, Redo, Split View toggle, Preview Pane toggle, View Mode (Thumbnails / Details), Agent Bar toggle, Settings.
  - Address bar with clickable breadcrumbs + live filter input on the right.
- **3-Pane Body:**
  - **Left:** Collapsible Folder Tree (drives + Quick Access/Favorites, lazy-loaded children).
  - **Center:** 1 or 2 Panes (resizable splitter) with multi-tab headers per pane, drag-and-drop between panes, onto tab headers, and onto tree folders. Virtualized grid (Thumbnails) and table (Details).
  - **Right:** Resizable Preview Panel:
    - Images & animated GIF/WebP (native `<img>`).
    - Video (`<video controls autoplay loop>` with mute/volume memory).
    - Text / HTML / ZIP listing.
    - **Hold-LMB Fullscreen Preview:** Pressing and holding Left Mouse Button on the preview area (or holding LMB on a grid thumbnail after a brief 180ms hold / dedicated shortcut) opens a centered fullscreen overlay displaying the image/GIF/video at full resolution; releasing LMB immediately closes it.
- **Bottom:** Status bar (item count, selected count, free disk space, background thumbnail progress `creating thumb X/Y`, MCP bridge status) + collapsible AI Command Bar.

## 5. Phased Delivery Plan
- **Phase 1 (Core & Daily Driver):** Workspace scaffold, `rx-core`, `rx-thumbs`, `rx-preview` (media HTTP range server + text/HTML/ZIP), Tauri v2 app, XYplorer dark UI (menu, toolbar, breadcrumbs, filter, tree, dual-pane tabs, virtualized thumbnails & details, internal Drag & Drop, right preview panel with video/GIF playback and Hold-LMB fullscreen overlay).
- **Phase 2 (Windows Native Integration):** `rx-win32` (`IContextMenu`, `DoDragDrop`, shell icons), Recycle Bin & Undo stack wired to toolbar/hotkeys (`Ctrl+Z`).
- **Phase 3 (Agentic Layer):** `rx-agent` HTTP/MCP server + `rx-mcp` stdio bridge + embedded AI Command Bar (Ollama/LM Studio) with operation plan preview & confirmation.
