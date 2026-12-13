# XYplorer parity checklist

Status legend: ✅ implemented and live-verified · ◐ partial · ✗ not implemented
· ⊘ blocked by this machine/environment (needs an external provider/extension)

This list is a working document: it records what RustExplorer already covers and
what is still missing compared to XYplorer. It is not an official XYplorer
feature list.

## Panes, tabs, navigation

| Behavior | Status |
| --- | --- |
| Dual panes, resizable split, 50/50 reset | ✅ |
| Tabs: new/close/duplicate/reorder/move between panes | ✅ |
| Tabs: pin, lock, rename, color, groups, history | ✅ |
| Tab: per-tab selection & scroll memory | ✅ |
| Reopen closed tab | ✅ |
| Ctrl+Tab / wheel over tab bar | ✅ |
| Middle-click in new tab, dbl-click empty tab bar | ✅ |
| Back/forward incl. mouse side buttons | ✅ |
| Breadcrumbs (clickable, context menu) | ✅ |
| Address bar: autocomplete, env vars, `~`, aliases, Ctrl+Enter new tab | ✅ |
| Up one level, double-click empty space | ✅ |
| Hotlist jump list | ✅ |
| Session restore (tabs, widths, tree state) | ✅ |
| Multiple windows / instances | ✅ (one window per instance; File → Новое окно, folder → Открыть в новом окне) |

## Tree

| Behavior | Status |
| --- | --- |
| Lazy tree, drives/quick access/favorites/recent/catalog/paper sections | ✅ |
| Section reorder/hide, mini tree, auto-expand to folder | ✅ |
| Folder ops from tree (rename/new/delete) | ✅ |
| Drag & drop onto folders | ✅ |
| Tree quick filter | ✅ |
| Custom tree icons per folder | ✅ |

## Views & columns

| Behavior | Status |
| --- | --- |
| Thumbnails / details, virtualized | ✅ |
| Natural sort, folders-first toggle, secondary sort | ✅ |
| Resizable/toggleable columns, header menu, autofit | ✅ |
| Columns: size/type/dates/label/tags/attrs/path/created/dimensions/owner/EXIF/accessed/duration | ✅ |
| Custom template columns | ✅ |
| Per-folder view settings + reset | ✅ |
| View presets / defaults | ✅ |
| File-type icons from the shell | ◐ (thumbnail pipeline only) |
| Grouping in details view | ✅ |

## Selection & filtering

| Behavior | Status |
| --- | --- |
| Click/ctrl/shift/rubber band, type-ahead | ✅ |
| Select all/none/invert/by mask/only files/only dirs | ✅ |
| Live filter: substring, glob, regex, `tag:`, `color:`, `size:`, `date:`, `!` exclusion | ✅ |
| Recursive search incl. size/date tokens | ✅ |
| Content search | ✅ |
| Filter history | ✅ |
| Saved search templates | ✅ |

## File operations

| Behavior | Status |
| --- | --- |
| Copy/move via queue, progress, pause, cancel, queue window | ✅ |
| Conflict policies: ask/replace/replace-if-newer/skip/keep both | ✅ |
| Undo/redo + history window | ✅ |
| Recycle bin delete, empty recycle bin | ✅ |
| Wipe (secure delete) | ✅ |
| Rename, batch rename (template/regex, preview) | ✅ |
| Duplicate in place | ✅ |
| New folder/file, move/copy to new subfolder | ✅ |
| Copy/move to chosen folder (Hotlist picker) | ✅ |
| Split/join files | ✅ |
| Attributes & timestamps editor | ✅ |
| File hashes SHA-256/512 | ✅ |
| Compare two files (diff) | ✅ |
| Shortcuts creation | ✅ |
| Queue: per-job cancel from the window | ✅ |

## Archives

| Behavior | Status |
| --- | --- |
| Browse ZIP in-app, extract, create ZIP | ✅ |
| 7z/rar/tar/... via installed 7-Zip | ✅ (when 7z.exe exists) |
| Extract to subfolder, add to existing archive | ✅ |
| Password-protected / multi-volume creation | ✅ (via 7-Zip) |

## Preview & Info Panel

| Behavior | Status |
| --- | --- |
| Image/GIF/video/audio/PDF/text/HTML/ZIP preview | ✅ |
| Hex dump for binaries | ✅ |
| Properties tab (single entry + multi selection summary) | ✅ |
| Version info for executables | ✅ |
| Hover box | ✅ |
| Hold-LMB fullscreen floating preview | ✅ |
| MKV/AVI remux via ffmpeg | ✅ |
| Office/EPUB preview | ✅ (EPUB; DOCX/XLSX/PPTX rendered with basic formatting) |

## Shell integration

| Behavior | Status |
| --- | --- |
| Native context menu (IContextMenu) incl. 3rd-party extensions | ✅ |
| IContextMenu2/3 forwarding (`WM_INITMENUPOPUP` observed with 7-Zip) | ✅ |
| `WM_DRAWITEM`/`WM_MEASUREITEM` forwarding | ⊘ (no installed extension emits owner-draw) |
| Icon overlays (cloud/sync/VCS badges) | ⊘ (no overlay provider installed) |
| Open With list from the registry | ✅ |
| Portable file associations | ✅ |
| Drag out (OLE), clipboard CF_HDROP | ✅ |
| Drop from Explorer | ⊘ (WebView2 does not expose the paths) |
| Shortcut (.lnk) target resolution | ✅ (Свойства) |

## Metadata, catalog, scripts

| Behavior | Status |
| --- | --- |
| Color labels, tags, custom icons, persisted metadata | ✅ |
| Catalog with categories + JSON import/export | ✅ |
| Paper folders | ✅ |
| User scripts (copy/move/backup/zip/unzip/goto/run/if/for/...) | ✅ |
| Script confirmation / user input steps | ✅ (`input <var> <prompt>`) |

## Settings & app behavior

| Behavior | Status |
| --- | --- |
| Settings dialog with search | ✅ |
| Themes, date format, zoom, folders-first, hidden files | ✅ |
| Custom hotkeys & toolbar | ✅ |
| Drop Stack (persisted) | ✅ |
| Portable mode (`portable.txt` → `Data\`) | ✅ |
| CLI path argument | ✅ |
| AI command bar (Ollama/LM Studio/OpenAI-compatible) | ✅ |
| Agent bridge + MCP server | ✅ |
| Auto-update / crash reporting | ◐ (crash reports ✅, manifest update check ✅; auto-install needs release infrastructure) |

## Where RustExplorer intentionally improves on XYplorer

- Video preview works out of the box (remux to MP4 when WebView2 cannot seek).
- Hex preview, file diff, duplicate finder with content comparison, SHA-256
  pane comparison, queue/history windows, settings search, per-tab memory.
