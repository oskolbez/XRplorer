#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent_bridge;
mod associations;
mod clipboard;
mod crash;
mod everything;
mod exif;
mod file_queue;
mod http_client;
mod integration;
mod recycle;
mod sevenzip;
mod shell_drag;
mod shell_menu;
mod update;
mod version_info;
mod webview_resize;
mod wine_hook;

use agent_bridge::{start_agent_bridge, UiSnapshot};
use file_queue::{start_file_queue, FileQueue, TransferJob};
use rx_core::{
    batch_rename, copy_items_with, create_dir, create_file, delete_permanent, delete_to_trash,
    dir_stats, set_backup_replace_dir, set_preserve_perms, set_undo_enabled,
    set_undo_even_without_saving, set_undo_limit, set_undo_remember, undo_even_without_saving,
    undo_remember,
    execute_smart_sort, find_duplicates, get_disk_free_bytes, hash_file, list_directory,
    list_drives, move_items_with, plan_smart_sort, plan_transfer, rename_item,
    search_file_contents, search_files, set_attributes, set_file_times, sort_entries_by_with_opts,
    unique_dest_path, AttributeFlags, ConflictAction, ContentSearchOptions, DirectoryWatcher,
    FileEntry, FileMeta, HashAlgorithm, SearchOptions, SmartRule, SortField, SortOrder, TagStore,
    UndoAction, UndoStack,
};
use rx_preview::{inspect_file_opts, MediaServer};
use rx_thumbs::{ThumbRequest, ThumbnailPool};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};

static TRAY_ON_CLOSE: AtomicBool = AtomicBool::new(true);
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;

const INDEX_HTML: &str = include_str!("../../../ui/index.html");
const STYLES_CSS: &str = include_str!("../../../ui/styles.css");
const APP_JS: &str = include_str!("../../../ui/app.js");
const OVERLAY_HTML: &str = r#"<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;width:100%;height:100%;background:#0b0b0d;overflow:hidden}
#wrap{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}
#wrap img,#wrap video{width:100%;height:100%;object-fit:contain}
#status{position:fixed;left:8px;bottom:8px;color:#fff;background:rgba(0,0,0,.55);padding:3px 8px;border-radius:4px;font:12px sans-serif;display:none;z-index:2}
</style></head><body><div id="wrap"></div><div id="status"></div><script>
let el=null;
window.showMedia=(m)=>{
  const wrap=document.getElementById('wrap'); wrap.innerHTML=''; el=null;
  const BGS={darkgray:'#767676',black:'#000000',white:'#ffffff',lightgray:'#d3d3d3'};
  if(m&&m.bg==='checkerboard'){wrap.style.background='repeating-conic-gradient(#ffffff 0 25%, #cccccc 0 50%)';wrap.style.backgroundSize='16px 16px';}
  else if(m&&m.bg){wrap.style.background=BGS[m.bg]||BGS.darkgray;wrap.style.backgroundSize='';}
  wrap.style.alignItems=(m&&m.centered)?'flex-start':'center';
  wrap.style.inset=(m&&m.wholeScreen===false)?'48px':'0';
  if(!m||!m.url) return;
  const ready=()=>{ try{ window.chrome.webview.postMessage(JSON.stringify({token:m.token})); }catch(_){} };
  el=document.createElement(m.kind==='audio'?'audio':m.kind==='video'?'video':'img');
  el.src=m.url;
  if(m.kind==='video'){
    el.autoplay=true; el.loop=true; el.muted=!!m.muted; el.volume=typeof m.volume==='number'?m.volume:1;
    el.addEventListener('loadeddata',()=>{ try{ if(m.time) el.currentTime=m.time; }catch(_){}; el.play().catch(()=>{}); ready(); });
    el.addEventListener('canplay',ready);
    el.addEventListener('loadedmetadata',()=>{ try{ if(m.time) el.currentTime=m.time; }catch(_){}; });
    setTimeout(ready, 900);
  } else {
    el.addEventListener('load',ready);
    el.addEventListener('error',ready);
    setTimeout(ready,900);
  }
  if(m.kind==='audio'){el.controls=true;el.autoplay=true;el.loop=m.loop!==false;el.addEventListener('canplay',ready);el.addEventListener('error',ready);setTimeout(ready,900);}
  if(m.tallStrip){
    wrap.style.display='block';
    wrap.style.overflowY='auto';
    wrap.style.overflowX='hidden';
    wrap.scrollTop=0;
    el.style.display='block';
    el.style.width='100%';
    el.style.height='auto';
    el.style.maxWidth='100%';
    el.style.maxHeight='none';
    el.style.objectFit='initial';
    el.style.transform='';
    window.onmousemove=null;
  } else {
    wrap.style.display='flex';
    wrap.style.overflowY='hidden';
    wrap.style.overflowX='hidden';
    if(m.fitWidthOnly){el.style.width='100%';el.style.height='auto';el.style.maxHeight='100%';}
    else if(m.shrinkToFit&&m.width&&m.height){el.style.width=Math.min(m.width,innerWidth)+'px';el.style.height='auto';el.style.maxWidth='100%';el.style.maxHeight='100%';}
    if(m.movement==='loupe'){
      let loupeEl=el;
      window.onmousemove=(ev)=>{if(!loupeEl)return;const dx=(ev.clientX-innerWidth/2)*0.25,dy=(ev.clientY-innerHeight/2)*0.25;loupeEl.style.transform='translate('+dx+'px,'+dy+'px)';};
    }
    if(m.panning){
      let drag=null;
      el.onmousedown=(ev)=>{drag={x:ev.clientX,y:ev.clientY};ev.preventDefault();};
      window.onmousemove=(ev)=>{if(!drag)return;el.style.transform='translate('+(ev.clientX-drag.x)+'px,'+(ev.clientY-drag.y)+'px)';};
      window.onmouseup=()=>{drag=null;};
    }
  }
  if(m.border){el.style.boxShadow='0 0 0 2px #fff, 0 8px 32px rgba(0,0,0,.6)';}
  const st=document.getElementById('status');
  if(m.statusBar){try{st.textContent=decodeURIComponent((m.url||'').split('/').pop()||'');}catch(_){st.textContent=m.url||'';}st.style.display='block';}else{st.style.display='none';}
  wrap.appendChild(el);
};
window.scrollOverlay=(dy)=>{const wrap=document.getElementById('wrap');if(wrap)wrap.scrollTop=Math.max(0,wrap.scrollTop+(Number(dy)||0));};
window.hideMedia=()=>{ if(el&&el.tagName==='VIDEO'){try{el.pause()}catch(_){}} document.getElementById('wrap').innerHTML=''; el=null; };
</script></body></html>"#;

#[derive(Debug)]
enum UserEvent {
    EvalScript(String),
    Exit,
    WindowState(String),
    Overlay(Option<Value>),
    OverlayScroll(f64),
    ShellMenu {
        paths: Vec<PathBuf>,
        x: f64,
        y: f64,
        background: bool,
    },
    DragOut {
        paths: Vec<PathBuf>,
    },
    ExternalDrop {
        paths: Vec<PathBuf>,
        x: i32,
        y: i32,
    },
    FileQueue(Value),
    OverlayReady {
        token: u64,
    },
    MainReady,
    OpenWith {
        path: PathBuf,
    },
    OpenTerminal {
        path: PathBuf,
    },
    ToggleWindow,
    ShowWindow,
    SetWineHook(bool),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IpcRequest {
    id: u64,
    cmd: String,
    #[serde(default)]
    args: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IpcResponse {
    id: u64,
    ok: bool,
    data: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Decrements the in-flight IPC counter when a handler thread ends.
struct InflightGuard(Arc<std::sync::atomic::AtomicUsize>);
impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.0
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

struct AppState {
    thumbs: ThumbnailPool,
    media: MediaServer,
    undo: Arc<Mutex<UndoStack>>,
    snapshot: Arc<Mutex<UiSnapshot>>,
    watcher: Mutex<Option<DirectoryWatcher>>,
    agent_port: Option<u16>,
    file_queue: Arc<FileQueue>,
    tags: Arc<Mutex<TagStore>>,
    tags_path: PathBuf,
    cli_path: Option<PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QuickAccess {
    kind: String,
    name: String,
    path: String,
}

/// Real Windows Known Folder paths (redirected folders such as
/// `D:\Files\Downloads` are resolved correctly, unlike `%USERPROFILE%\Downloads`).
fn quick_access_folders() -> Vec<QuickAccess> {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Shell::{
            FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads, FOLDERID_Music,
            FOLDERID_Pictures, FOLDERID_Profile, FOLDERID_Videos,
        };
        let defs: [(&str, &str, &windows::core::GUID); 7] = [
            ("home", "Домашняя папка", &FOLDERID_Profile),
            ("desktop", "Рабочий стол", &FOLDERID_Desktop),
            ("downloads", "Загрузки", &FOLDERID_Downloads),
            ("documents", "Документы", &FOLDERID_Documents),
            ("pictures", "Изображения", &FOLDERID_Pictures),
            ("music", "Музыка", &FOLDERID_Music),
            ("videos", "Видео", &FOLDERID_Videos),
        ];
        defs.iter()
            .filter_map(|(kind, name, id)| {
                known_folder_path(id).map(|path| QuickAccess {
                    kind: (*kind).to_string(),
                    name: (*name).to_string(),
                    path: path.to_string_lossy().into_owned(),
                })
            })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(windows)]
fn known_folder_path(id: &windows::core::GUID) -> Option<PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    let raw = unsafe { SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None) }.ok()?;
    let text = unsafe { raw.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(raw.0 as *const _)) };
    let path = PathBuf::from(text?);
    path.is_dir().then_some(path)
}

fn app_data_dir() -> PathBuf {
    // Portable mode (XYplorer-style): a `portable.txt` next to the executable
    // keeps settings, tags and thumbnails in `<exe dir>\Data`.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("portable.txt").exists() {
                return dir.join("Data");
            }
        }
    }
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("XRplorer")
}

/// One-time rename of the pre-rebrand data directory so session, tags,
/// undo history and thumbnail cache survive the RustExplorer -> XRplorer
/// rename. Runs before anything opens files under the data dir.
fn migrate_app_data_dir() {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let new_dir = base.join("XRplorer");
    let old_dir = base.join("RustExplorer");
    if !new_dir.exists() && old_dir.exists() {
        let _ = std::fs::rename(&old_dir, &new_dir);
    }
}

fn default_cache_dir() -> PathBuf {
    app_data_dir().join("thumbs")
}

fn session_file_path() -> PathBuf {
    app_data_dir().join("session.json")
}

const INSTANCE_PIPE_NAME: &str = r"\\.\pipe\XRplorerSingleInstance";
const INSTANCE_MUTEX_NAME: &str = "XRplorerSingleInstanceMutex";

#[cfg(windows)]
fn wide_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Claims the single-instance mutex. Returns None when another instance
/// already owns it (this process is a secondary launch and should exit
/// after forwarding its CLI path). On any unexpected failure we proceed
/// as primary rather than refusing to start.
#[cfg(windows)]
fn try_acquire_single_instance() -> Option<windows::Win32::Foundation::HANDLE> {
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::core::PCWSTR;
    let name = wide_null(INSTANCE_MUTEX_NAME);
    match unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) } {
        Ok(handle) => {
            if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
                let _ = unsafe { windows::Win32::Foundation::CloseHandle(handle) };
                None
            } else {
                Some(handle)
            }
        }
        Err(_) => Some(windows::Win32::Foundation::HANDLE(std::ptr::null_mut())),
    }
}

/// Second launch: hand the requested path (already file->parent adjusted)
/// to the running instance over the named pipe.
#[cfg(windows)]
fn forward_to_primary(path: &str) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, WriteFile, FILE_FLAGS_AND_ATTRIBUTES, OPEN_EXISTING,
    };
    use windows::core::PCWSTR;
    for _ in 0..20 {
        let name = wide_null(INSTANCE_PIPE_NAME);
        let opened = unsafe {
            CreateFileW(
                PCWSTR(name.as_ptr()),
                0x4000_0000, // GENERIC_WRITE
                windows::Win32::Storage::FileSystem::FILE_SHARE_MODE(0),
                None,
                OPEN_EXISTING,
                FILE_FLAGS_AND_ATTRIBUTES(0),
                windows::Win32::Foundation::HANDLE(std::ptr::null_mut()),
            )
        };
        match opened {
            Ok(handle) => {
                let mut written = 0u32;
                let _ = unsafe {
                    WriteFile(handle, Some(path.as_bytes()), Some(&mut written), None)
                };
                let _ = unsafe { CloseHandle(handle) };
                return true;
            }
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(100)),
        }
    }
    false
}

/// Primary instance: listen for secondary launches forever (one pipe
/// instance at a time), show the window and navigate when one arrives.
#[cfg(windows)]
fn start_instance_pipe_server(proxy: tao::event_loop::EventLoopProxy<UserEvent>) {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::FileSystem::{
        ReadFile, FILE_FLAGS_AND_ATTRIBUTES,
    };
    use windows::Win32::System::Pipes::{CreateNamedPipeW, ConnectNamedPipe, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES};
    use windows::core::PCWSTR;
    std::thread::spawn(move || loop {
        let name = wide_null(INSTANCE_PIPE_NAME);
        let server = unsafe {
            CreateNamedPipeW(
                PCWSTR(name.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(1), // PIPE_ACCESS_INBOUND
                PIPE_TYPE_BYTE,
                PIPE_UNLIMITED_INSTANCES,
                0,
                65536,
                0,
                None,
            )
        };
        if server.0 as isize == -1 {
            std::thread::sleep(std::time::Duration::from_millis(200));
            continue;
        }
        let connected = match unsafe { ConnectNamedPipe(server, None) } {
            Ok(()) => true,
            Err(e) => e.code().0 as u32 == 535, // ERROR_PIPE_CONNECTED
        };
        if !connected {
            let _ = unsafe { CloseHandle(server) };
            std::thread::sleep(std::time::Duration::from_millis(50));
            continue;
        }
        let mut buf = vec![0u8; 4096];
        let mut read = 0u32;
        let ok = unsafe { ReadFile(server, Some(&mut buf), Some(&mut read), None) }.is_ok();
        let _ = unsafe { CloseHandle(server) };
        // Any secondary launch (even with no argument, e.g. a Start-menu
        // shortcut) must surface the existing window from the tray.
        let _ = proxy.send_event(UserEvent::ShowWindow);
        if ok && read > 0 {
            let text = String::from_utf8_lossy(&buf[..read as usize]).into_owned();
            if !text.trim().is_empty() {
                let js = format!(
                    "window.__rxEvent(\"agent-navigate\", {{\"path\": {}, \"fromSecondInstance\": true}});",
                    serde_json::to_string(&text).unwrap_or_else(|_| "\"\"".to_string())
                );
                let _ = proxy.send_event(UserEvent::EvalScript(js));
            }
        }
    });
}

static SESSION_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn undo_file_path() -> PathBuf {
    app_data_dir().join("undo.json")
}

fn load_persisted_undo() -> UndoStack {
    let p = undo_file_path();
    if undo_remember() {
        if let Ok(text) = std::fs::read_to_string(&p) {
            if let Some(stack) = UndoStack::from_persisted_json(&text) {
                return stack;
            }
        }
    }
    UndoStack::default()
}

fn save_persisted_undo(state: &AppState) {
    if !undo_remember() {
        return;
    }
    let json = {
        let undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
        undo.persisted_json()
    };
    if let Some(json) = json {
        let _guard = SESSION_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _ = TagStore::write_atomic(&undo_file_path(), json.as_bytes());
    }
}

fn find_teracopy() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for var in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Ok(base) = std::env::var(var) {
            candidates.push(PathBuf::from(base).join("TeraCopy").join("TeraCopy.exe"));
        }
    }
    candidates.push(PathBuf::from(r"C:\Program Files\TeraCopy\TeraCopy.exe"));
    candidates.push(PathBuf::from(r"C:\Program Files (x86)\TeraCopy\TeraCopy.exe"));
    candidates.into_iter().find(|p| p.is_file())
}

fn run_external_copy(
    handler: &str,
    mode: &str,
    sources: &[PathBuf],
    dest: &Path,
) -> (Vec<PathBuf>, Option<String>) {
    use std::process::Command;
    match handler {
        "robocopy" => {
            if let Err(e) = std::fs::create_dir_all(dest) {
                return (Vec::new(), Some(e.to_string()));
            }
            let mut completed: Vec<PathBuf> = Vec::new();
            for src in sources {
                let is_real_dir = std::fs::symlink_metadata(src)
                    .map(|m| m.is_dir())
                    .unwrap_or(false);
                let mut cmd = Command::new("robocopy");
                let dest_final: PathBuf = if is_real_dir {
                    // Robocopy copies the CONTENTS of src into the given
                    // destination; mirror the built-in engine by copying
                    // into dest/<name> instead of flattening into dest.
                    let dir_name = src
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "folder".to_string());
                    dest.join(dir_name)
                } else {
                    dest.to_path_buf()
                };
                if is_real_dir {
                    if let Err(e) = std::fs::create_dir_all(&dest_final) {
                        return (completed, Some(e.to_string()));
                    }
                    cmd.arg(src);
                } else {
                    let parent = src
                        .parent()
                        .map(|p| p.to_path_buf())
                        .unwrap_or_else(|| PathBuf::from("."));
                    let fname = match src.file_name() {
                        Some(n) => n.to_string_lossy().into_owned(),
                        None => String::new(),
                    };
                    cmd.arg(parent).arg(dest).arg(fname);
                    if mode == "move" {
                        cmd.arg("/MOV");
                    }
                    cmd.args(["/R:1", "/W:1", "/NP", "/NFL", "/NDL", "/NJH"]);
                    let status = match cmd.status() {
                        Ok(st) => st,
                        Err(e) => return (completed, Some(e.to_string())),
                    };
                    let code = status.code().unwrap_or(99);
                    if code >= 8 {
                        return (completed, Some(format!("robocopy завершился с кодом {code}")));
                    }
                    completed.push(src.clone());
                    continue;
                }
                cmd.arg(&dest_final);
                cmd.args(["/E", "/R:1", "/W:1", "/NP", "/NFL", "/NDL", "/NJH"]);
                if mode == "move" {
                    cmd.arg("/MOVE");
                }
                let status = match cmd.status() {
                    Ok(st) => st,
                    Err(e) => return (completed, Some(e.to_string())),
                };
                let code = status.code().unwrap_or(99);
                if code >= 8 {
                    return (completed, Some(format!("robocopy завершился с кодом {code}")));
                }
                if mode == "move" {
                    // /MOVE should remove the emptied source tree; if a
                    // shell remains, take it away now that it is empty.
                    let _ = std::fs::remove_dir(src);
                }
                completed.push(src.clone());
            }
            (completed, None)
        }
        "teracopy" => {
            let exe = match find_teracopy() {
                Some(p) => p,
                None => return (Vec::new(), Some("TeraCopy не найден".to_string())),
            };
            if let Err(e) = std::fs::create_dir_all(dest) {
                return (Vec::new(), Some(e.to_string()));
            }
            let verb = if mode == "move" { "/Move" } else { "/Copy" };
            let mut cmd = Command::new(exe);
            cmd.arg(verb).arg(dest);
            for src in sources {
                cmd.arg(src);
            }
            // TeraCopy runs detached in its own GUI: completion (and any
            // undo/redo bookkeeping) cannot be tracked from here.
            match cmd.spawn() {
                Ok(_) => (Vec::new(), None),
                Err(e) => (Vec::new(), Some(e.to_string())),
            }
        }
        _ => (
            Vec::new(),
            Some(format!("Неизвестный обработчик копирования: {handler}")),
        ),
    }
}

fn tags_file_path() -> PathBuf {
    app_data_dir().join("filemeta.json")
}

/// Serializes under the lock, then writes outside it: disk IO (including
/// fsync) never happens while holding the tags mutex.
fn save_tags(state: &AppState) {
    let bytes = {
        let tags = state.tags.lock().unwrap_or_else(|e| e.into_inner());
        match tags.to_bytes() {
            Ok(bytes) => bytes,
            Err(err) => {
                eprintln!("[rx] failed to serialize tags: {err}");
                return;
            }
        }
    };
    if let Err(err) = TagStore::write_atomic(&state.tags_path, &bytes) {
        eprintln!("[rx] failed to save tags: {err}");
    }
}

/// Migrates tags for exact (source, actual destination) pairs and persists
/// once. Used by every move path (queue, smart-sort, bridge, direct IPC).
pub fn migrate_tags_for_pairs(
    tags: &Arc<Mutex<TagStore>>,
    tags_path: &Path,
    pairs: &[(PathBuf, PathBuf)],
) {
    if pairs.is_empty() {
        return;
    }
    let bytes = {
        let mut guard = tags.lock().unwrap_or_else(|e| e.into_inner());
        for (src, dst) in pairs {
            guard.move_path(&src.to_string_lossy(), &dst.to_string_lossy());
        }
        match guard.to_bytes() {
            Ok(bytes) => bytes,
            Err(err) => {
                eprintln!("[rx] failed to serialize tags: {err}");
                return;
            }
        }
    };
    if let Err(err) = TagStore::write_atomic(tags_path, &bytes) {
        eprintln!("[rx] failed to save tags: {err}");
    }
}

fn tags_snapshot(state: &AppState) -> Value {
    let all = {
        let tags = state.tags.lock().unwrap_or_else(|e| e.into_inner());
        tags.all_tags()
    };
    json!({ "tags": all })
}

/// Clones the per-entry metadata under one short lock; serialization of
/// the (potentially large) entry list happens after the lock is dropped.
fn meta_snapshot(state: &AppState, entries: &[FileEntry]) -> Vec<FileMeta> {
    let tags = state.tags.lock().unwrap_or_else(|e| e.into_inner());
    entries.iter().map(|e| tags.meta_for(&e.path)).collect()
}

/// Serializes entries and attaches their color label / tags. Kept here (not in
/// rx-core) because metadata belongs to the app, not to directory listing.
fn entries_with_meta(entries: &[FileEntry], metas: &[FileMeta]) -> Vec<Value> {
    entries
        .iter()
        .zip(metas.iter())
        .map(|(entry, meta)| {
            let mut value = serde_json::to_value(entry).unwrap_or(Value::Null);
            let meta = meta.clone();
            if let Some(obj) = value.as_object_mut() {
                if let Some(color) = meta.color {
                    obj.insert("color".to_string(), Value::String(color));
                }
                if !meta.tags.is_empty() {
                    obj.insert("tags".to_string(), json!(meta.tags));
                }
                if let Some(icon) = meta.icon {
                    obj.insert("icon".to_string(), Value::String(icon));
                }
                if let Some(comment) = meta.comment {
                    obj.insert("comment".to_string(), Value::String(comment));
                }
            }
            value
        })
        .collect()
}

/// Expands `%VAR%` references using the process environment.
fn expand_env(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let var = &after[..end];
            match std::env::var(var) {
                Ok(value) => out.push_str(&value),
                Err(_) => {
                    out.push('%');
                    out.push_str(var);
                    out.push('%');
                }
            }
            rest = &after[end + 1..];
        } else {
            out.push('%');
            rest = after;
            break;
        }
    }
    out.push_str(rest);
    out
}

fn make_session_token() -> String {
    // The token gates the local media file server, so it must not be
    // predictable from pid + startup time. std's RandomState keys are
    // seeded from OS randomness; hashing with several independent
    // RandomState hashers yields an unguessable per-session token.
    use std::hash::{BuildHasher, Hasher};
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut token = String::from("rx_");
    for i in 0..4u64 {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u64(i.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        hasher.write_u128(nanos);
        hasher.write_usize(std::process::id() as usize);
        token.push_str(&format!("{:016x}", hasher.finish()));
    }
    token
}

fn main() {
    migrate_app_data_dir();
    crash::install(app_data_dir(), true);
    {
        let args: Vec<String> = std::env::args().collect();
        if args.iter().any(|a| a == "--rx-register-default-manager") {
            let result = integration::set_default_file_manager_machine(true);
            let _ = std::fs::write(
                app_data_dir().join("register-machine-result.txt"),
                match &result {
                    Ok(()) => "ok",
                    Err(e) => e.as_str(),
                },
            );
            if result.is_err() {
                std::process::exit(1);
            }
            return;
        }
        if args.iter().any(|a| a == "--rx-unregister-default-manager") {
            let result = integration::set_default_file_manager_machine(false);
            let _ = std::fs::write(
                app_data_dir().join("register-machine-result.txt"),
                match &result {
                    Ok(()) => "ok",
                    Err(e) => e.as_str(),
                },
            );
            if result.is_err() {
                std::process::exit(1);
            }
            return;
        }
    }
    let cli_path = std::env::args_os().nth(1).map(PathBuf::from).map(|p| {
        if p.is_file() {
            p.parent().map(|d| d.to_path_buf()).unwrap_or(p)
        } else {
            p
        }
    });
    #[cfg(windows)]
    let _instance_mutex = try_acquire_single_instance();
    #[cfg(windows)]
    if _instance_mutex.is_none() {
        // Secondary launch: forward the CLI path (if any) to the running
        // instance and exit without creating another window/process.
        let raw_path = std::env::args_os()
            .nth(1)
            .map(|a| a.to_string_lossy().into_owned())
            .unwrap_or_default();
        let forward_path = if raw_path.is_empty() {
            String::new()
        } else {
            let p = PathBuf::from(&raw_path);
            if p.is_file() {
                p.parent()
                    .map(|d| d.to_string_lossy().into_owned())
                    .unwrap_or(raw_path)
            } else {
                raw_path
            }
        };
        let _ = forward_to_primary(&forward_path);
        return;
    }
    let cache_dir = default_cache_dir();
    let thumb_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 16))
        .unwrap_or(8);
    let thumbs = ThumbnailPool::new(cache_dir, 512 * 1024 * 1024, thumb_threads)
        .expect("Failed to initialize ThumbnailPool");
    let media = MediaServer::start(make_session_token()).expect("Failed to start MediaServer");
    let undo = Arc::new(Mutex::new(load_persisted_undo()));
    let snapshot = Arc::new(Mutex::new(UiSnapshot::default()));

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let tags_path = tags_file_path();
    let tags = Arc::new(Mutex::new(TagStore::load(&tags_path)));

    let proxy_agent = proxy.clone();
    let agent_port = start_agent_bridge(
        snapshot.clone(),
        undo.clone(),
        Arc::clone(&tags),
        tags_path.clone(),
        move |ev_name, payload| {
            let js = format!("window.__rxEvent({:?}, {payload});", ev_name);
            let _ = proxy_agent.send_event(UserEvent::EvalScript(js));
        },
    );

    let file_queue = FileQueue::new();
    start_file_queue(
        Arc::clone(&file_queue),
        proxy.clone(),
        Arc::clone(&undo),
        Arc::clone(&tags),
        tags_path.clone(),
    );

    let state = Arc::new(AppState {
        thumbs,
        media,
        undo: Arc::clone(&undo),
        snapshot,
        watcher: Mutex::new(None),
        agent_port,
        file_queue,
        tags,
        tags_path,
        cli_path,
    });

    let window = WindowBuilder::new()
        .with_title("XRplorer")
        .with_inner_size(tao::dpi::LogicalSize::new(1440.0, 860.0))
        // Exposed client area is painted with this color while the WebView2
        // child catches up during a resize (see `webview_resize`).
        .with_background_color(webview_resize::BACKGROUND_RGBA)
        .with_visible(false)
        .build(&event_loop)
        .expect("Failed to create window");
    window.set_window_icon(
        tao::window::Icon::from_rgba(include_bytes!("../assets/rx-64.rgba").to_vec(), 64, 64).ok(),
    );

    // System tray: closing the window hides it here instead of exiting.
    // Left click toggles the window, right click opens the menu.
    let tray_menu = tray_icon::menu::Menu::new();
    let tray_toggle = tray_icon::menu::MenuItem::with_id(
        "rx-tray-toggle",
        "Показать/Скрыть",
        true,
        None,
    );
    let tray_exit =
        tray_icon::menu::MenuItem::with_id("rx-tray-exit", "Выход", true, None);
    let _ = tray_menu.append_items(&[
        &tray_toggle,
        &tray_icon::menu::PredefinedMenuItem::separator(),
        &tray_exit,
    ]);
    let tray = tray_icon::TrayIconBuilder::new()
        .with_id("rx-tray")
        .with_menu(Box::new(tray_menu))
        .with_menu_on_left_click(false)
        .with_tooltip("XRplorer")
        .with_icon(
            tray_icon::Icon::from_rgba(include_bytes!("../assets/rx-64.rgba").to_vec(), 64, 64)
                .expect("valid tray icon"),
        )
        .build()
        .ok();
    let tray_available = tray.is_some();

    let proxy_tray = proxy.clone();
    std::thread::spawn(move || {
        while let Ok(event) = tray_icon::TrayIconEvent::receiver().recv() {
            if let tray_icon::TrayIconEvent::Click {
                button: tray_icon::MouseButton::Left,
                button_state: tray_icon::MouseButtonState::Up,
                ..
            } = event
            {
                let _ = proxy_tray.send_event(UserEvent::ToggleWindow);
            }
        }
    });
    let proxy_tray_menu = proxy.clone();
    std::thread::spawn(move || {
        while let Ok(event) = tray_icon::menu::MenuEvent::receiver().recv() {
            match event.id.0.as_str() {
                "rx-tray-toggle" => {
                    let _ = proxy_tray_menu.send_event(UserEvent::ToggleWindow);
                }
                "rx-tray-exit" => {
                    let _ = proxy_tray_menu.send_event(UserEvent::Exit);
                }
                _ => {}
            }
        }
    });
    wine_hook::init(proxy.clone());
    #[cfg(windows)]
    start_instance_pipe_server(proxy.clone());

    let state_ipc = Arc::clone(&state);
    let proxy_ipc = proxy.clone();
    let proxy_drop = proxy.clone();
    let ipc_inflight = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let proxy_main_ready = proxy.clone();
    let webview = WebViewBuilder::new()
        .with_background_color((32, 32, 32, 255))
        .with_on_page_load_handler(move |event, _url| {
            if matches!(event, wry::PageLoadEvent::Finished) {
                let _ = proxy_main_ready.send_event(UserEvent::MainReady);
            }
        })
        .with_drag_drop_handler(move |event| {
            match event {
                wry::DragDropEvent::Enter { paths, position } => {
                    eprintln!("[rx] drop enter: {} paths at {:?}", paths.len(), position);
                }
                wry::DragDropEvent::Over { .. } => {}
                wry::DragDropEvent::Drop { paths, position } => {
                    eprintln!("[rx] drop: {} paths at {:?}", paths.len(), position);
                    let _ = proxy_drop.send_event(UserEvent::ExternalDrop {
                        paths,
                        x: position.0,
                        y: position.1,
                    });
                }
                wry::DragDropEvent::Leave => eprintln!("[rx] drop leave"),
                _ => {}
            }
            true
        })
        .with_custom_protocol("rx".into(), move |_id, request| {
            let path = request.uri().path();
            let (mime, body): (&str, Vec<u8>) = match path {
                "/styles.css" => ("text/css; charset=utf-8", STYLES_CSS.as_bytes().to_vec()),
                "/app.js" => (
                    "application/javascript; charset=utf-8",
                    APP_JS.as_bytes().to_vec(),
                ),
                _ => {
                    let html = INDEX_HTML
                        .replace(
                            r#"<link rel="stylesheet" href="rx://localhost/styles.css" />"#,
                            &format!("<style>{STYLES_CSS}</style>"),
                        )
                        .replace(
                            r#"<script src="rx://localhost/app.js"></script>"#,
                            &format!("<script>{APP_JS}</script>"),
                        );
                    ("text/html; charset=utf-8", html.into_bytes())
                }
            };
            wry::http::Response::builder()
                .header("Content-Type", mime)
                .body(std::borrow::Cow::Owned(body))
                .unwrap()
        })
        .with_ipc_handler(move |req| {
            let body = req.body().to_string();
            let state = Arc::clone(&state_ipc);
            let proxy = proxy_ipc.clone();

            let parsed = match serde_json::from_str::<IpcRequest>(&body) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("IPC: dropping unparsable message: {e}");
                    return;
                }
            };
            let request_id = parsed.id;
            // Bound concurrent IPC handler threads (long searches/hashes
            // must not accumulate without limit from a retry loop).
            if ipc_inflight.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 32 {
                ipc_inflight.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                let resp = err_resp(request_id, "Сервер перегружен, повторите запрос");
                if let Ok(json_str) = serde_json::to_string(&resp) {
                    let script = format!("window.__rxResolve({json_str});");
                    let _ = proxy_ipc.send_event(UserEvent::EvalScript(script));
                }
                return;
            }
            let inflight_guard = InflightGuard(Arc::clone(&ipc_inflight));
            let spawned = std::thread::Builder::new().spawn(move || {
                let _guard = inflight_guard;
                // Always answer: a panicking handler must resolve the JS
                // promise with an error instead of hanging it forever.
                let resp = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(
                    || handle_ipc(parsed, &state, &proxy),
                )) {
                    Ok(resp) => resp,
                    Err(_) => {
                        eprintln!("IPC: handler for request {request_id} panicked");
                        err_resp(request_id, "Внутренняя ошибка при выполнении команды")
                    }
                };
                match serde_json::to_string(&resp) {
                    Ok(json_str) => {
                        let script = format!("window.__rxResolve({json_str});");
                        let _ = proxy.send_event(UserEvent::EvalScript(script));
                    }
                    Err(e) => eprintln!("IPC: could not serialize response {request_id}: {e}"),
                }
            });
            if spawned.is_err() {
                eprintln!("IPC: could not spawn a thread for request {request_id}");
                let resp = err_resp(request_id, "Сервер перегружен, повторите запрос");
                if let Ok(json_str) = serde_json::to_string(&resp) {
                    let script = format!("window.__rxResolve({json_str});");
                    let _ = proxy_ipc.send_event(UserEvent::EvalScript(script));
                }
            }
        })
        .with_url("http://rx.localhost/index.html")
        .build(&window)
        .expect("Failed to build WebView2");
    webview_resize::install(&window);

    // Separate transparent always-on-top window for the Hold-LMB preview.
    // The main window (and the taskbar) are never resized or hidden.
    let overlay_window = WindowBuilder::new()
        .with_title("XRplorer Preview")
        .with_decorations(false)
        .with_always_on_top(true)
        .with_focusable(false)
        .with_visible(false)
        .with_inner_size(tao::dpi::LogicalSize::new(640.0, 480.0))
        .build(&event_loop)
        .expect("Failed to create preview overlay window");
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        let _ = overlay_window.set_skip_taskbar(true);
        // Click-through: the overlay must never swallow the mouseup that ends
        // the hold gesture in the main window.
        unsafe {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{
                GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE,
                WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
            };
            let hwnd = HWND(overlay_window.hwnd() as *mut std::ffi::c_void);
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            SetWindowLongPtrW(
                hwnd,
                GWL_EXSTYLE,
                ex | WS_EX_TRANSPARENT.0 as isize
                    | WS_EX_NOACTIVATE.0 as isize
                    | WS_EX_TOOLWINDOW.0 as isize,
            );
        }
    }
    let proxy_overlay = proxy.clone();
    let overlay_webview = WebViewBuilder::new()
        .with_ipc_handler(move |req| {
            let body = req.body().to_string();
            if let Ok(value) = serde_json::from_str::<Value>(&body) {
                if let Some(token) = value["token"].as_u64() {
                    let _ = proxy_overlay.send_event(UserEvent::OverlayReady { token });
                }
            }
        })
        .with_html(OVERLAY_HTML)
        .build(&overlay_window)
        .expect("Failed to build preview overlay webview");

    let mut overlay_token: u64 = 0;
    let mut overlay_pending: Option<u64> = None;
    let mut overlay_just_shown = false;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(UserEvent::EvalScript(js)) => {
                if let Err(err) = webview.evaluate_script(&js) {
                    eprintln!("[rx] evaluate_script failed: {err}");
                }
            }
            Event::UserEvent(UserEvent::MainReady) => {
                window.set_visible(true);
            }
            Event::UserEvent(UserEvent::Exit) => *control_flow = ControlFlow::Exit,
            Event::UserEvent(UserEvent::WindowState(mode)) => {
                match mode.as_str() {
                    "maximized" => window.set_maximized(true),
                    "normal" => {
                        window.set_maximized(false);
                        window.set_visible(true);
                    }
                    "minimized" => window.set_minimized(true),
                    _ => {}
                }
            }
            Event::UserEvent(UserEvent::ToggleWindow) => {
                if window.is_visible() {
                    window.set_visible(false);
                    overlay_pending = None;
                    let _ = overlay_webview
                        .evaluate_script("window.hideMedia && window.hideMedia();");
                    overlay_window.set_visible(false);
                } else {
                    window.set_visible(true);
                    window.set_minimized(false);
                    window.set_focus();
                }
            }
            Event::UserEvent(UserEvent::ShowWindow) => {
                window.set_visible(true);
                window.set_minimized(false);
                window.set_focus();
            }
            Event::UserEvent(UserEvent::SetWineHook(enabled)) => {
                if let Err(err) = wine_hook::set_enabled(enabled) {
                    eprintln!("[rx] {err}");
                }
            }
            Event::UserEvent(UserEvent::Overlay(media)) => match media {
                Some(media) => {
                    overlay_token += 1;
                    let token = overlay_token;
                    overlay_pending = Some(token);
                    let css_w = media["width"].as_f64().unwrap_or(640.0).max(80.0);
                    let css_h = media["height"].as_f64().unwrap_or(480.0).max(60.0);
                    if let Some(monitor) = window
                        .current_monitor()
                        .or_else(|| window.primary_monitor())
                    {
                        let scale = monitor.scale_factor();
                        let mon_size = monitor.size();
                        let mon_pos = monitor.position();
                        let w = ((css_w * scale).round() as u32).min(mon_size.width);
                        let h = ((css_h * scale).round() as u32).min(mon_size.height);
                        let max_x = mon_pos.x + (mon_size.width.saturating_sub(w)) as i32;
                        let max_y = mon_pos.y + (mon_size.height.saturating_sub(h)) as i32;
                        let is_tall = h >= (mon_size.height as f64 * 0.72) as u32;
                        let (x, y) = if !is_tall && media["anchor"].is_object() {
                            let origin = window
                                .inner_position()
                                .unwrap_or(tao::dpi::PhysicalPosition::new(0, 0));
                            let win_scale = window.scale_factor();
                            let a_top = origin.y
                                + (media["anchor"]["top"].as_f64().unwrap_or(0.0) * win_scale)
                                    .round() as i32;
                            let a_right = origin.x
                                + (media["anchor"]["right"].as_f64().unwrap_or(0.0) * win_scale)
                                    .round() as i32;
                            let a_bottom = origin.y
                                + (media["anchor"]["bottom"].as_f64().unwrap_or(0.0) * win_scale)
                                    .round() as i32;
                            let raw_x = a_right - w as i32;
                            let raw_y = (a_top + a_bottom) / 2 - (h as i32 / 2);
                            (raw_x.clamp(mon_pos.x, max_x), raw_y.clamp(mon_pos.y, max_y))
                        } else {
                            let cx = mon_pos.x + ((mon_size.width - w) / 2) as i32;
                            let cy = if media["topAlign"].as_bool().unwrap_or(false)
                                && h >= mon_size.height
                            {
                                mon_pos.y
                            } else {
                                mon_pos.y + ((mon_size.height - h) / 2) as i32
                            };
                            (cx, cy)
                        };
                        overlay_window.set_outer_position(tao::dpi::PhysicalPosition::new(x, y));
                        overlay_window.set_inner_size(tao::dpi::PhysicalSize::new(w, h));
                    }
                    let mut media = media;
                    if let Some(obj) = media.as_object_mut() {
                        obj.insert("token".into(), json!(token));
                    }
                    // The window stays hidden until the media has loaded in
                    // the overlay webview (OverlayReady), so an empty dark
                    // rectangle is never flashed on screen.
                    let script = format!("window.showMedia && window.showMedia({media});");
                    if let Err(err) = overlay_webview.evaluate_script(&script) {
                        eprintln!("[rx] overlay script failed: {err}");
                    }
                }
                None => {
                    overlay_pending = None;
                    overlay_just_shown = false;
                    let _ =
                        overlay_webview.evaluate_script("window.hideMedia && window.hideMedia();");
                    overlay_window.set_visible(false);
                }
            },
            Event::UserEvent(UserEvent::OverlayReady { token }) => {
                if overlay_pending == Some(token) {
                    overlay_pending = None;
                    overlay_window.set_always_on_top(true);
                    overlay_window.set_visible(true);
                    overlay_just_shown = true;
                }
            }
            Event::UserEvent(UserEvent::OverlayScroll(dy)) => {
                if dy.is_finite() {
                    let clamped = dy.clamp(-5000.0, 5000.0);
                    let script = format!("window.scrollOverlay && window.scrollOverlay({clamped});");
                    let _ = overlay_webview.evaluate_script(&script);
                }
            }
            Event::UserEvent(UserEvent::OpenWith { path }) => {
                use std::os::windows::ffi::OsStrExt;
                use tao::platform::windows::WindowExtWindows;
                use windows::core::PCWSTR;
                use windows::Win32::UI::Shell::{
                    SHOpenWithDialog, OAIF_ALLOW_REGISTRATION, OAIF_EXEC, OPENASINFO,
                };
                let wide: Vec<u16> = path
                    .as_os_str()
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                let info = OPENASINFO {
                    pcszFile: PCWSTR(wide.as_ptr()),
                    pcszClass: PCWSTR::null(),
                    oaifInFlags: OAIF_ALLOW_REGISTRATION | OAIF_EXEC,
                };
                let hwnd = windows::Win32::Foundation::HWND(window.hwnd() as *mut std::ffi::c_void);
                match unsafe { SHOpenWithDialog(hwnd, &info) } {
                    Ok(()) => {}
                    Err(err) => eprintln!("[rx] SHOpenWithDialog failed: {err}"),
                }
            }
            Event::UserEvent(UserEvent::OpenTerminal { path }) => {
                open_terminal(&path);
            }
            Event::UserEvent(UserEvent::ShellMenu {
                paths,
                x,
                y,
                background,
            }) => {
                use tao::platform::windows::WindowExtWindows;
                let hwnd = windows::Win32::Foundation::HWND(window.hwnd() as *mut std::ffi::c_void);
                let origin = window
                    .inner_position()
                    .unwrap_or(tao::dpi::PhysicalPosition::new(0, 0));
                let scale = window.scale_factor();
                let px = origin.x.saturating_add((x * scale).round() as i32);
                let py = origin.y.saturating_add((y * scale).round() as i32);
                match shell_menu::show(hwnd, &paths, px, py, background) {
                    shell_menu::ShellMenuOutcome::None => {}
                    shell_menu::ShellMenuOutcome::Rename => {
                        let _ = webview.evaluate_script("window.__rxEvent(\"shell-rename\", {});");
                    }
                    shell_menu::ShellMenuOutcome::Created(created) => {
                        let payload = json!({ "path": created.to_string_lossy() });
                        let js = format!("window.__rxEvent(\"shell-created\", {payload});");
                        let _ = webview.evaluate_script(&js);
                    }
                }
            }
            Event::UserEvent(UserEvent::DragOut { paths }) => {
                use tao::platform::windows::WindowExtWindows;
                let hwnd = windows::Win32::Foundation::HWND(window.hwnd() as *mut std::ffi::c_void);
                if let Err(err) = shell_drag::drag_out(hwnd, &paths) {
                    eprintln!("[rx] drag out failed: {err}");
                }
            }
            Event::UserEvent(UserEvent::FileQueue(payload)) => {
                let js = format!("window.__rxEvent(\"transfer\", {payload});");
                if let Err(err) = webview.evaluate_script(&js) {
                    eprintln!("[rx] transfer event failed: {err}");
                }
            }
            Event::UserEvent(UserEvent::ExternalDrop { paths, x, y }) => {
                let scale = window.scale_factor();
                let css_x = (x as f64 / scale).round();
                let css_y = (y as f64 / scale).round();
                let path_list: Vec<String> =
                    paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                let paths_json = serde_json::to_string(&path_list)
                    .unwrap_or_else(|_| "[]".to_string());
                let js = format!(
                    "window.__rxExternalDrop && window.__rxExternalDrop({paths_json}, {css_x}, {css_y});"
                );
                if let Err(err) = webview.evaluate_script(&js) {
                    eprintln!("[rx] external drop script failed: {err}");
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                window_id,
                ..
            } => {
                if window_id == overlay_window.id() {
                    overlay_pending = None;
                    overlay_window.set_visible(false);
                } else if tray_available && TRAY_ON_CLOSE.load(AtomicOrdering::SeqCst) {
                    // The × button minimizes to the tray; exit via the tray
                    // menu or File → Выход.
                    overlay_pending = None;
                    let _ = overlay_webview
                        .evaluate_script("window.hideMedia && window.hideMedia();");
                    overlay_window.set_visible(false);
                    window.set_visible(false);
                } else {
                    *control_flow = ControlFlow::Exit;
                }
            }
            Event::WindowEvent {
                event: WindowEvent::Focused(false),
                window_id,
                ..
            } => {
                // Losing focus (Alt+Tab etc.) while a hold-preview is up:
                // the main webview may never see mouseup, so dismiss the
                // overlay here instead of stranding it over other apps.
                // Exception: showing the overlay itself can steal focus
                // from the main window (one Focused(false) right after
                // the show); swallowing that one event keeps the
                // hold-preview from blinking out instantly.
                if window_id == window.id() {
                    if overlay_just_shown {
                        overlay_just_shown = false;
                    } else {
                        overlay_pending = None;
                        let _ = overlay_webview
                            .evaluate_script("window.hideMedia && window.hideMedia();");
                        overlay_window.set_visible(false);
                    }
                }
            }
            _ => {}
        }
    });
}

fn ok_resp(id: u64, data: Value) -> IpcResponse {
    IpcResponse {
        id,
        ok: true,
        data,
        error: None,
    }
}

fn err_resp(id: u64, msg: impl Into<String>) -> IpcResponse {
    IpcResponse {
        id,
        ok: false,
        data: Value::Null,
        error: Some(msg.into()),
    }
}

fn handle_ipc(
    req: IpcRequest,
    state: &Arc<AppState>,
    proxy: &tao::event_loop::EventLoopProxy<UserEvent>,
) -> IpcResponse {
    let id = req.id;
    match req.cmd.as_str() {
        "init" => {
            let drives = list_drives();
            let home_dir = std::env::var("USERPROFILE")
                .or_else(|_| std::env::var("HOME"))
                .unwrap_or_else(|_| {
                    drives
                        .first()
                        .map(|d| d.path.clone())
                        .unwrap_or_else(|| "C:\\".to_string())
                });
            ok_resp(
                id,
                json!({
                    "drives": drives,
                    "homeDir": home_dir,
                    "quickAccess": quick_access_folders(),
                    "cliPath": state.cli_path.as_ref().map(|p| p.to_string_lossy()),
                    "sevenZip": sevenzip::find_7zip().is_some(),
                    "mediaPort": state.media.addr.port(),
                    "mediaToken": state.media.token,
                    "agentPort": state.agent_port,
                    "version": env!("CARGO_PKG_VERSION"),
                    "backupPath": app_data_dir().join("settings-backup.json"),
                }),
            )
        }
        "list_dir" => {
            let path_str = req.args["path"].as_str().unwrap_or("");
            let show_hidden = req.args["showHidden"].as_bool().unwrap_or(false);
            let sort_field: SortField =
                serde_json::from_value(req.args["sortField"].clone()).unwrap_or(SortField::Name);
            let sort_order: SortOrder =
                serde_json::from_value(req.args["sortOrder"].clone()).unwrap_or(SortOrder::Asc);
            let mut sort_keys = vec![(sort_field, sort_order)];
            if let Ok(second_field) =
                serde_json::from_value::<SortField>(req.args["sortField2"].clone())
            {
                let second_order: SortOrder =
                    serde_json::from_value(req.args["sortOrder2"].clone())
                        .unwrap_or(SortOrder::Asc);
                if second_field != sort_field {
                    sort_keys.push((second_field, second_order));
                }
            }

            let path = Path::new(path_str);
            let folders_first = req.args["foldersFirst"].as_bool().unwrap_or(true);
            let folders_always_asc =
                req.args["foldersAlwaysAsc"].as_bool().unwrap_or(false);
            let sort_by_base = req.args["sortByBase"].as_bool().unwrap_or(false);
            match list_directory(path, show_hidden) {
                Ok(mut entries) => {
                    sort_entries_by_with_opts(
                        &mut entries,
                        &sort_keys,
                        folders_first,
                        folders_always_asc,
                        sort_by_base,
                    );
                    let (free_bytes, total_bytes) = get_disk_free_bytes(path).unwrap_or((0, 0));
                    let metas = meta_snapshot(state, &entries);
                    ok_resp(
                        id,
                        json!({
                            "entries": entries_with_meta(&entries, &metas),
                            "freeBytes": free_bytes,
                            "totalBytes": total_bytes,
                        }),
                    )
                }
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "dir_stats" => {
            let path_str = req.args["path"].as_str().unwrap_or("");
            let path = Path::new(path_str);
            if let Some(size) = everything::folder_size(path) {
                ok_resp(
                    id,
                    json!({
                        "size": size,
                        "files": Value::Null,
                        "dirs": Value::Null,
                        "truncated": false,
                        "indexed": true,
                    }),
                )
            } else {
                let stats = dir_stats(path, std::time::Duration::from_millis(1500), 100_000);
                ok_resp(
                    id,
                    json!({
                        "size": stats.size,
                        "files": stats.files,
                        "dirs": stats.dirs,
                        "truncated": stats.truncated,
                        "indexed": false,
                    }),
                )
            }
        }
        "search_files" => {
            let root = PathBuf::from(req.args["root"].as_str().unwrap_or(""));
            let opts = SearchOptions {
                pattern: req.args["pattern"].as_str().unwrap_or("").to_string(),
                extensions: serde_json::from_value(req.args["extensions"].clone())
                    .unwrap_or_default(),
                max_results: req
                    .args["maxResults"]
                    .as_u64()
                    .unwrap_or(2000)
                    .min(1_000_000) as usize,
                max_depth: req.args["maxDepth"].as_u64().unwrap_or(64).min(256) as usize,
                show_hidden: req.args["showHidden"].as_bool().unwrap_or(false),
                min_size: req.args["minSize"].as_u64(),
                max_size: req.args["maxSize"].as_u64(),
                modified_after_ms: req.args["modifiedAfterMs"].as_u64(),
                modified_before_ms: req.args["modifiedBeforeMs"].as_u64(),
                match_case: req.args["matchCase"].as_bool().unwrap_or(false),
                follow_links: req.args["followLinks"].as_bool().unwrap_or(false),
                max_duration_ms: req
                    .args["maxDurationMs"]
                    .as_u64()
                    .unwrap_or(30_000)
                    .min(600_000),
            };
            let indexed_entries = everything::search_names(
                &root,
                &opts.pattern,
                u32::try_from(opts.max_results).unwrap_or(u32::MAX),
            )
                    .filter(|paths| !paths.is_empty())
                    .map(|paths| {
                        paths
                            .iter()
                            .filter_map(|path| rx_core::entry_from_path(path, opts.show_hidden))
                            .filter(|entry| {
                                opts.min_size.is_none_or(|min| entry.size >= min)
                                    && opts.max_size.is_none_or(|max| entry.size <= max)
                                    && opts
                                        .modified_after_ms
                                        .is_none_or(|after| entry.modified_ms >= after)
                                    && opts
                                        .modified_before_ms
                                        .is_none_or(|before| entry.modified_ms <= before)
                            })
                            .collect::<Vec<FileEntry>>()
                    });
            let indexed = indexed_entries.is_some();
            let entries = indexed_entries.unwrap_or_else(|| search_files(&root, &opts));
            let metas = meta_snapshot(state, &entries);
            ok_resp(
                id,
                json!({ "entries": entries_with_meta(&entries, &metas), "indexed": indexed }),
            )
        }
        "find_duplicates" => {
            let root = PathBuf::from(req.args["root"].as_str().unwrap_or(""));
            let opts = SearchOptions {
                pattern: req.args["pattern"].as_str().unwrap_or("").to_string(),
                extensions: serde_json::from_value(req.args["extensions"].clone())
                    .unwrap_or_default(),
                max_results: req
                    .args["maxResults"]
                    .as_u64()
                    .unwrap_or(2000)
                    .min(1_000_000) as usize,
                max_depth: req.args["maxDepth"].as_u64().unwrap_or(64).min(256) as usize,
                show_hidden: req.args["showHidden"].as_bool().unwrap_or(false),
                min_size: req.args["minSize"].as_u64(),
                max_size: req.args["maxSize"].as_u64(),
                modified_after_ms: req.args["modifiedAfterMs"].as_u64(),
                modified_before_ms: req.args["modifiedBeforeMs"].as_u64(),
                match_case: req.args["matchCase"].as_bool().unwrap_or(false),
                follow_links: req.args["followLinks"].as_bool().unwrap_or(false),
                max_duration_ms: req
                    .args["maxDurationMs"]
                    .as_u64()
                    .unwrap_or(30_000)
                    .min(600_000),
            };
            let max_groups = req.args["maxGroups"].as_u64().unwrap_or(200).min(10_000) as usize;
            let groups = find_duplicates(&root, &opts, max_groups);
            let group_count = groups.len();
            let file_count: usize = groups.iter().map(|g| g.files.len()).sum();
            let groups: Vec<Value> = groups
                .iter()
                .map(|g| {
                    let metas = meta_snapshot(state, &g.files);
                    json!({
                        "size": g.size,
                        "files": entries_with_meta(&g.files, &metas),
                    })
                })
                .collect();
            ok_resp(
                id,
                json!({ "groups": groups, "groupCount": group_count, "fileCount": file_count }),
            )
        }
        "file_hash" => {
            let paths: Vec<String> =
                serde_json::from_value(req.args["paths"].clone()).unwrap_or_default();
            let Some(algo) = HashAlgorithm::parse(req.args["algo"].as_str().unwrap_or("sha256"))
            else {
                return err_resp(id, "unknown hash algorithm");
            };
            let results: Vec<Value> = paths
                .iter()
                .map(|path| match hash_file(Path::new(path), algo) {
                    Ok(hash) => json!({ "path": path, "hash": hash }),
                    Err(err) => json!({ "path": path, "error": err }),
                })
                .collect();
            ok_resp(id, json!({ "results": results, "algorithm": algo.name() }))
        }
        "set_file_icon" => {
            let path = req.args["path"].as_str().unwrap_or("").to_string();
            let icon = req.args["icon"].as_str().map(|s| s.to_string());
            let changed = state.tags.lock().unwrap_or_else(|e| e.into_inner()).set_icon(&path, icon.as_deref());
            if changed {
                save_tags(state);
            }
            ok_resp(id, json!({ "changed": changed }))
        }
        "set_file_comment" => {
            let path = req.args["path"].as_str().unwrap_or("").to_string();
            let comment = req.args["comment"].as_str().map(|s| s.to_string());
            let changed = state
                .tags
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .set_comment(&path, comment.as_deref());
            if changed {
                save_tags(state);
            }
            ok_resp(id, json!({ "changed": changed }))
        }
        "set_attributes" => {
            let paths: Vec<String> =
                serde_json::from_value(req.args["paths"].clone()).unwrap_or_default();
            let flags = AttributeFlags {
                readonly: req.args["readonly"].as_bool().unwrap_or(false),
                hidden: req.args["hidden"].as_bool().unwrap_or(false),
                system: req.args["system"].as_bool().unwrap_or(false),
                archive: req.args["archive"].as_bool().unwrap_or(false),
            };
            let mut errors = Vec::new();
            let mut updated = 0usize;
            for path in &paths {
                match set_attributes(Path::new(path), flags) {
                    Ok(()) => updated += 1,
                    Err(err) => errors.push(err),
                }
            }
            if errors.is_empty() {
                ok_resp(id, json!({ "updated": updated }))
            } else {
                err_resp(id, errors.join("; "))
            }
        }
        "set_file_times" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            let created = req.args["createdMs"].as_u64();
            let modified = req.args["modifiedMs"].as_u64();
            match set_file_times(&path, created, modified) {
                Ok(()) => ok_resp(id, json!({ "ok": true })),
                Err(err) => err_resp(id, err),
            }
        }
        "expand_path" => {
            let mut path = req.args["path"].as_str().unwrap_or("").to_string();
            if path == "~" {
                path = std::env::var("USERPROFILE").unwrap_or(path);
            } else if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\"))
            {
                let home = std::env::var("USERPROFILE").unwrap_or_default();
                path = format!("{home}\\{rest}");
            }
            ok_resp(id, json!({ "path": expand_env(&path) }))
        }
        "new_instance" => {
            let path = req.args["path"].as_str().unwrap_or("");
            let exe = std::env::current_exe().map_err(|e| e.to_string());
            match exe {
                Ok(exe) => {
                    let mut cmd = std::process::Command::new(exe);
                    if !path.is_empty() {
                        cmd.arg(path);
                    }
                    match cmd.spawn() {
                        Ok(child) => ok_resp(id, json!({ "pid": child.id() })),
                        Err(e) => err_resp(id, e.to_string()),
                    }
                }
                Err(e) => err_resp(id, e),
            }
        }
        "run_with" => {
            let program = req.args["program"]
                .as_str()
                .unwrap_or("")
                .trim()
                .trim_matches('"')
                .to_string();
            let path = req.args["path"].as_str().unwrap_or("").to_string();
            if program.is_empty() {
                err_resp(id, "не задана программа")
            } else {
                let mut command = std::process::Command::new(&program);
                if !path.is_empty() {
                    command.arg(&path);
                }
                match command.spawn() {
                    Ok(child) => ok_resp(id, json!({ "pid": child.id() })),
                    Err(e) => err_resp(id, format!("{program}: {e}")),
                }
            }
        }
        "open_with_apps" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            let apps: Vec<Value> = associations::open_with_apps(&path)
                .into_iter()
                .map(|(label, command)| json!({ "label": label, "command": command }))
                .collect();
            ok_resp(id, json!({ "apps": apps }))
        }
        "entries_for_paths" => {
            let paths: Vec<String> =
                serde_json::from_value(req.args["paths"].clone()).unwrap_or_default();
            let entries: Vec<FileEntry> = paths
                .iter()
                .filter_map(|path| rx_core::entry_from_path(Path::new(path), true))
                .collect();
            let metas = meta_snapshot(state, &entries);
            ok_resp(id, json!({ "entries": entries_with_meta(&entries, &metas) }))
        }
        "wipe" => {
            let paths = parse_paths(&req.args["paths"]);
            let passes = req.args["passes"].as_u64().unwrap_or(2).clamp(1, 10) as u32;
            let result = rx_core::wipe_items(&paths, passes);
            ok_resp(id, serde_json::to_value(result).unwrap_or(Value::Null))
        }
        "compare_files" => {
            let left = PathBuf::from(req.args["left"].as_str().unwrap_or(""));
            let right = PathBuf::from(req.args["right"].as_str().unwrap_or(""));
            match rx_core::diff_files(&left, &right) {
                Ok(lines) => ok_resp(
                    id,
                    json!({
                        "lines": lines,
                        "leftName": left.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                        "rightName": right.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                    }),
                ),
                Err(e) => err_resp(id, e),
            }
        }
        "search_contents" => {
            let root = PathBuf::from(req.args["root"].as_str().unwrap_or(""));
            let opts = ContentSearchOptions {
                pattern: req.args["pattern"].as_str().unwrap_or("").to_string(),
                extensions: serde_json::from_value(req.args["extensions"].clone())
                    .unwrap_or_default(),
                max_file_bytes: req
                    .args["maxFileBytes"]
                    .as_u64()
                    .unwrap_or(8 * 1024 * 1024)
                    .min(64 * 1024 * 1024),
                max_results: req.args["maxResults"].as_u64().unwrap_or(200).min(10_000) as usize,
                max_files: req
                    .args["maxFiles"]
                    .as_u64()
                    .unwrap_or(50_000)
                    .min(1_000_000) as usize,
                max_depth: req.args["maxDepth"].as_u64().unwrap_or(64).min(256) as usize,
                max_duration_ms: req
                    .args["maxDurationMs"]
                    .as_u64()
                    .unwrap_or(3000)
                    .min(120_000),
                show_hidden: req.args["showHidden"].as_bool().unwrap_or(false),
                match_case: req.args["matchCase"].as_bool().unwrap_or(false),
            };
            let matches = search_file_contents(&root, &opts);
            ok_resp(id, json!({ "matches": matches }))
        }
        "request_thumbs" => {
            let items: Vec<ThumbRequest> =
                serde_json::from_value(req.args["items"].clone()).unwrap_or_default();
            let px = req.args["px"].as_u64().unwrap_or(160).clamp(16, 1024) as u32;
            let fresh = req.args["freshEpoch"].as_bool().unwrap_or(false);
            let high_quality = req.args["quality"].as_str() == Some("highquality");
            if fresh {
                state.thumbs.cancel();
            }
            let proxy = proxy.clone();
            // Clone handle (shared allowlist + token) so thumb URLs are
            // issued through file_url like every other media URL.
            let media = state.media.clone();

            let epoch = state.thumbs.submit_batch(items, px, high_quality, move |ready| {
                let thumb_url = if ready.thumb_path.is_empty() {
                    String::new()
                } else {
                    media.file_url(&ready.thumb_path)
                };
                let payload = json!({
                    "epoch": ready.epoch,
                    "filePath": ready.file_path,
                    "thumbUrl": thumb_url,
                    "mtimeMs": ready.mtime_ms,
                    "size": ready.size,
                    "px": ready.px,
                    "done": ready.done,
                    "total": ready.total,
                });
                let js = format!("window.__rxEvent('thumb-ready', {payload});");
                let _ = proxy.send_event(UserEvent::EvalScript(js));
            });
            ok_resp(id, json!({ "epoch": epoch }))
        }
        "check_update" => {
            let source = req.args["source"].as_str().unwrap_or("");
            match update::check_update(source, env!("CARGO_PKG_VERSION")) {
                Ok(info) => ok_resp(id, info),
                Err(e) => err_resp(id, e),
            }
        }
        "inspect_file" => {
            let path_str = req.args["path"].as_str().unwrap_or("");
            let path = Path::new(path_str);
            let extension = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default();
            const EXTERNAL_ARCHIVES: [&str; 11] = [
                "7z", "rar", "tar", "gz", "tgz", "xz", "bz2", "cab", "iso", "lzma", "zst",
            ];
            if EXTERNAL_ARCHIVES.contains(&extension.as_str()) && sevenzip::find_7zip().is_some() {
                if let Ok(entries) = sevenzip::list(path) {
                    let total = entries.len();
                    return ok_resp(
                        id,
                        json!({ "kind": "zip", "entries": entries, "total": total }),
                    );
                }
            }
            state.media.set_active_remux(Some(path));
            let media_url = state.media.file_url(path_str);
            let utf8_detect = req.args["utf8Detect"].as_bool().unwrap_or(true);
            let preview = inspect_file_opts(path, &media_url, utf8_detect);
            ok_resp(id, serde_json::to_value(preview).unwrap_or(Value::Null))
        }
        "cancel_remux" => {
            state.media.set_active_remux(None);
            ok_resp(id, json!({ "ok": true }))
        }
        "get_tags" => ok_resp(id, tags_snapshot(state)),
        "set_color" => {
            let paths = parse_paths(&req.args["paths"]);
            let color = req.args["color"].as_str().map(str::to_string);
            let changed = {
                let mut tags = state.tags.lock().unwrap_or_else(|e| e.into_inner());
                let mut changed = false;
                for p in &paths {
                    changed |= tags.set_color(&p.to_string_lossy(), color.as_deref());
                }
                changed
            };
            if changed {
                save_tags(state);
            }
            ok_resp(id, tags_snapshot(state))
        }
        "add_tag" => {
            let paths = parse_paths(&req.args["paths"]);
            let tag = req.args["tag"].as_str().unwrap_or("");
            let changed = {
                let mut tags = state.tags.lock().unwrap_or_else(|e| e.into_inner());
                let mut changed = false;
                for p in &paths {
                    changed |= tags.add_tag(&p.to_string_lossy(), tag);
                }
                changed
            };
            if changed {
                save_tags(state);
            }
            ok_resp(id, tags_snapshot(state))
        }
        "remove_tag" => {
            let paths = parse_paths(&req.args["paths"]);
            let tag = req.args["tag"].as_str().unwrap_or("");
            let changed = {
                let mut tags = state.tags.lock().unwrap_or_else(|e| e.into_inner());
                let mut changed = false;
                for p in &paths {
                    changed |= tags.remove_tag(&p.to_string_lossy(), tag);
                }
                changed
            };
            if changed {
                save_tags(state);
            }
            ok_resp(id, tags_snapshot(state))
        }
        "copy_items" => {
            let sources: Vec<PathBuf> = parse_paths(&req.args["sources"]);
            let dest = PathBuf::from(req.args["destDir"].as_str().unwrap_or(""));
            let conflict = parse_conflict(&req.args["conflict"]);
            let rename_to = req.args["renameTo"].as_str().map(|s| s.to_string());
            match copy_items_with(&sources, &dest, conflict, rename_to.as_deref()) {
                Ok(r) => ok_resp(id, serde_json::to_value(r).unwrap_or(Value::Null)),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "move_items" => {
            let sources: Vec<PathBuf> = parse_paths(&req.args["sources"]);
            let dest = PathBuf::from(req.args["destDir"].as_str().unwrap_or(""));
            let conflict = parse_conflict(&req.args["conflict"]);
            let rename_to = req.args["renameTo"].as_str().map(|s| s.to_string());
            // Record into a scratch stack and merge under the real lock
            // afterwards: the shared undo lock is never held across the
            // transfer (a hung share would freeze all undo operations).
            // The scratch stack's Move pairs are exactly the items that
            // actually landed (with their real destinations), which is
            // also the correct set for tag migration under every
            // conflict policy - no plain-name guessing needed.
            let mut local_undo = UndoStack::default();
            let result = move_items_with(
                &sources,
                &dest,
                conflict,
                rename_to.as_deref(),
                Some(&mut local_undo),
            );
            let actions = local_undo.take_undo_actions();
            let mut moved_pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
            for action in &actions {
                if let UndoAction::Move { pairs } = action {
                    moved_pairs.extend(pairs.iter().cloned());
                }
            }
            if !actions.is_empty() {
                let mut real = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                for action in actions {
                    real.push(action);
                }
            }
            match result {
                Ok(r) => {
                    migrate_tags_for_pairs(&state.tags, &state.tags_path, &moved_pairs);
                    ok_resp(id, serde_json::to_value(r).unwrap_or(Value::Null))
                }
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "plan_transfer" => {
            let sources: Vec<PathBuf> = parse_paths(&req.args["sources"]);
            let dest = PathBuf::from(req.args["destDir"].as_str().unwrap_or(""));
            ok_resp(
                id,
                json!({ "conflicts": plan_transfer(&sources, &dest), "destDir": dest }),
            )
        }
        "rename_item" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            let new_name = req.args["newName"].as_str().unwrap_or("");
            let result = {
                let mut undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                rename_item(&path, new_name, Some(&mut undo))
            };
            match result {
                Ok(new_path) => {
                    {
                        let mut tags = state.tags.lock().unwrap_or_else(|e| e.into_inner());
                        tags.move_path(&path.to_string_lossy(), &new_path.to_string_lossy());
                    }
                    save_tags(state);
                    ok_resp(id, json!({ "newPath": new_path }))
                }
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "batch_rename" => {
            let items: Vec<(PathBuf, String)> = req.args["items"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| {
                            Some((
                                PathBuf::from(v["path"].as_str()?),
                                v["newName"].as_str()?.to_string(),
                            ))
                        })
                        .collect()
                })
                .unwrap_or_default();
            // Scratch stack: the shared undo lock is not held across the
            // batch; exact renamed pairs come from the recorded action.
            let mut local_undo = UndoStack::default();
            let result = batch_rename(&items, Some(&mut local_undo));
            let actions = local_undo.take_undo_actions();
            let mut renamed_pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
            for action in &actions {
                if let UndoAction::BatchRename { pairs } = action {
                    renamed_pairs.extend(pairs.iter().cloned());
                }
            }
            if !actions.is_empty() {
                let mut real = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                for action in actions {
                    real.push(action);
                }
            }
            match result {
                Ok(r) => {
                    migrate_tags_for_pairs(&state.tags, &state.tags_path, &renamed_pairs);
                    ok_resp(id, serde_json::to_value(r).unwrap_or(Value::Null))
                }
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "create_dir" => {
            let parent = PathBuf::from(req.args["parent"].as_str().unwrap_or(""));
            let name = req.args["name"].as_str().unwrap_or("New Folder");
            let result = {
                let mut undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                create_dir(&parent, name, Some(&mut undo))
            };
            match result {
                Ok(new_path) => ok_resp(id, json!({ "newPath": new_path })),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "create_file" => {
            let parent = PathBuf::from(req.args["parent"].as_str().unwrap_or(""));
            let name = req.args["name"].as_str().unwrap_or("New File.txt");
            let result = {
                let mut undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                create_file(&parent, name, Some(&mut undo))
            };
            match result {
                Ok(new_path) => ok_resp(id, json!({ "newPath": new_path })),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "delete_to_trash" => {
            let paths = parse_paths(&req.args["paths"]);
            match delete_to_trash(&paths) {
                Ok(r) => ok_resp(id, serde_json::to_value(r).unwrap_or(Value::Null)),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "delete_permanent" => {
            let paths = parse_paths(&req.args["paths"]);
            match delete_permanent(&paths) {
                Ok(r) => ok_resp(id, serde_json::to_value(r).unwrap_or(Value::Null)),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "set_undo_options" => {
            set_undo_enabled(req.args["enabled"].as_bool().unwrap_or(true));
            if let Some(limit) = req.args["limit"].as_u64() {
                set_undo_limit(limit as usize);
            }
            if let Some(remember) = req.args["remember"].as_bool() {
                set_undo_remember(remember);
                if !remember {
                    let _ = std::fs::remove_file(undo_file_path());
                }
            }
            if let Some(even) = req.args["evenWithoutSaving"].as_bool() {
                set_undo_even_without_saving(even);
            }
            ok_resp(id, json!({}))
        }
        "undo_persist_now" => {
            save_persisted_undo(state);
            ok_resp(id, json!({}))
        }
        "undo_specific" => {
            let index = req.args["index"].as_u64().unwrap_or(0) as usize;
            let result = {
                let mut undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                undo.undo_at(index)
            };
            if result.is_ok() && undo_remember() && undo_even_without_saving() {
                save_persisted_undo(state);
            }
            match result {
                Ok(message) => ok_resp(id, json!({ "message": message })),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "set_copy_options" => {
            if let Some(preserve) = req.args["preservePerms"].as_bool() {
                set_preserve_perms(preserve);
            }
            if let Some(value) = req.args.get("backupReplaceDir") {
                match value.as_str() {
                    Some(dir) if !dir.trim().is_empty() => {
                        set_backup_replace_dir(Some(PathBuf::from(dir)));
                    }
                    _ => set_backup_replace_dir(None),
                }
            }
            ok_resp(id, json!({}))
        }
        "clipboard_set_files" => {
            let paths = parse_paths(&req.args["paths"]);
            let cut = req.args["cut"].as_bool().unwrap_or(false);
            match clipboard::set_files(&paths, cut) {
                Ok(()) => ok_resp(id, json!({})),
                Err(e) => err_resp(id, e),
            }
        }
        "clipboard_get_files" => match clipboard::get_files() {
            Ok((paths, cut)) => ok_resp(id, json!({ "paths": paths, "cut": cut })),
            Err(e) => err_resp(id, e),
        },
        "clipboard_set_text" => {
            let text = req.args["text"].as_str().unwrap_or("");
            match clipboard::set_text(text) {
                Ok(()) => ok_resp(id, json!({})),
                Err(e) => err_resp(id, e),
            }
        }
        "clipboard_clear" => match clipboard::clear() {
            Ok(()) => ok_resp(id, json!({})),
            Err(e) => err_resp(id, e),
        },
        "undo_history" => {
            let (undo_list, redo_list, next_undo, next_redo, ages_undo, ages_redo) = {
                let undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                let (undo_list, redo_list) = undo.history();
                let (ages_undo, ages_redo) = undo.history_ages();
                (
                    undo_list,
                    redo_list,
                    undo.next_undo_label(),
                    undo.next_redo_label(),
                    ages_undo,
                    ages_redo,
                )
            };
            ok_resp(
                id,
                json!({
                    "undo": undo_list,
                    "redo": redo_list,
                    "nextUndo": next_undo,
                    "nextRedo": next_redo,
                    "agesUndo": ages_undo,
                    "agesRedo": ages_redo,
                }),
            )
        }
        "undo" => {
            let result = {
                let mut undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                undo.undo()
            };
            if result.is_ok() && undo_remember() && undo_even_without_saving() {
                save_persisted_undo(state);
            }
            match result {
                Ok(msg) => ok_resp(id, json!({ "message": msg })),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "redo" => {
            let result = {
                let mut undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                undo.redo()
            };
            if result.is_ok() && undo_remember() && undo_even_without_saving() {
                save_persisted_undo(state);
            }
            match result {
                Ok(msg) => ok_resp(id, json!({ "message": msg })),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "cancel_thumbs" => {
            let epoch = state.thumbs.cancel();
            ok_resp(id, json!({ "epoch": epoch }))
        }
        "thumbs_cache_info" => {
            let (bytes, count) = state.thumbs.cache_stats();
            ok_resp(
                id,
                json!({ "bytes": bytes, "count": count, "limitBytes": state.thumbs.cache_limit() }),
            )
        }
        "thumbs_cache_set_limit" => {
            let limit = req.args["limitBytes"]
                .as_u64()
                .unwrap_or(512 * 1024 * 1024)
                .clamp(16 * 1024 * 1024, 20 * 1024 * 1024 * 1024);
            state.thumbs.set_cache_limit(limit);
            let (bytes, count) = state.thumbs.cache_stats();
            ok_resp(
                id,
                json!({ "bytes": bytes, "count": count, "limitBytes": state.thumbs.cache_limit() }),
            )
        }
        "thumbs_cache_clear" => {
            state.thumbs.clear_cache();
            let (bytes, count) = state.thumbs.cache_stats();
            ok_resp(
                id,
                json!({ "bytes": bytes, "count": count, "limitBytes": state.thumbs.cache_limit() }),
            )
        }
        "system_details" => ok_resp(
            id,
            json!({
                "everythingRunning": everything::is_available(),
                "agentPort": state.agent_port,
            }),
        ),
        "watch_dirs" => {
            let paths = parse_paths(&req.args["paths"]);
            if paths.is_empty() {
                let mut guard = state.watcher.lock().unwrap_or_else(|e| e.into_inner());
                *guard = None;
                return ok_resp(id, json!({ "watching": 0 }));
            }
            let proxy = proxy.clone();
            // Build the new watcher first and swap it in only on success:
            // a failed re-watch must not destroy the working one. (The
            // watcher lock is not held during construction either.)
            match DirectoryWatcher::watch(&paths, move |changed| {
                let payload = serde_json::to_string(&changed).unwrap_or_else(|_| "[]".into());
                let js = format!("window.__rxEvent('dir-changed', {{ paths: {payload} }});");
                let _ = proxy.send_event(UserEvent::EvalScript(js));
            }) {
                Ok(w) => {
                    let count = w.watched_count();
                    let mut guard = state.watcher.lock().unwrap_or_else(|e| e.into_inner());
                    *guard = Some(w);
                    ok_resp(id, json!({ "watching": count }))
                }
                Err(e) => {
                    eprintln!("[rx] watch_dirs failed: {e}");
                    let count = {
                        let guard = state.watcher.lock().unwrap_or_else(|e| e.into_inner());
                        guard.as_ref().map(|w| w.watched_count()).unwrap_or(0)
                    };
                    ok_resp(id, json!({ "watching": count }))
                }
            }
        }
        "window_state" => {
            let mode = req
                .args["mode"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let _ = proxy.send_event(UserEvent::WindowState(mode));
            ok_resp(id, json!({}))
        }
        "set_tray_on_close" => {
            TRAY_ON_CLOSE.store(
                req.args["on"].as_bool().unwrap_or(true),
                AtomicOrdering::SeqCst,
            );
            ok_resp(id, json!({}))
        }
        "ui_error_log" => {
            let msg = req.args["message"].as_str().unwrap_or("");
            if !msg.is_empty() {
                use std::io::Write;
                let p = app_data_dir().join("ui-errors.log");
                if std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0) > 1_000_000 {
                    let _ = std::fs::remove_file(&p);
                }
                let secs = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&p)
                {
                    let _ = writeln!(f, "[{secs}] {msg}");
                }
            }
            ok_resp(id, json!({}))
        }
        "exit_app" => {
            if undo_remember() && undo_even_without_saving() {
                save_persisted_undo(state);
            }
            let _ = proxy.send_event(UserEvent::Exit);
            ok_resp(id, json!({}))
        }
        "preview_overlay" => {
            let on = req.args["on"].as_bool().unwrap_or(false);
            let payload = if on {
                let media = &req.args["media"];
                let valid = media.is_object()
                    && media["url"]
                        .as_str()
                        .is_some_and(|u| !u.is_empty());
                if !valid {
                    return err_resp(id, "Некорректные данные предпросмотра");
                }
                Some(media.clone())
            } else {
                None
            };
            let _ = proxy.send_event(UserEvent::Overlay(payload));
            ok_resp(id, json!({}))
        }
        "shell_context_menu" => {
            let paths = parse_paths(&req.args["paths"]);
            let clamp_coord = |v: &Value| -> f64 {
                let v = v.as_f64().unwrap_or(0.0);
                if v.is_finite() {
                    v.clamp(-100_000.0, 100_000.0)
                } else {
                    0.0
                }
            };
            let x = clamp_coord(&req.args["x"]);
            let y = clamp_coord(&req.args["y"]);
            let background = req.args["background"].as_bool().unwrap_or(false);
            let _ = proxy.send_event(UserEvent::ShellMenu {
                paths,
                x,
                y,
                background,
            });
            ok_resp(id, json!({}))
        }
        "drag_out" => {
            let paths = parse_paths(&req.args["paths"]);
            let _ = proxy.send_event(UserEvent::DragOut { paths });
            ok_resp(id, json!({}))
        }
        "overlay_scroll" => {
            let dy = req.args["deltaY"].as_f64().unwrap_or(0.0);
            let _ = proxy.send_event(UserEvent::OverlayScroll(dy));
            ok_resp(id, json!({}))
        }
        "enqueue_transfer" => {
            let mode = req.args["mode"].as_str().unwrap_or("copy");
            if !matches!(mode, "copy" | "move") {
                return err_resp(id, format!("Неизвестный режим переноса: {mode}"));
            }
            let job = TransferJob {
                id: 0,
                mode: mode.to_string(),
                sources: parse_paths(&req.args["sources"]),
                dest_dir: PathBuf::from(req.args["destDir"].as_str().unwrap_or("")),
                conflict: parse_conflict(&req.args["conflict"]),
                rename_to: req.args["renameTo"].as_str().map(|s| s.to_string()),
            };
            let job_id = state.file_queue.enqueue(job);
            ok_resp(id, json!({ "jobId": job_id }))
        }
        "copy_handlers_list" => {
            let mut handlers = vec![json!({
                "id": "robocopy",
                "label": "Robocopy (встроенный в Windows)"
            })];
            if find_teracopy().is_some() {
                handlers.push(json!({ "id": "teracopy", "label": "TeraCopy" }));
            }
            ok_resp(id, json!({ "handlers": handlers }))
        }
        "external_copy" => {
            let handler = req.args["handler"].as_str().unwrap_or("").to_string();
            let mode = req.args["mode"].as_str().unwrap_or("copy").to_string();
            let sources = parse_paths(&req.args["sources"]);
            let dest = PathBuf::from(req.args["destDir"].as_str().unwrap_or(""));
            let (completed, err) = run_external_copy(&handler, &mode, &sources, &dest);
            if mode == "move" && !completed.is_empty() {
                let pairs: Vec<(PathBuf, PathBuf)> = completed
                    .iter()
                    .map(|src| {
                        let dest_path = src
                            .file_name()
                            .map(|n| dest.join(n))
                            .unwrap_or_else(|| dest.clone());
                        (src.clone(), dest_path)
                    })
                    .collect();
                migrate_tags_for_pairs(&state.tags, &state.tags_path, &pairs);
                let mut undo = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                undo.push(UndoAction::Move { pairs });
            }
            match err {
                None => ok_resp(
                    id,
                    json!({ "ok": true, "completed": completed.len() }),
                ),
                Some(e) => err_resp(id, e),
            }
        }
        "cancel_transfer" => {
            state.file_queue.cancel_current();
            ok_resp(id, json!({}))
        }
        "transfer_status" => ok_resp(id, state.file_queue.status()),
        "cancel_queued_job" => {
            let job_id = req.args["id"].as_u64().unwrap_or(0);
            let removed = state.file_queue.cancel_job(job_id);
            ok_resp(id, json!({ "removed": removed }))
        }
        "resolve_conflict" => {
            let request_id = req.args["requestId"].as_u64().unwrap_or(0);
            let action = parse_conflict(&req.args["conflict"]);
            let rename_to = req.args["renameTo"]
                .as_str()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            state.file_queue.resolve_conflict(request_id, action, rename_to);
            ok_resp(id, json!({}))
        }
        "set_queue_paused" => {
            let paused = req.args["paused"].as_bool().unwrap_or(false);
            state.file_queue.set_paused(paused);
            ok_resp(id, state.file_queue.status())
        }
        "zip_list" => {
            let path = req.args["path"].as_str().unwrap_or("");
            match rx_preview::list_zip(std::path::Path::new(path)) {
                Ok(entries) => ok_resp(id, json!({ "entries": entries })),
                Err(e) => err_resp(id, e),
            }
        }
        "empty_recycle_bin" => {
            #[cfg(windows)]
            {
                use windows::Win32::UI::Shell::{
                    SHEmptyRecycleBinW, SHERB_NOCONFIRMATION, SHERB_NOSOUND,
                };
                match unsafe {
                    SHEmptyRecycleBinW(None, None, SHERB_NOCONFIRMATION | SHERB_NOSOUND)
                } {
                    Ok(()) => ok_resp(id, json!({ "ok": true })),
                    Err(e) => err_resp(id, e.to_string()),
                }
            }
            #[cfg(not(windows))]
            err_resp(id, "not supported")
        }
        "recycle_list" => ok_resp(id, json!({ "items": recycle::list_items() })),
        "recycle_restore" => {
            let ids: Vec<String> =
                serde_json::from_value(req.args["ids"].clone()).unwrap_or_default();
            let results: Vec<Value> = ids
                .iter()
                .map(|id| match recycle::restore_item(id) {
                    Ok(path) => json!({ "id": id, "restoredTo": path }),
                    Err(e) => json!({ "id": id, "error": e }),
                })
                .collect();
            ok_resp(id, json!({ "results": results }))
        }
        "recycle_purge" => {
            let ids: Vec<String> =
                serde_json::from_value(req.args["ids"].clone()).unwrap_or_default();
            let results: Vec<Value> = ids
                .iter()
                .map(|id| match recycle::purge_item(id) {
                    Ok(()) => json!({ "id": id }),
                    Err(e) => json!({ "id": id, "error": e }),
                })
                .collect();
            ok_resp(id, json!({ "results": results }))
        }
        "integration_status" => ok_resp(
            id,
            json!({
                "contextMenu": integration::folder_context_menu_enabled(),
                "defaultManager": integration::default_file_manager_enabled(),
                "defaultManagerMachine": integration::default_file_manager_enabled_machine(),
                "machineRegisterResult": std::fs::read_to_string(
                    app_data_dir().join("register-machine-result.txt"),
                )
                .unwrap_or_default(),
                "wineHotkey": wine_hook::is_installed(),
            }),
        ),
        "set_context_menu" => {
            let enabled = req.args["enabled"].as_bool().unwrap_or(false);
            match integration::set_folder_context_menu(enabled) {
                Ok(()) => ok_resp(id, json!({ "enabled": enabled })),
                Err(e) => err_resp(id, e),
            }
        }
        "set_default_file_manager" => {
            let enabled = req.args["enabled"].as_bool().unwrap_or(false);
            let machine = req.args["scope"].as_str() == Some("machine");
            let result = if machine {
                integration::spawn_elevated_register(enabled)
            } else {
                integration::set_default_file_manager(enabled)
            };
            match result {
                Ok(()) => ok_resp(id, json!({ "enabled": enabled })),
                Err(e) => err_resp(id, e),
            }
        }
        "set_wine_hotkey" => {
            let enabled = req.args["enabled"].as_bool().unwrap_or(false);
            let _ = proxy.send_event(UserEvent::SetWineHook(enabled));
            ok_resp(id, json!({ "enabled": enabled }))
        }
        "smart_sort_plan" => {
            let dir = PathBuf::from(req.args["dir"].as_str().unwrap_or(""));
            let rules: Vec<SmartRule> =
                serde_json::from_value(req.args["rules"].clone()).unwrap_or_default();
            ok_resp(id, json!({ "items": plan_smart_sort(&dir, &rules) }))
        }
        "smart_sort_execute" => {
            let dir = PathBuf::from(req.args["dir"].as_str().unwrap_or(""));
            let rules: Vec<SmartRule> =
                serde_json::from_value(req.args["rules"].clone()).unwrap_or_default();
            // Scratch stack: neither the undo lock nor the tags lock is
            // held across the whole smart-sort run.
            let mut local_undo = UndoStack::default();
            let result = execute_smart_sort(&dir, &rules, Some(&mut local_undo));
            let actions = local_undo.take_undo_actions();
            let mut moved_pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
            for action in &actions {
                if let UndoAction::Move { pairs } = action {
                    moved_pairs.extend(pairs.iter().cloned());
                }
            }
            if !actions.is_empty() {
                let mut real = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                for action in actions {
                    real.push(action);
                }
            }
            match result {
                Ok(r) => {
                    migrate_tags_for_pairs(&state.tags, &state.tags_path, &moved_pairs);
                    ok_resp(id, serde_json::to_value(r).unwrap_or(Value::Null))
                }
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "split_file" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            let part_size = req.args["partSize"].as_u64().unwrap_or(0);
            match rx_core::split_file(&path, part_size) {
                Ok(parts) => ok_resp(id, json!({ "parts": parts })),
                Err(e) => err_resp(id, e),
            }
        }
        "join_files" => {
            let paths = parse_paths(&req.args["paths"]);
            let dest = PathBuf::from(req.args["dest"].as_str().unwrap_or(""));
            match rx_core::join_files(&paths, &dest) {
                Ok(bytes) => ok_resp(id, json!({ "bytes": bytes })),
                Err(e) => err_resp(id, e),
            }
        }
        "sevenzip_available" => {
            ok_resp(id, json!({ "available": sevenzip::find_7zip().is_some() }))
        }
        "sevenzip_extract" => {
            let archive = PathBuf::from(req.args["archive"].as_str().unwrap_or(""));
            let dest = PathBuf::from(req.args["destDir"].as_str().unwrap_or(""));
            let password = req.args["password"].as_str().filter(|p| !p.is_empty());
            let names: Option<Vec<String>> = serde_json::from_value(req.args["names"].clone()).ok();
            match sevenzip::extract(&archive, &dest, password, names.as_deref()) {
                Ok(()) => ok_resp(id, json!({ "ok": true })),
                Err(e) => err_resp(id, e),
            }
        }
        "sevenzip_create" => {
            let sources = parse_paths(&req.args["sources"]);
            let archive = PathBuf::from(req.args["archive"].as_str().unwrap_or(""));
            let password = req.args["password"].as_str().filter(|p| !p.is_empty());
            let volume = req.args["volumeSize"].as_str().filter(|v| !v.is_empty());
            match sevenzip::create(&sources, &archive, password, volume) {
                Ok(()) => ok_resp(id, json!({ "ok": true })),
                Err(e) => err_resp(id, e),
            }
        }
        "sevenzip_open_gui" => {
            let archive = PathBuf::from(req.args["archive"].as_str().unwrap_or(""));
            match sevenzip::open_gui(&archive) {
                Ok(()) => ok_resp(id, json!({ "ok": true })),
                Err(e) => err_resp(id, e),
            }
        }
        "external_list" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            match sevenzip::list(&path) {
                Ok(entries) => {
                    let total = entries.len();
                    ok_resp(id, json!({ "entries": entries, "total": total }))
                }
                Err(e) => err_resp(id, e),
            }
        }
        "zip_create" => {
            let sources = parse_paths(&req.args["sources"]);
            let zip_path = PathBuf::from(req.args["zipPath"].as_str().unwrap_or(""));
            match rx_preview::create_zip(&sources, &zip_path) {
                Ok(count) => ok_resp(id, json!({ "files": count, "path": zip_path })),
                Err(e) => err_resp(id, e),
            }
        }
        "zip_extract" => {
            let zip_path = PathBuf::from(req.args["zipPath"].as_str().unwrap_or(""));
            let dest = PathBuf::from(req.args["destDir"].as_str().unwrap_or(""));
            let names: Option<Vec<String>> = serde_json::from_value(req.args["names"].clone()).ok();
            match rx_preview::extract_zip(&zip_path, &dest, names.as_deref()) {
                Ok(count) => ok_resp(id, json!({ "extracted": count })),
                Err(e) => err_resp(id, e),
            }
        }
        "file_meta" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            let dimensions = rx_thumbs::extract::image_dimensions(&path);
            let accessed_ms = std::fs::metadata(&path)
                .ok()
                .and_then(|m| m.accessed().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            ok_resp(
                id,
                json!({
                    "width": dimensions.map(|d| d.0),
                    "height": dimensions.map(|d| d.1),
                    "owner": file_owner(&path),
                    "exifDate": exif::exif_date(&path),
                    "accessedMs": accessed_ms,
                    "durationSecs": media_duration(&path),
                    "version": version_info::read(&path),
                    "linkTarget": shortcut_target(&path),
                }),
            )
        }
        "save_backup" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            if path.as_os_str().is_empty() {
                return err_resp(id, "Не указан путь для экспорта");
            }
            let Some(data) = req.args["data"].as_str() else {
                return err_resp(id, "Не переданы данные для экспорта");
            };
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match TagStore::write_atomic(&path, data.as_bytes()) {
                Ok(()) => ok_resp(id, json!({ "path": path })),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "load_backup" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            match std::fs::metadata(&path) {
                Ok(meta) if meta.len() > 8 * 1024 * 1024 => {
                    err_resp(id, "Файл настроек слишком большой")
                }
                Ok(_) => match std::fs::read_to_string(&path) {
                    Ok(text) => ok_resp(id, json!({ "text": text })),
                    Err(e) => err_resp(id, e.to_string()),
                },
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "load_session" => {
            let p = session_file_path();
            let too_large = std::fs::metadata(&p)
                .map(|m| m.len() > 8 * 1024 * 1024)
                .unwrap_or(false);
            if !too_large {
                if let Ok(text) = std::fs::read_to_string(p) {
                    if let Ok(val) = serde_json::from_str::<Value>(&text) {
                        return ok_resp(id, val);
                    }
                }
            }
            ok_resp(id, Value::Null)
        }
        "save_session" => {
            let p = session_file_path();
            // Atomic temp+rename (same helper as the tags store) and the
            // same 8 MiB cap the loader accepts: a crash or a second
            // instance saving concurrently must never tear the session.
            let _write_guard = SESSION_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            match serde_json::to_string_pretty(&req.args) {
                Ok(s) if s.len() <= 8 * 1024 * 1024 => {
                    if req.args["backupSessionOnSave"].as_bool().unwrap_or(false)
                        && p.exists()
                    {
                        let _ = std::fs::copy(&p, p.with_extension("json.bak"));
                    }
                    match TagStore::write_atomic(&p, s.as_bytes()) {
                        Ok(()) => {
                            drop(_write_guard);
                            if undo_remember() && undo_even_without_saving() {
                                save_persisted_undo(state);
                            }
                            ok_resp(id, json!({ "ok": true }))
                        }
                        Err(e) => err_resp(id, e.to_string()),
                    }
                }
                Ok(_) => err_resp(id, "Сессия слишком большая для сохранения"),
                Err(e) => err_resp(id, e.to_string()),
            }
        }
        "sync_ui_state" => {
            if let Ok(snap) = serde_json::from_value::<UiSnapshot>(req.args.clone()) {
                *state.snapshot.lock().unwrap_or_else(|e| e.into_inner()) = snap;
            }
            ok_resp(id, json!({}))
        }
        "reveal_in_explorer" => {
            let path_str = req.args["path"].as_str().unwrap_or("");
            match reveal_in_explorer(path_str) {
                Ok(()) => ok_resp(id, json!({})),
                Err(e) => err_resp(id, e),
            }
        }
        "show_properties" => {
            let path_str = req.args["path"].as_str().unwrap_or("");
            match show_file_properties(path_str) {
                Ok(()) => ok_resp(id, json!({})),
                Err(e) => err_resp(id, e),
            }
        }
        "open_external" => {
            let path_str = req.args["path"].as_str().unwrap_or("");
            let res = open_with_default_app(path_str);
            match res {
                Ok(()) => ok_resp(id, json!({})),
                Err(e) => err_resp(id, e),
            }
        }
        "open_with" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            let _ = proxy.send_event(UserEvent::OpenWith { path });
            ok_resp(id, json!({}))
        }
        "open_terminal" => {
            let path = PathBuf::from(req.args["path"].as_str().unwrap_or(""));
            let _ = proxy.send_event(UserEvent::OpenTerminal { path });
            ok_resp(id, json!({}))
        }
        "create_shortcut" => {
            let paths = parse_paths(&req.args["paths"]);
            let mut local_undo = UndoStack::default();
            let mut created = Vec::new();
            let mut errors = Vec::new();
            for path in &paths {
                match create_shortcut(path, &mut local_undo) {
                    Ok(dest) => created.push(dest),
                    Err(e) => errors.push(format!("{}: {e}", path.display())),
                }
            }
            let actions = local_undo.take_undo_actions();
            if !actions.is_empty() {
                let mut real = state.undo.lock().unwrap_or_else(|e| e.into_inner());
                for action in actions {
                    real.push(action);
                }
            }
            ok_resp(id, json!({ "created": created, "errors": errors }))
        }
        "ai_chat" => {
            let provider = req.args["provider"].as_str().unwrap_or("ollama");
            let model = req.args["model"].as_str().unwrap_or("qwen2.5:7b");
            let messages = req.args["messages"].clone();
            let endpoint = req.args["endpoint"].as_str().unwrap_or("").trim();
            let api_key = req.args["apiKey"].as_str().unwrap_or("").trim();

            // OpenAI-compatible for anything except Ollama's native API.
            let openai_style = provider != "ollama";
            let default_addr = if openai_style {
                "127.0.0.1:1234"
            } else {
                "127.0.0.1:11434"
            };
            let (addr, base_path) = if endpoint.is_empty() {
                (default_addr.to_string(), String::new())
            } else {
                match http_client::parse_http_endpoint(endpoint) {
                    Some(parsed) => parsed,
                    None => return err_resp(
                        id,
                        "Endpoint должен быть вида http://host:port[/path] (TLS не поддерживается)",
                    ),
                }
            };
            let path = if openai_style {
                format!("{base_path}/v1/chat/completions")
            } else {
                format!("{base_path}/api/chat")
            };
            let body = if openai_style {
                json!({ "model": model, "messages": messages, "temperature": 0.2 })
            } else {
                json!({ "model": model, "stream": false, "format": "json", "messages": messages })
            };
            let auth = (!api_key.is_empty()).then(|| format!("Bearer {api_key}"));
            let mut headers: Vec<(&str, &str)> = Vec::new();
            if let Some(auth) = &auth {
                headers.push(("Authorization", auth.as_str()));
            }
            match http_client::post_json_with_headers(&addr, &path, &body, &headers) {
                Ok(value) => {
                    let text = value["choices"][0]["message"]["content"]
                        .as_str()
                        .or_else(|| value["message"]["content"].as_str())
                        .unwrap_or("")
                        .to_string();
                    ok_resp(id, json!({ "text": text }))
                }
                Err(e) => err_resp(id, e),
            }
        }
        _ => err_resp(id, format!("Unknown command: {}", req.cmd)),
    }
}

fn parse_paths(val: &Value) -> Vec<PathBuf> {
    val.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(PathBuf::from))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_conflict(val: &Value) -> ConflictAction {
    match val.as_str() {
        Some("replace") => ConflictAction::Replace,
        Some("skip") => ConflictAction::Skip,
        Some("ask") => ConflictAction::Ask,
        Some("keepNewer") => ConflictAction::KeepNewer,
        _ => ConflictAction::KeepBoth,
    }
}

#[cfg(windows)]
fn reveal_in_explorer(path: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{path}\""))
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn reveal_in_explorer(_path: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn show_file_properties(path: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_INVOKEIDLIST, SHELLEXECUTEINFOW};
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOW;

    let mut verb: Vec<u16> = "properties".encode_utf16().collect();
    verb.push(0);
    let mut file: Vec<u16> = std::ffi::OsStr::new(path).encode_wide().collect();
    file.push(0);

    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_INVOKEIDLIST,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(file.as_ptr()),
        nShow: SW_SHOW.0,
        ..Default::default()
    };
    unsafe {
        ShellExecuteExW(&mut info).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn show_file_properties(_path: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn open_with_default_app(path: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let verb: Vec<u16> = "open\0".encode_utf16().collect();
    let file: Vec<u16> = std::ffi::OsStr::new(path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let result = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    // ShellExecuteW returns a value <= 32 on failure.
    if result.0 as isize <= 32 {
        Err(format!(
            "ShellExecuteW failed with code {} for {path}",
            result.0 as isize
        ))
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn open_with_default_app(_path: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn file_owner(path: &Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows::Win32::Security::{
        LookupAccountSidW, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SID_NAME_USE,
    };

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let mut owner = PSID::default();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        let status = GetNamedSecurityInfoW(
            PCWSTR(wide.as_ptr()),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            Some(&mut owner),
            None,
            None,
            None,
            &mut descriptor,
        );
        if status.0 != 0 {
            return None;
        }
        let mut name = [0u16; 256];
        let mut domain = [0u16; 256];
        let mut name_len = name.len() as u32;
        let mut domain_len = domain.len() as u32;
        let mut sid_type = SID_NAME_USE::default();
        let result = LookupAccountSidW(
            None,
            owner,
            PWSTR(name.as_mut_ptr()),
            &mut name_len,
            PWSTR(domain.as_mut_ptr()),
            &mut domain_len,
            &mut sid_type,
        );
        let _ = LocalFree(HLOCAL(descriptor.0));
        result
            .ok()
            .map(|_| String::from_utf16_lossy(&name[..name_len as usize]))
    }
}

#[cfg(not(windows))]
fn file_owner(_path: &Path) -> Option<String> {
    None
}

/// Resolves the target of a Windows shortcut (.lnk).
#[cfg(windows)]
fn shortcut_target(path: &Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, IPersistFile, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    if !path.extension()?.to_str()?.eq_ignore_ascii_case("lnk") {
        return None;
    }
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _guard = hr.is_ok().then_some(ShortcutComGuard);
    let shell_link: IShellLinkW =
        unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }.ok()?;
    let persist: IPersistFile = shell_link.cast().ok()?;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe { persist.Load(PCWSTR(wide.as_ptr()), STGM_READ) }.ok()?;
    let mut buffer = [0u16; 1024];
    unsafe { shell_link.GetPath(&mut buffer, std::ptr::null_mut(), 0) }.ok()?;
    let len = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
    (len > 0).then(|| String::from_utf16_lossy(&buffer[..len]))
}

#[cfg(not(windows))]
fn shortcut_target(_path: &Path) -> Option<String> {
    None
}

/// Reads System.Media.Duration (100ns units) through the shell property store.
#[cfg(windows)]
fn media_duration(path: &Path) -> Option<f64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{GUID, PCWSTR};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;
    use windows::Win32::UI::Shell::{IShellItem2, SHCreateItemFromParsingName};

    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(
        extension.as_str(),
        "mp4"
            | "mkv"
            | "avi"
            | "mov"
            | "webm"
            | "wmv"
            | "ts"
            | "mts"
            | "m2ts"
            | "m4v"
            | "mp3"
            | "wav"
            | "ogg"
            | "flac"
            | "m4a"
            | "wma"
            | "aac"
    ) {
        return None;
    }

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _guard = hr.is_ok().then_some(ComGuard);

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // PKEY_Media_Duration: {64440490-4C8B-11D1-8B70-080036B11A03}, PID 3.
    let key = PROPERTYKEY {
        fmtid: GUID::from_u128(0x64440490_4c8b_11d1_8b70_080036b11a03),
        pid: 3,
    };
    unsafe {
        let item: IShellItem2 = SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None).ok()?;
        let duration = item.GetUInt64(&key).ok()?;
        Some(duration as f64 / 10_000_000.0)
    }
}

#[cfg(not(windows))]
fn media_duration(_path: &Path) -> Option<f64> {
    None
}

#[cfg(windows)]
struct ShortcutComGuard;
#[cfg(windows)]
impl Drop for ShortcutComGuard {
    fn drop(&mut self) {
        unsafe { windows::Win32::System::Com::CoUninitialize() };
    }
}

#[cfg(windows)]
fn create_shortcut(target: &Path, undo: &mut UndoStack) -> Result<PathBuf, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, IPersistFile, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _guard = if hr.is_ok() {
        Some(ShortcutComGuard)
    } else {
        None
    };

    let parent = target
        .parent()
        .ok_or_else(|| "Нет родительской папки".to_string())?;
    let stem = target
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Ярлык".to_string());
    let dest = unique_dest_path(parent, std::ffi::OsStr::new(&format!("{stem} - Ярлык.lnk")));
    let wide_target: Vec<u16> = target
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let wide_parent: Vec<u16> = parent
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let wide_dest: Vec<u16> = dest
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let link: IShellLinkW =
            CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
        link.SetPath(PCWSTR(wide_target.as_ptr()))
            .map_err(|e| e.to_string())?;
        link.SetWorkingDirectory(PCWSTR(wide_parent.as_ptr()))
            .map_err(|e| e.to_string())?;
        let persist: IPersistFile = link.cast().map_err(|e| e.to_string())?;
        persist
            .Save(PCWSTR(wide_dest.as_ptr()), true)
            .map_err(|e| e.to_string())?;
    }
    let (c_size, c_modified_ms) = std::fs::metadata(&dest)
        .map(|m| {
            (
                m.len(),
                m.modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            )
        })
        .unwrap_or((0, 0));
    undo.push(UndoAction::CreateFile {
        path: dest.clone(),
        size: c_size,
        modified_ms: c_modified_ms,
    });
    Ok(dest)
}

#[cfg(not(windows))]
fn create_shortcut(_target: &Path, _undo: &mut UndoStack) -> Result<PathBuf, String> {
    Err("Только для Windows".to_string())
}

#[cfg(windows)]
fn open_terminal(path: &Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    let dir = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| path.to_path_buf())
    };
    let mut wt = std::process::Command::new("wt.exe");
    wt.arg("-d").arg(&dir);
    match wt.spawn() {
        Ok(_) => return,
        Err(err) => eprintln!("[rx] wt.exe failed: {err}"),
    }
    match std::process::Command::new("powershell.exe")
        .env("RX_TERM_DIR", &dir)
        .args([
            "-NoExit",
            "-Command",
            "Set-Location -LiteralPath $env:RX_TERM_DIR",
        ])
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
    {
        Ok(_) => {}
        Err(err) => eprintln!("[rx] terminal spawn failed: {err}"),
    }
}

#[cfg(not(windows))]
fn open_terminal(_path: &Path) {}

#[cfg(test)]
mod tests {
    #[test]
    fn window_icon_rgba_is_valid() {
        let rgba = include_bytes!("../assets/rx-64.rgba").to_vec();
        assert_eq!(rgba.len(), 64 * 64 * 4);
        assert!(tao::window::Icon::from_rgba(rgba, 64, 64).is_ok());
    }
}
