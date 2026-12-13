# RustExplorer — Phase 1 (Core & Daily Driver) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a fast, multi-threaded XYplorer-style Windows file manager (dark theme, left folder tree, dual-pane split view with tabs, virtualized thumbnails & details, internal drag & drop, right preview panel with video/GIF playback and Hold-LMB fullscreen preview).

**Architecture:** Rust workspace (`rx-core`, `rx-thumbs`, `rx-preview`, `rx-app`) with a Tauri v2 (WebView2) host and a lightweight TypeScript + Vite frontend. Built using `cargo +stable-x86_64-pc-windows-gnullvm` with `x64\WebView2Loader.dll` verification.

**Tech Stack:** Rust (`tokio`, `rayon`, `jwalk`, `notify`, `image`, `rusqlite`, `axum`, `zip`, `trash`, `windows`, `tauri` v2), TypeScript, Vite.

---

### Task 1: Initialize Workspace & `rx-core` (Directory Listing, Natural Sort, Filter)

**Files:**
- Create: `Cargo.toml`
- Create: `crates/rx-core/Cargo.toml`
- Create: `crates/rx-core/src/lib.rs`
- Create: `crates/rx-core/src/listing.rs`
- Create: `crates/rx-core/src/ops.rs`

- [ ] **Step 1:** Create workspace `Cargo.toml` and `crates/rx-core/Cargo.toml` with `serde`, `tokio`, `jwalk`, `notify`, `trash`, `thiserror`, `natord`.
- [ ] **Step 2:** Implement `FileEntry`, `SortField`, `SortOrder`, `list_directory()`, `filter_entries()`, and `list_drives()` in `crates/rx-core/src/listing.rs` with unit tests for natural sorting (folders first) and case-insensitive filtering.
- [ ] **Step 3:** Run `cargo +stable-x86_64-pc-windows-gnullvm test -p rx-core` and verify PASS.

### Task 2: `rx-core` File Operations, Undo Stack & FS Watcher

**Files:**
- Modify: `crates/rx-core/src/ops.rs`
- Create: `crates/rx-core/src/watcher.rs`

- [ ] **Step 1:** Implement `copy_items`, `move_items`, `rename_item`, `create_dir`, `delete_to_trash`, and `UndoStack` (reversing moves, renames, and directory creation) with unit tests using `tempfile`.
- [ ] **Step 2:** Implement `DirectoryWatcher` using `notify` crate with debounced change notifications.
- [ ] **Step 3:** Run `cargo +stable-x86_64-pc-windows-gnullvm test -p rx-core` and verify PASS.

### Task 3: `rx-thumbs` (Multi-threaded Thumbnail Pool & Disk Cache)

**Files:**
- Create: `crates/rx-thumbs/Cargo.toml`
- Create: `crates/rx-thumbs/src/lib.rs`
- Create: `crates/rx-thumbs/src/cache.rs`
- Create: `crates/rx-thumbs/src/extract.rs`

- [ ] **Step 1:** Implement SQLite + disk WebP/PNG LRU cache in `cache.rs` (keyed by canonical path + mtime + size + requested px).
- [ ] **Step 2:** Implement `extract.rs`: `image` crate for raster images (`png`, `jpg`, `webp`, `bmp`, `gif` first frame) and Win32 `IShellItemImageFactory` (via `windows` crate) for video thumbnails (`mp4`, `mkv`, `webm`, `avi`, `mov`) and shell icons.
- [ ] **Step 3:** Implement bounded `rayon` `ThumbnailPool` in `lib.rs` with generation/epoch cancellation so switching folders immediately cancels stale thumbnail jobs.
- [ ] **Step 4:** Add unit tests for cache hit/miss and image thumbnail generation; run `cargo +stable-x86_64-pc-windows-gnullvm test -p rx-thumbs`.

### Task 4: `rx-preview` (Local Range-HTTP Media Server + Text/HTML/ZIP)

**Files:**
- Create: `crates/rx-preview/Cargo.toml`
- Create: `crates/rx-preview/src/lib.rs`
- Create: `crates/rx-preview/src/media_server.rs`
- Create: `crates/rx-preview/src/inspect.rs`

- [ ] **Step 1:** Implement `media_server.rs` using `axum` / `tokio` bound to `127.0.0.1:0` with HTTP `206 Partial Content` `Range` support and proper MIME types (`video/mp4`, `video/webm`, `video/x-matroska`, `image/gif`, `image/webp`, etc.) + a session token for local security.
- [ ] **Step 2:** Implement `inspect.rs` for bounded text/HTML snippet reading and `.zip` archive entry listing (`zip` crate).
- [ ] **Step 3:** Add integration tests for HTTP Range requests and ZIP listing; run `cargo +stable-x86_64-pc-windows-gnullvm test -p rx-preview`.

### Task 5: `rx-app` (Tauri v2 Host) & `ui` (Vite + TypeScript XYplorer UI)

**Files:**
- Create: `ui/package.json`, `ui/tsconfig.json`, `ui/index.html`, `ui/src/main.ts`, `ui/src/styles.css`, `ui/src/state.ts`, `ui/src/components/*`
- Create: `crates/rx-app/Cargo.toml`, `crates/rx-app/tauri.conf.json`, `crates/rx-app/build.rs`, `crates/rx-app/src/main.rs`

- [ ] **Step 1:** Scaffold `ui/` with Vite + TypeScript (zero heavy runtime frameworks, fast DOM virtualization).
- [ ] **Step 2:** Scaffold `crates/rx-app` with Tauri v2, wiring `rx-core`, `rx-thumbs`, and `rx-preview` commands + events (`thumb-ready`, `dir-changed`).
- [ ] **Step 3:** Build XYplorer dark layout in `ui/`:
  - Top Menu Bar, Toolbar, Address Breadcrumbs, Live Filter input
  - Left Folder Tree (drives + lazy-loaded expandable directories + drop target)
  - Center Dual-Pane Split View with independent Tabs (and drop-on-tab / drop-on-pane support), View Modes (Thumbnails & Details), keyboard navigation, multi-select
  - Right Preview Panel (Image, animated GIF/WebP, `<video>` player with autoplay/loop/volume memory, Text/HTML, ZIP listing)
  - **Hold-LMB Fullscreen Preview Overlay** (hold LMB on preview panel or thumbnail -> fullscreen overlay; release LMB -> close immediately)
  - Bottom Status Bar (item counts, free space, `creating thumb X/Y` progress)
- [ ] **Step 4:** Build & verify with `cargo +stable-x86_64-pc-windows-gnullvm build --release`, check `llvm-objdump -p` for `WebView2Loader.dll`, and launch-test the app.
