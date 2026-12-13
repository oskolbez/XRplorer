//! Instant folder sizes from Everything's index.
//!
//! Everything 1.4 exposes its index over a WM_COPYDATA IPC protocol. We send
//! a QUERY2 request for `folder:wfn:"<path>"` asking only for the size, and a
//! hidden message-only window in this process receives the reply. This is the
//! same mechanism the "Better file sizes in Explorer" Windhawk mod uses.
//!
//! Everything must be running and "Index folder size" must be enabled.
//! `folder_size` returns `None` when that is not the case, so callers can fall
//! back to walking the directory.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicIsize, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use windows::core::w;
use windows::Win32::Foundation::{
    CloseHandle, HANDLE, HINSTANCE, HWND, LPARAM, LRESULT, WAIT_OBJECT_0, WPARAM,
};
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{CreateEventW, ResetEvent, SetEvent, WaitForSingleObject};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, FindWindowW, GetMessageW, RegisterClassW,
    SendMessageTimeoutW, TranslateMessage, HWND_MESSAGE, MSG, SMTO_ABORTIFHUNG, SMTO_BLOCK,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_COPYDATA, WNDCLASSW,
};

// Everything IPC constants (from Everything.h / Everything 1.5 SDK).
const EVERYTHING_IPC_COPYDATA_QUERY2W: u32 = 18;
const EVERYTHING_IPC_QUERY2_REQUEST_SIZE: u32 = 0x0000_0010;
const EVERYTHING_IPC_QUERY2_REQUEST_FULL_PATH: u32 = 0x0000_0004;
const EVERYTHING_IPC_MATCHCASE: u32 = 0x0000_0001;
const EVERYTHING_IPC_MATCHDIACRITICS: u32 = 0x0000_0010;
const EVERYTHING_IPC_SORT_NAME_ASCENDING: u32 = 1;

#[repr(C)]
struct IpcQuery2 {
    reply_hwnd: u32,
    reply_copydata_message: u32,
    search_flags: u32,
    offset: u32,
    max_results: u32,
    request_flags: u32,
    sort_type: u32,
}

#[repr(C)]
struct IpcList2 {
    totitems: u32,
    numitems: u32,
    offset: u32,
    request_flags: u32,
    sort_type: u32,
}

#[repr(C)]
struct IpcItem2 {
    flags: u32,
    data_offset: u32,
}

static RECEIVER_HWND: AtomicIsize = AtomicIsize::new(0);
static REPLY_EVENT: AtomicIsize = AtomicIsize::new(0);
/// Starts at a sentinel no real query id matches (ids count up from 1),
/// so a stray WM_COPYDATA arriving before any query is ignored.
static EXPECTED_ID: AtomicU32 = AtomicU32::new(u32::MAX);
static REPLY_SIZE64: AtomicI64 = AtomicI64::new(0);
static REPLY_VALID: AtomicBool = AtomicBool::new(false);
static NEXT_ID: AtomicU32 = AtomicU32::new(0);
// 0 = folder size query, 1 = name search query.
static QUERY_KIND: AtomicU32 = AtomicU32::new(0);
static SEARCH_REPLY: Mutex<Vec<u8>> = Mutex::new(Vec::new());

fn query_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Returns the indexed size of `path`, or `None` if Everything is not
/// running / folder size indexing is disabled / the path is not indexed.
pub fn folder_size(path: &Path) -> Option<u64> {
    let _guard = query_lock().lock().unwrap_or_else(|e| e.into_inner());
    if !ensure_receiver() {
        return None;
    }
    let everything = find_everything_window()?;
    let receiver = HWND(RECEIVER_HWND.load(Ordering::SeqCst) as *mut std::ffi::c_void);
    let event = HANDLE(REPLY_EVENT.load(Ordering::SeqCst) as *mut std::ffi::c_void);

    let mut path_str = path.to_string_lossy().into_owned();
    while path_str.len() > 3 && (path_str.ends_with('\\') || path_str.ends_with('/')) {
        path_str.pop();
    }

    let search = format!("folder:wfn:\"{path_str}\"");
    let wide: Vec<u16> = search.encode_utf16().chain(std::iter::once(0)).collect();
    let header_size = std::mem::size_of::<IpcQuery2>();
    let total = header_size + wide.len() * 2;
    let mut buffer = vec![0u8; total];
    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst) + 1;

    unsafe {
        let query = buffer.as_mut_ptr() as *mut IpcQuery2;
        query.write(IpcQuery2 {
            reply_hwnd: receiver.0 as usize as u32,
            reply_copydata_message: id,
            search_flags: EVERYTHING_IPC_MATCHCASE | EVERYTHING_IPC_MATCHDIACRITICS,
            offset: 0,
            max_results: 1,
            request_flags: EVERYTHING_IPC_QUERY2_REQUEST_SIZE,
            sort_type: EVERYTHING_IPC_SORT_NAME_ASCENDING,
        });
        std::ptr::copy_nonoverlapping(
            wide.as_ptr(),
            buffer.as_mut_ptr().add(header_size) as *mut u16,
            wide.len(),
        );
    }

    EXPECTED_ID.store(id, Ordering::SeqCst);
    QUERY_KIND.store(0, Ordering::SeqCst);
    REPLY_VALID.store(false, Ordering::SeqCst);
    let _ = unsafe { ResetEvent(event) };

    let copy_data = COPYDATASTRUCT {
        dwData: EVERYTHING_IPC_COPYDATA_QUERY2W as usize,
        cbData: total as u32,
        lpData: buffer.as_mut_ptr() as *mut _,
    };
    let mut result: usize = 0;
    let sent = unsafe {
        SendMessageTimeoutW(
            everything,
            WM_COPYDATA,
            WPARAM(receiver.0 as usize),
            LPARAM(&copy_data as *const _ as isize),
            SMTO_BLOCK | SMTO_ABORTIFHUNG,
            1000,
            Some(&mut result),
        )
    };
    if sent.0 == 0 {
        return None;
    }
    if unsafe { WaitForSingleObject(event, 1000) } != WAIT_OBJECT_0 {
        return None;
    }
    if !REPLY_VALID.load(Ordering::SeqCst) {
        return None;
    }
    let size = REPLY_SIZE64.load(Ordering::SeqCst);
    if size < 0 {
        None
    } else {
        Some(size as u64)
    }
}

pub fn is_available() -> bool {
    find_everything_window().is_some()
}

/// Fast recursive name search through Everything's index.
/// Returns full paths, or `None` when Everything is unavailable.
pub fn search_names(
    root: &Path,
    pattern: &str,
    max_results: u32,
) -> Option<Vec<std::path::PathBuf>> {
    let _guard = query_lock().lock().unwrap_or_else(|e| e.into_inner());
    if !ensure_receiver() {
        return None;
    }
    let everything = find_everything_window()?;
    let receiver = HWND(RECEIVER_HWND.load(Ordering::SeqCst) as *mut std::ffi::c_void);
    let event = HANDLE(REPLY_EVENT.load(Ordering::SeqCst) as *mut std::ffi::c_void);

    let root_str = root.to_string_lossy();
    let search = if pattern.trim().is_empty() {
        format!("path:\"{root_str}\"")
    } else {
        format!("path:\"{root_str}\" {}", pattern)
    };
    let wide: Vec<u16> = search.encode_utf16().chain(std::iter::once(0)).collect();
    let header_size = std::mem::size_of::<IpcQuery2>();
    let total = header_size + wide.len() * 2;
    let mut buffer = vec![0u8; total];
    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst) + 1;

    unsafe {
        let query = buffer.as_mut_ptr() as *mut IpcQuery2;
        query.write(IpcQuery2 {
            reply_hwnd: receiver.0 as usize as u32,
            reply_copydata_message: id,
            search_flags: EVERYTHING_IPC_MATCHCASE | EVERYTHING_IPC_MATCHDIACRITICS,
            offset: 0,
            max_results,
            request_flags: EVERYTHING_IPC_QUERY2_REQUEST_FULL_PATH,
            sort_type: EVERYTHING_IPC_SORT_NAME_ASCENDING,
        });
        std::ptr::copy_nonoverlapping(
            wide.as_ptr(),
            buffer.as_mut_ptr().add(header_size) as *mut u16,
            wide.len(),
        );
    }

    EXPECTED_ID.store(id, Ordering::SeqCst);
    REPLY_VALID.store(false, Ordering::SeqCst);
    QUERY_KIND.store(1, Ordering::SeqCst);
    if let Ok(mut reply) = SEARCH_REPLY.lock() {
        reply.clear();
    }
    let _ = unsafe { ResetEvent(event) };

    let copy_data = COPYDATASTRUCT {
        dwData: EVERYTHING_IPC_COPYDATA_QUERY2W as usize,
        cbData: total as u32,
        lpData: buffer.as_mut_ptr() as *mut _,
    };
    let mut result: usize = 0;
    let sent = unsafe {
        SendMessageTimeoutW(
            everything,
            WM_COPYDATA,
            WPARAM(receiver.0 as usize),
            LPARAM(&copy_data as *const _ as isize),
            SMTO_BLOCK | SMTO_ABORTIFHUNG,
            2000,
            Some(&mut result),
        )
    };
    if sent.0 == 0 {
        QUERY_KIND.store(0, Ordering::SeqCst);
        eprintln!("[rx] everything search: SendMessageTimeout failed");
        return None;
    }
    if unsafe { WaitForSingleObject(event, 2000) } != WAIT_OBJECT_0 {
        QUERY_KIND.store(0, Ordering::SeqCst);
        eprintln!("[rx] everything search: reply timeout");
        return None;
    }
    let valid = REPLY_VALID.load(Ordering::SeqCst);
    QUERY_KIND.store(0, Ordering::SeqCst);
    if !valid {
        eprintln!("[rx] everything search: invalid reply");
        return None;
    }

    let reply = SEARCH_REPLY.lock().unwrap_or_else(|e| e.into_inner());
    parse_search_reply(&reply, max_results as usize)
}

/// Parses a QUERY2 reply from raw bytes (no raw-pointer reads): the
/// `IpcList2` header is followed by `numitems` `IpcItem2` entries, then
/// the item data area. Each item's `data_offset` is the absolute offset
/// of its data block from the start of the reply (verified against a
/// live Everything reply: item 0's length prefix sits exactly at its
/// `data_offset`); item data begins with a u32 length in WCHARs followed
/// by UTF-16 text. All offsets are bounds-checked.
fn parse_search_reply(reply: &[u8], max_results: usize) -> Option<Vec<std::path::PathBuf>> {
    fn read_u32(bytes: &[u8], offset: usize) -> Option<u32> {
        bytes
            .get(offset..offset + 4)
            .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    let list_size = std::mem::size_of::<IpcList2>();
    let item_size = std::mem::size_of::<IpcItem2>();
    if reply.len() < list_size {
        return None;
    }
    let numitems = read_u32(reply, 4)? as usize;
    let data_start = list_size.checked_add(numitems.checked_mul(item_size)?)?;
    if data_start > reply.len() {
        return None;
    }
    let count = numitems.min(max_results);
    let mut out = Vec::with_capacity(count.min(4096));
    for i in 0..count {
        let item_offset = list_size + i * item_size;
        let Some(data_offset) = read_u32(reply, item_offset + 4) else {
            continue;
        };
        let pos = data_offset as usize;
        let Some(length) = read_u32(reply, pos).map(|v| v as usize) else {
            continue;
        };
        if length == 0 || length > 32768 {
            continue;
        }
        let text_start = pos + 4;
        let Some(text_bytes) = reply.get(text_start..text_start + length * 2) else {
            continue;
        };
        let units: Vec<u16> = text_bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        out.push(std::path::PathBuf::from(String::from_utf16_lossy(&units)));
    }
    Some(out)
}

/// Reads the size field of the first item in a folder-size reply, bounds
/// checked against the actual reply length.
fn parse_folder_size_reply(reply: &[u8]) -> Option<i64> {
    fn read_u32(bytes: &[u8], offset: usize) -> Option<u32> {
        bytes
            .get(offset..offset + 4)
            .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    let list_size = std::mem::size_of::<IpcList2>();
    let item_size = std::mem::size_of::<IpcItem2>();
    if reply.len() < list_size + item_size + 8 {
        return None;
    }
    let numitems = read_u32(reply, 4)? as usize;
    if numitems == 0 {
        return None;
    }
    // The item array itself must fit in the reply; the first item's data
    // block is addressed by its absolute `data_offset` (see
    // parse_search_reply).
    let data_start = list_size.checked_add(numitems.checked_mul(item_size)?)?;
    if data_start > reply.len() {
        return None;
    }
    let pos = read_u32(reply, list_size + 4)? as usize;
    reply
        .get(pos..pos + 8)
        .map(|s| i64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]))
}

fn find_everything_window() -> Option<HWND> {
    unsafe {
        if let Ok(hwnd) = FindWindowW(w!("EVERYTHING_TASKBAR_NOTIFICATION"), None) {
            if !hwnd.is_invalid() {
                return Some(hwnd);
            }
        }
        if let Ok(hwnd) = FindWindowW(w!("EVERYTHING_TASKBAR_NOTIFICATION_(1.5a)"), None) {
            if !hwnd.is_invalid() {
                return Some(hwnd);
            }
        }
    }
    None
}

fn ensure_receiver() -> bool {
    // Cache success only: a transient failure (slow first start, contended
    // class registration) must be retryable on the next query instead of
    // disabling Everything forever.
    static INIT: Mutex<Option<()>> = Mutex::new(None);
    let mut guard = INIT.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_some() {
        return true;
    }
    let ready = match unsafe { CreateEventW(None, true, false, None) } {
        Ok(event) => event,
        Err(_) => return false,
    };
    let ready_value = ready.0 as isize;
    // The receiver thread owns the ready handle: it signals and closes it
    // on every path, so a late signal can never touch a closed/reused
    // handle. (One event handle intentionally lives for the process.)
    let spawned = std::thread::Builder::new().spawn(move || receiver_thread(ready_value));
    if spawned.is_err() {
        let _ = unsafe { CloseHandle(HANDLE(ready_value as *mut _)) };
        return false;
    }
    let waited = unsafe { WaitForSingleObject(HANDLE(ready_value as *mut _), 3000) };
    let ok = waited == WAIT_OBJECT_0 && RECEIVER_HWND.load(Ordering::SeqCst) != 0;
    if ok {
        *guard = Some(());
    }
    ok
}

/// Receiver thread lifecycle: 0 = not started, 1 = starting,
/// 2 = running (window published), 3 = failed (retryable). Prevents a
/// retry from spawning a second receiver thread/window while the first
/// (timed-out but still starting) later succeeds and orphans.
static RECEIVER_STATE: AtomicU32 = AtomicU32::new(0);
const RECEIVER_NOT_STARTED: u32 = 0;
const RECEIVER_STARTING: u32 = 1;
const RECEIVER_RUNNING: u32 = 2;
const RECEIVER_FAILED: u32 = 3;

fn receiver_thread(ready_event: isize) {
    // Signal + close (we own the handle) on every failure path; on success
    // signal after publishing the globals, then close, then pump messages.
    unsafe {
        let ready = HANDLE(ready_event as *mut _);
        let finish = |ready: HANDLE| {
            let _ = SetEvent(ready);
            let _ = CloseHandle(ready);
        };
        // Claim the receiver slot; if another thread is already starting
        // or running, signal our waiter (which will see no published
        // window yet from us) and exit without creating a second window.
        let claimed = loop {
            let current = RECEIVER_STATE.load(Ordering::SeqCst);
            match current {
                RECEIVER_NOT_STARTED | RECEIVER_FAILED => {
                    if RECEIVER_STATE
                        .compare_exchange(
                            current,
                            RECEIVER_STARTING,
                            Ordering::SeqCst,
                            Ordering::SeqCst,
                        )
                        .is_ok()
                    {
                        break true;
                    }
                }
                _ => break false,
            }
        };
        if !claimed {
            finish(ready);
            return;
        }
        let hinstance = match GetModuleHandleW(None) {
            Ok(module) => module,
            Err(_) => {
                RECEIVER_STATE.store(RECEIVER_FAILED, Ordering::SeqCst);
                finish(ready);
                return;
            }
        };
        let class_name = w!("XRplorerEverythingReceiver");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(receiver_wnd_proc),
            hInstance: HINSTANCE(hinstance.0),
            lpszClassName: class_name,
            ..Default::default()
        };
        // A previous attempt may already have registered the class
        // (ERROR_CLASS_ALREADY_EXISTS): proceed to CreateWindow anyway.
        let _ = RegisterClassW(&wc);
        let hwnd = match CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class_name,
            w!(""),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            None,
            HINSTANCE(hinstance.0),
            None,
        ) {
            Ok(hwnd) => hwnd,
            Err(_) => {
                RECEIVER_STATE.store(RECEIVER_FAILED, Ordering::SeqCst);
                finish(ready);
                return;
            }
        };
        let event = match CreateEventW(None, true, false, None) {
            Ok(event) => event,
            Err(_) => {
                RECEIVER_STATE.store(RECEIVER_FAILED, Ordering::SeqCst);
                finish(ready);
                return;
            }
        };
        RECEIVER_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
        REPLY_EVENT.store(event.0 as isize, Ordering::SeqCst);
        RECEIVER_STATE.store(RECEIVER_RUNNING, Ordering::SeqCst);
        finish(ready);

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

unsafe extern "system" fn receiver_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_COPYDATA {
        if lparam.0 == 0 {
            return LRESULT(0);
        }
        let copy_data = &*(lparam.0 as *const COPYDATASTRUCT);
        let expected = EXPECTED_ID.load(Ordering::SeqCst);
        if copy_data.dwData as u32 != expected {
            return LRESULT(1);
        }
        // Validate the sender-supplied block before touching it: any
        // local process can post WM_COPYDATA to this window class.
        const MAX_REPLY_BYTES: u32 = 64 * 1024 * 1024;
        if copy_data.lpData.is_null()
            || copy_data.cbData == 0
            || copy_data.cbData > MAX_REPLY_BYTES
        {
            return LRESULT(0);
        }
        let bytes = std::slice::from_raw_parts(
            copy_data.lpData as *const u8,
            copy_data.cbData as usize,
        );
        if QUERY_KIND.load(Ordering::SeqCst) == 1 {
            let mut reply = SEARCH_REPLY.lock().unwrap_or_else(|e| e.into_inner());
            reply.clear();
            reply.extend_from_slice(bytes);
            drop(reply);
            REPLY_VALID.store(true, Ordering::SeqCst);
        } else if let Some(size) = parse_folder_size_reply(bytes) {
            REPLY_SIZE64.store(size, Ordering::SeqCst);
            REPLY_VALID.store(true, Ordering::SeqCst);
        }
        let event = HANDLE(REPLY_EVENT.load(Ordering::SeqCst) as *mut std::ffi::c_void);
        if !event.is_invalid() {
            let _ = SetEvent(event);
        }
        return LRESULT(1);
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everything_folder_size_when_available() {
        // On machines without Everything (or without folder-size indexing)
        // this must simply return None instead of panicking or hanging.
        let size = folder_size(Path::new("D:\\Файлы\\Изображения"));
        println!("Everything folder size for D:\\Файлы\\Изображения: {size:?}");
        if let Some(size) = size {
            assert!(size > 0);
        }
    }

    #[test]
    fn everything_name_search() {
        let root = std::fs::canonicalize(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("..")
                .join("target"),
        )
        .map(|path| {
            let text = path.to_string_lossy().into_owned();
            match text.strip_prefix("\\\\?\\") {
                Some(stripped) => std::path::PathBuf::from(stripped),
                None => path,
            }
        })
        .unwrap_or_else(|_| std::path::PathBuf::from("C:\\"));
        // "*.exe" under target/: a pattern Everything's index reliably
        // contains for this workspace, exercising the live reply parser.
        // (A plain-name query for one specific binary can legitimately
        // return zero hits if that file is not (yet) in the index.)
        let result = search_names(&root, "*.exe", 50);
        println!("everything search in {}: {:?}", root.display(), result);
        if let Some(paths) = result {
            assert!(!paths.is_empty(), "expected indexed matches");
            assert!(
                paths.iter().all(|p| p.is_absolute()),
                "paths must be absolute"
            );
        }
    }

    #[test]
    fn parses_reply_layout() {
        // 8-byte aligned backing storage for a synthetic LIST2 + ITEM2 + size.
        let mut words = vec![0u64; 5];
        let base = words.as_mut_ptr() as *mut u8;
        unsafe {
            let list = base as *mut IpcList2;
            (*list).totitems = 1;
            (*list).numitems = 1;
            let item = base.add(std::mem::size_of::<IpcList2>()) as *mut IpcItem2;
            (*item).data_offset = 0;
            let size_ptr = base
                .add(std::mem::size_of::<IpcList2>() + std::mem::size_of::<IpcItem2>())
                as *mut i64;
            std::ptr::write_unaligned(size_ptr, 123456);

            let list = base as *const IpcList2;
            assert_eq!((*list).numitems, 1);
            let data_start =
                base.add(std::mem::size_of::<IpcList2>() + std::mem::size_of::<IpcItem2>());
            assert_eq!(std::ptr::read_unaligned(data_start as *const i64), 123456);
        }
    }

    fn synthetic_search_reply() -> Vec<u8> {
        // LIST2(numitems=2) + 2 ITEM2 + data blocks [len][utf16] each.
        let mut reply = Vec::new();
        let push_u32 = |v: &mut Vec<u8>, x: u32| v.extend_from_slice(&x.to_le_bytes());
        push_u32(&mut reply, 2); // totitems
        push_u32(&mut reply, 2); // numitems
        push_u32(&mut reply, 0);
        push_u32(&mut reply, 0);
        push_u32(&mut reply, 0);
        let first: Vec<u16> = "C:\\one".encode_utf16().collect();
        let second: Vec<u16> = "D:\\two".encode_utf16().collect();
        // data_offset is absolute from the reply start: header+items = 36.
        push_u32(&mut reply, 0); // item0 flags
        push_u32(&mut reply, 36); // item0 data_offset
        push_u32(&mut reply, 0); // item1 flags
        push_u32(&mut reply, (36 + 4 + first.len() * 2) as u32); // item1 data_offset
        push_u32(&mut reply, first.len() as u32);
        for unit in &first {
            reply.extend_from_slice(&unit.to_le_bytes());
        }
        push_u32(&mut reply, second.len() as u32);
        for unit in &second {
            reply.extend_from_slice(&unit.to_le_bytes());
        }
        reply
    }

    #[test]
    fn parses_search_reply_items() {
        let reply = synthetic_search_reply();
        let paths = parse_search_reply(&reply, 50).unwrap();
        assert_eq!(paths.len(), 2);
        assert_eq!(paths[0].to_string_lossy(), "C:\\one");
        assert_eq!(paths[1].to_string_lossy(), "D:\\two");
        // Truncated / garbage replies must not panic.
        assert!(parse_search_reply(&reply[..10], 50).is_none());
        let mut corrupted = reply.clone();
        corrupted[4] = 0xff; // numitems becomes huge
        corrupted[5] = 0xff;
        assert!(parse_search_reply(&corrupted, 50).is_none());
    }

    #[test]
    fn parses_folder_size_reply_bounds() {
        // LIST2(numitems=1) + ITEM2(offset 0) + i64 size.
        let mut reply = Vec::new();
        // LIST2 fields, then ITEM2(flags=0, data_offset=28 absolute).
        for value in [1u32, 1, 0, 0, 0, 0, 28] {
            reply.extend_from_slice(&value.to_le_bytes());
        }
        reply.extend_from_slice(&4242i64.to_le_bytes());
        assert_eq!(parse_folder_size_reply(&reply), Some(4242));
        assert_eq!(parse_folder_size_reply(&reply[..reply.len() - 4]), None);
    }
}
