# XRplorer

A fast, multi-threaded Windows file manager with a classic dual-pane dark UI:
folder tree, dual panes with tabs, virtualized thumbnails/details, a preview
panel with hold-LMB fullscreen, and an agentic layer (local HTTP bridge, MCP
stdio server, and an embedded AI command bar).

Built with Rust + Tao/Wry (WebView2) and a dependency-free vanilla JS frontend.

## Features

- **Selection**: click, Ctrl+click, Shift+click/arrows, rubber-band drag on empty
  space (Ctrl adds, Shift extends the range), Ctrl+A, and type-ahead (start
  typing a name to jump to the next matching entry).
- **Context menus**: right-click opens the native Windows shell menu
  (IContextMenu, including third-party shell extensions); Shift+right-click
  opens XRplorer's own menu (favorites, copy/move to the other pane,
  batch rename, etc.).
- **Settings dialog** (⚙ / Tools → Настройки): hidden files, "folders always
  on top", preview pane, thumbnail size, delete/batch confirmations, thumbnail
  cache limit + clear, and live Everything / agent-bridge status - with a
  search field that filters the sections as you type. Everything is
  persisted in the session. Per-folder views (remembered automatically) can be
  reset from the background menu or cleared in Settings.
- **Dual panes** with independent tabs, history, resizable splitters, and a
  lazy-loading folder tree with Quick Access entries. Tabs can be renamed,
  colored, pinned or locked, remember their own
  selection and scroll position while switching, and the tab bar scrolls
  horizontally when there are many tabs. Favorites can get
  custom captions (tree context menu), shown in the tree and the Hotlist.
  The tree auto-expands to
  the current folder on navigation. Tree sections (favorites/quick/recent/
  drives) can be collapsed or hidden, the tree can be refreshed, and the state
  is persisted. **Pane sync** highlights differences between panes (with an
  optional SHA-256 content comparison for same-size files) and can copy them
  one way (left → right or right → left) from the sync button's context menu,
  asking before replacing same-name files.
- **Virtualized views** (thumbnails grid and details table) that only mount the
  visible rows, so 50k+ item directories stay responsive. Details columns are
  resizable (drag the header edge, double-click to reset), can be toggled from
  the header context menu (with autofit / reset widths) and persist in the
  session; Shift+click on a header adds a **secondary sort** key (shown as
  ▲²/▼²). Column set includes size, type, dates (modified/created/accessed),
  labels, tags, attributes, full path, image dimensions, owner, EXIF date,
  media duration, comment, shortcut target and file version; metadata columns
  load lazily per row. Custom columns are
  user-defined templates (placeholders `{name} {stem} {ext} {size} {path}
  {parent} {drive} {type} {modified} {created} {age} {attributes} {label}
  {tags} {isdir}`) managed in Settings.
- **Thumbnails** via a bounded Rayon pool, SQLite + disk LRU cache, the `image`
  crate for raster formats, and the Windows shell thumbnail provider for
  videos and everything else. Stale jobs are cancelled on navigation.
- **Folder sizes** in thumbnails/details and in the preview. When Everything is
  running (with folder-size indexing) the size comes from its index instantly;
  otherwise XRplorer walks the folder with a time/entry budget.
- **Preview panel**: images (with wheel zoom, rotate and reset controls),
  animated GIF/WebP, video (seekable HTTP range
  streaming), audio, PDF (WebView2's built-in viewer over the range server),
  bounded text/code with **syntax highlighting** for common languages,
  sandboxed HTML preview, **rendered Markdown** (headings,
  emphasis, lists, code blocks, safe links; «Код/Просмотр» toggle), ZIP
  listings, a **hex dump** for binary files, and text previews of
  **EPUB / DOCX / XLSX / PPTX** (parsed from their ZIP+XML containers). A **Свойства** tab shows name, path, type, size
  (folder size computed on demand), dates (modified/created/accessed),
  attributes, label/tags, owner, dimensions, duration, EXIF date and - for
  executables - version, description, product and company; with several items
  selected it shows a summary (counts, total size, common folder, extensions).
  The preview follows the keyboard focus. Hold LMB on
  the preview (or a thumbnail) for a topmost floating
  preview at natural size - it can extend over the taskbar/title bar without
  resizing or reflowing the main window.
- **Video compatibility**: containers WebView2 cannot seek in (MKV/AVI/TS/...)
  are remuxed once to a cached MP4 with `ffmpeg` when available.
- **File operations**: copy, move, rename, create folder, Recycle Bin delete
  (plus a **Recycle Bin browser** from Tools → «Корзина...» that lists items
  from every drive by reading the `$I`/`$R` records in `$Recycle.Bin`
  directly, restores them to their original path - `(n)` suffix on name
  collisions - and permanently deletes them; «Очистить корзину» stays native
  and asks for confirmation),
  irreversible **wipe** (overwrite + delete, with confirmation), undo **and
  redo**, name-collision handling (replace / replace-if-newer / skip / keep
  both / ask), and an in-memory undo stack with a
  **history window** (Edit → «История операций...») showing undoable and
  redoable actions. Transfers run
  through a background queue with a progress bar plus a **queue window**
  (Tools → «Очередь операций...») listing pending jobs and offering
  pause/resume/cancel.
- **Live updates**: a `notify` filesystem watcher refreshes open panes when
  folders change on disk.
- **Catalog & favorites**: categorized bookmarks shown in the tree (with JSON
  import/export in Settings), favorites with custom captions, and a
  recent-folders list. The current listing can be exported to CSV from the
  background menu.
- **Internal drag & drop** between panes, tabs, tree folders, and folder cards.
  **Alt+drag** starts a native OLE drag (`IDataObject` + `DoDragDrop`) so files
  can be dragged out into Explorer, Notepad or any other application.
- **Live filter** with substring, glob (`*.mp4`, `report?.pdf`) and regex
  (`re:^IMG_\d+\.png$`) syntax, plus `tag:name` / `color:red` metadata tokens
  (mixable, e.g. `tag:work *.png`), a recursive **search in subfolders** mode
  (which also honors the `size:`/`date:` tokens) and bounded **content search**
  inside text files. Executed queries are kept in a filter history
  (`▾` button / Alt+↓, persisted in the session). A leading `!` inverts the
  text match (`!*.tmp` hides temp files, also in recursive search), and the
  `Aa` button toggles case-sensitive matching.
- **Duplicate finder** (Shift+right-click → «Найти дубликаты в папке», or the
  command palette): groups files with identical contents by size, then hash,
  then byte comparison; results open in the pane and can be narrowed with the
  live filter like any other listing.
- **File checksums** (Shift+right-click → «Хеш SHA-256.../SHA-512...»): streams
  the selected files through SHA-256 or SHA-512 and shows the digests in a
  selectable dialog (also available from the command palette).
- **Hover box**: pausing the cursor over a file for half a second shows a
  floating preview near the pointer (image thumbnail, text snippet or hex
  dump), without touching the selection or the preview pane.
- **Drop Stack**: a temporary collection of paths (toolbar stack button) that
  survives restarts. Add items via Shift+right-click → «Добавить в Drop Stack»
  or by dropping files onto the button, then paste the whole stack into any
  folder later as a copy or a move.
- **Attributes & timestamps editor** (Shift+right-click → «Атрибуты и время...»):
  toggles read-only/hidden/system/archive bits for the selection and, for a
  single item, edits the creation/modification timestamps via the Win32
  `SetFileAttributesW`/`SetFileTime` APIs.
- **Paper Folders**: named collections of arbitrary paths (tree section
  «Бумажные папки») that act like virtual folders. Create one from the
  selection (Shift+right-click or command palette), open it in a pane, extend
  it by dropping files onto its tree row, and rename/delete it from its
  context menu; the collections persist in the session.
- **Hotlist** (`Ctrl+J`): a keyboard-driven jump list of favorites, recent
  folders, drives and paper folders with incremental filtering; Enter opens in
  the active pane, Ctrl+Enter in the other pane. The same list doubles as a
  destination picker for «Копировать в...» / «Переместить в...».
- **Move/copy into a new subfolder**: bundles the selection into a freshly
  created folder (Shift+right-click menu or command palette), reusing the
  queued transfer engine. «Дублировать» makes an in-place copy of the
  selection (`name (1).ext`) next to each original. «Разбить файл на части...»
  splits a file into `.001`, `.002`, ... parts and «Объединить части...»
  concatenates selected parts back (numeric suffix order).
- **Portable file associations (PFA)**: user-defined "open with" rules per mask
  (`txt;md`, `*.log`, ...) in Settings; a matching rule overrides the default
  application on Enter/double-click and appears as «Открыть через ...» in the
  Shift+right-click menu.
- **Registry Open With list**: the Shift+right-click menu also lists the
  applications Windows has registered for the file's extension
  (HKCU `FileExts` + HKCR associations), resolved to their executables and
  cached per extension.
- **External archives via 7-Zip**: when `7z.exe` is installed, 7z/rar/tar/gz/
  xz/... archives can be browsed in-app like ZIP (enter, go into folders,
  extract the selection), their contents are listed in
  the preview pane, and the selection can be
  packed into a `.7z` archive (with password and/or volumes). Archives can
  also be extracted into a subfolder
  named after them, and files can be added to an existing zip/7z archive.
- **User scripts** (Settings → Скрипты, Tools menu, or the command palette):
  line-based
  scripts with `copy/move/backup/rename/tag/color <mask> -> <target>`,
  `zip/unzip <mask> -> <target>`, `mkdir`, `goto`, `run`, `delete`, `log`,
  `set`, `open/select/filter`, `sort`, `if/else/endif`, `for/endfor` and
  `on error stop|continue`; `backup` copies into a dated
  `backup-{date}_{time}` folder and `goto`/`run` navigate or launch the
  resolved path.
- **File compare**: select exactly two files → Shift+right-click → «Сравнить
  файлы...» renders a unified line diff (LCS, bounded to 1 MB per file) with
  added/removed highlighting in a scrollable dialog.
- **Color labels & tags**: seven XYplorer-style color labels plus free-form tags
  for files and folders, persisted in `%LOCALAPPDATA%\XRplorer\filemeta.json`
  and keyed by path (case-insensitive). Shown in both views, managed from the
  Shift+right-click menu, the tag dialog, or `Ctrl+1..7` / `Ctrl+0`, and usable
  in the live filter. Files can also carry a free-form **comment** (column,
  properties tab, `comment:` filter) and folders a custom icon shown in the
  list and the tree.
- **System clipboard integration** (CF_HDROP): copy/cut/paste files between
  XRplorer and Explorer or any other app.
- **Agent bridge** on `127.0.0.1:47321` (HTTP JSON) + **`rx-mcp`** stdio MCP
  server exposing the same tools to MCP clients.
- **AI command bar** for Ollama / LM Studio with a mandatory confirmation card
  before any file operation is executed.

## Checklist

The feature-by-feature status against other dual-pane file managers lives in
[`docs/feature-comparison.md`](docs/feature-comparison.md).

## Workspace layout

```text
XRplorer/
├── Cargo.toml                  # workspace
├── rust-toolchain.toml         # stable-x86_64-pc-windows-gnullvm
├── crates/
│   ├── rx-core/                # listing, sort/filter, file ops, undo/redo, watcher
│   ├── rx-thumbs/              # thumbnail pool, extractors, SQLite/disk LRU cache
│   ├── rx-preview/             # range HTTP media server, text/HTML/ZIP inspection
│   ├── rx-app/                 # Tao/Wry host, IPC commands, agent HTTP bridge
│   └── rx-mcp/                 # stdio MCP server (forwards to the agent bridge)
├── ui/                         # index.html + styles.css + app.js (vanilla JS)
└── docs/
    ├── specs/                  # design specification
    └── plans/                  # implementation plan
```

## Requirements

- Windows 10/11 with the WebView2 Runtime (preinstalled on current Windows).
- Rust stable with the `x86_64-pc-windows-gnullvm` target toolchain
  (`rust-toolchain.toml` pins it; `rustup toolchain install
  stable-x86_64-pc-windows-gnullvm` if missing).
- Optional: [Everything](https://www.voidtools.com/) for instant folder sizes
  (enable *Tools → Options → Indexes → Index folder size*), and `ffmpeg` on
  `PATH` for MKV/AVI/TS video preview.

## Download (Windows)

Grab **XRplorer-Setup.exe** from the
[latest release](https://github.com/oskolbez/XRplorer/releases) — a per-user
installer (no admin rights needed) that bundles `WebView2Loader.dll` next to
the executable and can optionally download `ffmpeg` for MKV/AVI/TS preview.
A portable ZIP with the same binaries (no installation) is attached to each
release as well.

> The executable is dynamically linked against `WebView2Loader.dll`, so the
> DLL must stay next to `rx-app.exe` — both the installer and the portable
> ZIP place it there for you. Copying the exe alone to another folder will
> not start.

## Build & run

```powershell
cargo build --release
.\target\release\rx-app.exe
```

An optional first argument opens that folder (or the folder of a given file)
instead of the restored session. Create an empty `portable.txt` next to the
executable to run in portable mode: settings, tags, session and thumbnails are
then kept in `<exe dir>\Data` (XYplorer-style) instead of `%LOCALAPPDATA%`.

The UI is embedded into the executable at compile time (`include_str!`), so no
frontend build step is required.

> **WebView2Loader.dll:** with the `gnullvm` toolchain, `webview2-com-sys`
> dynamically links `WebView2Loader.dll`. Keep the `WebView2Loader.dll` that
> Cargo places next to the executable when deploying it elsewhere.

Run all checks:

```powershell
cargo test --workspace
cargo clippy --workspace --all-targets
node ui/tests/run-ui-tests.mjs   # headless UI checks (needs Chrome/Edge)
```

The UI tests load the real `ui/index.html` + `ui/app.js` into headless
Chrome with a stubbed WebView2 IPC bridge, drive actual DOM events, and
assert on the result (tabs, preview, ...). Set `CHROME=<path>` if the
browser is not in a standard location.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+←` / `Alt+→` | Back / forward |
| Mouse back/forward buttons | Back / forward |
| Double-click empty space | Go up one level |
| `Backspace` | Go up one level |
| `Enter` | Open focused item |
| `↑ ↓ ← →`, `PgUp/PgDn`, `Home/End` | Navigate (thumbs: grid-aware) |
| `Shift+Arrows` | Range selection |
| `Ctrl+A` / `Esc` | Select all / clear selection (`Esc` in the filter clears it) |
| `F2` | Rename |
| `F5` / `Ctrl+F5` | Refresh / copy to other pane |
| `F6` | Move to other pane |
| `F7` | New folder |
| `F10` / `F11` | Toggle dual pane / preview pane |
| `Ctrl+T` / `Ctrl+W` | New tab / close tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab (wheel over the tab bar works too) |
| `Ctrl+D` | Duplicate the active tab |
| `Ctrl+Alt+T` | Reopen the last closed tab |
| `Ctrl+Shift+I` | Invert selection |
| `Ctrl+1..7` / `Ctrl+0` | Set / clear a color label on the selection |
| `Ctrl+Shift+T` | Labels & tags dialog |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | Copy / cut / paste (system clipboard, CF_HDROP) |
| `Ctrl+Shift+N` | New file |
| `Ctrl+Shift+X` | Swap panes |
| `Alt+drag` | Drag files out to other applications |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+H` | Toggle hidden files |
| `Ctrl+F` / `Ctrl+L` | Focus filter / edit path (`Ctrl+Enter` opens the path in a new tab, `F3` also focuses the filter) |
| `Ctrl+Shift+C` | Copy the selected path(s) to the clipboard |

The date format (system / ISO / DD.MM.YYYY / time only) is configurable in
Settings.

The address bar expands `%ENVIRONMENT%` variables, `~` (home) and user
aliases (`mp\live` → `C:\Music\MP3\live`, configured in Settings).
| `Ctrl+Space` | Toggle AI command bar |
| Hold left mouse button | Fullscreen preview (preview panel or thumbnail) |

## Agent HTTP bridge

While XRplorer is running, a local JSON API listens on
`http://127.0.0.1:47321`. Requests from browsers (with an `Origin` header) and
non-local `Host` headers are rejected to prevent CSRF/DNS-rebinding abuse.

| Method & path | Body / result |
| --- | --- |
| `GET /health` | `{ "ok": true, "app": "XRplorer" }` |
| `GET /drives` | Drives with free/total space |
| `GET /state` | Live UI snapshot (active pane, paths, tabs, selection, filter) |
| `POST /list` | `{ "path": "...", "filter": "*.mp4" }` → entries |
| `POST /search` | `{ "root": "...", "pattern": "...", "extensions": ["mp4"] }` |
| `POST /search-content` | `{ "root": "...", "pattern": "...", "extensions": ["txt"] }` → first matching line per file |
| `POST /plan` | `{ "operations": [...] }` → dry-run with resolved destinations |
| `POST /execute` | `{ "operations": [...] }` → executes and records undo actions |
| `POST /move` | `{ "sources": [...], "destDir": "..." }` |
| `POST /copy` | `{ "sources": [...], "destDir": "..." }` |
| `POST /mkdir` | `{ "parent": "...", "name": "..." }` |
| `POST /rename` | `{ "path": "...", "newName": "..." }` |
| `POST /trash` | `{ "paths": [...] }` |
| `POST /navigate` | `{ "pane": "left", "path": "..." }` |
| `POST /undo` | Undo the last move/rename/mkdir |
| `POST /redo` | Redo the last undone operation |

Operations accepted by `/plan` and `/execute`:

```json
[
  { "op": "move",   "sources": ["C:\\a.mp4"], "destDir": "D:\\videos" },
  { "op": "copy",   "sources": ["C:\\b.png"], "destDir": "D:\\pics" },
  { "op": "mkdir",  "parent": "D:\\videos", "name": "new" },
  { "op": "newfile", "parent": "D:\\videos", "name": "notes.txt" },
  { "op": "rename", "path": "D:\\videos\\x.mp4", "newName": "y.mp4" },
  { "op": "batchrename", "items": [{ "path": "D:\\videos\\a.mp4", "newName": "clip_01.mp4" }] },
  { "op": "trash",  "paths": ["D:\\videos\\old.mp4"] }
]
```

## MCP server (`rx-mcp`)

`rx-mcp` speaks MCP over stdio and forwards tool calls to a running
XRplorer instance. Example client configuration:

```json
{
  "mcpServers": {
    "rustexplorer": {
      "command": "C:\\\\path\\\\to\\\\XRplorer\\\\target\\\\release\\\\rx-mcp.exe"
    }
  }
}
```

Tools: `get_ui_state`, `list_directory`, `search_files`, `search_file_contents`,
`plan_file_operations`, `execute_file_operations`, `open_tab`, `list_drives`,
`undo_last_operation`, `redo_last_operation`.

## AI command bar

Open with `Ctrl+Space`. The bar talks to a local Ollama
(`127.0.0.1:11434`), LM Studio (`127.0.0.1:1234`) or any OpenAI-compatible
HTTP endpoint (llama.cpp, gateways), shows the planned operations, and
executes them only after you press **Выполнить**. The endpoint and an optional
API key are configured in **Settings** (the key is kept in memory and never
written to disk); OpenAI-compatible servers are called via
`/v1/chat/completions`, Ollama via `/api/chat`.

## Status

- **Phase 1 (core & daily driver):** complete.
- **Phase 2 (native integration):** complete - Recycle Bin, undo/redo, native
  `IContextMenu`, `DoDragDrop` drag-out, shell open/properties, and system
  clipboard integration.
- **Phase 3 (agentic layer):** complete - HTTP bridge, MCP stdio server, AI
  command bar, and configurable Ollama / LM Studio / OpenAI-compatible
  endpoints.
- **MVP from the idea:** complete - scanning, thumbnails, tabs/split view,
  color labels & tags, live filter, previews (incl. PDF), hotkeys and the
  Windows shell context menu are all implemented.
