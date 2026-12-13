//! Background file-operation queue with progress reporting and cancellation.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use rx_core::{
    copy_items_controlled, move_items_controlled, plan_transfer, ConflictAction, FileOpResult,
    TagStore, TransferProgress, UndoAction, UndoStack,
};
use serde_json::{json, Value};
use tao::event_loop::EventLoopProxy;

use crate::UserEvent;

#[derive(Clone, Debug)]
pub struct TransferJob {
    pub id: u64,
    pub mode: String, // "copy" | "move"
    pub sources: Vec<PathBuf>,
    pub dest_dir: PathBuf,
    pub conflict: ConflictAction,
    pub rename_to: Option<String>,
}

struct QueueInner {
    jobs: VecDeque<TransferJob>,
    current: Option<u64>,
    // Cancellation is per running job: queueing the next transfer must not
    // clear (or inherit) the flag of the previous one.
    current_cancel: Option<Arc<AtomicBool>>,
    next_id: u64,
}

type ConflictAnswer = (ConflictAction, Option<String>);

pub struct FileQueue {
    inner: Mutex<QueueInner>,
    wake: Condvar,
    pending_conflicts: Mutex<HashMap<u64, Sender<ConflictAnswer>>>,
    next_request: AtomicU64,
    paused: AtomicBool,
}

impl FileQueue {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(QueueInner {
                jobs: VecDeque::new(),
                current: None,
                current_cancel: None,
                next_id: 1,
            }),
            wake: Condvar::new(),
            pending_conflicts: Mutex::new(HashMap::new()),
            next_request: AtomicU64::new(1),
            paused: AtomicBool::new(false),
        })
    }

    pub fn set_paused(&self, paused: bool) {
        // Store under the inner lock so the worker cannot check the
        // predicate (under the same lock), miss the store, and then sleep
        // in Condvar::wait despite the new value (lost wakeup).
        {
            let _guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            self.paused.store(paused, Ordering::SeqCst);
        }
        self.wake.notify_all();
    }

    /// Registers a conflict question; the UI answers via `resolve_conflict`.
    pub fn register_conflict(&self) -> (u64, Receiver<ConflictAnswer>) {
        let request_id = self.next_request.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = std::sync::mpsc::channel();
        self.pending_conflicts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(request_id, tx);
        (request_id, rx)
    }

    pub fn resolve_conflict(
        &self,
        request_id: u64,
        action: ConflictAction,
        rename_to: Option<String>,
    ) {
        let sender = self.pending_conflicts.lock().unwrap_or_else(|e| e.into_inner()).remove(&request_id);
        if let Some(tx) = sender {
            let _ = tx.send((action, rename_to));
        }
    }

    pub fn clear_pending(&self, request_id: u64) {
        self.pending_conflicts.lock().unwrap_or_else(|e| e.into_inner()).remove(&request_id);
    }

    pub fn enqueue(&self, mut job: TransferJob) -> u64 {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        job.id = inner.next_id;
        inner.next_id += 1;
        let id = job.id;
        inner.jobs.push_back(job);
        drop(inner);
        self.wake.notify_all();
        id
    }

    pub fn cancel_current(&self) {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cancel) = &inner.current_cancel {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    /// Removes one pending job, or cancels the currently running one when
    /// the id matches. Returns true when the job was found either way.
    pub fn cancel_job(&self, id: u64) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.current == Some(id) {
            if let Some(cancel) = &inner.current_cancel {
                cancel.store(true, Ordering::SeqCst);
            }
            return true;
        }
        let before = inner.jobs.len();
        inner.jobs.retain(|job| job.id != id);
        inner.jobs.len() != before
    }

    pub fn status(&self) -> Value {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let jobs: Vec<Value> = inner
            .jobs
            .iter()
            .map(|job| {
                json!({
                    "id": job.id,
                    "mode": job.mode,
                    "items": job.sources.len(),
                    "destDir": job.dest_dir.to_string_lossy(),
                    "firstSource": job
                        .sources
                        .first()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                })
            })
            .collect();
        json!({
            "current": inner.current,
            "queued": inner.jobs.len(),
            "paused": self.paused.load(Ordering::SeqCst),
            "jobs": jobs,
        })
    }
}

pub fn start_file_queue(
    queue: Arc<FileQueue>,
    proxy: EventLoopProxy<UserEvent>,
    undo: Arc<Mutex<UndoStack>>,
    tags: Arc<Mutex<TagStore>>,
    tags_path: PathBuf,
) {
    std::thread::spawn(move || loop {
        let (job, cancel) = {
            let mut inner = queue.inner.lock().unwrap_or_else(|e| e.into_inner());
            while inner.jobs.is_empty() || queue.paused.load(Ordering::SeqCst) {
                inner = queue.wake.wait(inner).unwrap_or_else(|e| e.into_inner());
            }
            let job = inner.jobs.pop_front().unwrap();
            let cancel = Arc::new(AtomicBool::new(false));
            inner.current = Some(job.id);
            inner.current_cancel = Some(Arc::clone(&cancel));
            (job, cancel)
        };

        let job_id = job.id;
        let mode = job.mode.clone();
        let conflict_label = match &job.conflict {
            ConflictAction::Replace => "replace",
            ConflictAction::KeepNewer => "keepNewer",
            ConflictAction::Skip => "skip",
            ConflictAction::KeepBoth => "keepBoth",
            ConflictAction::Ask => "ask",
        };
        // A panic in one job must not kill the only worker thread (which
        // would silently brick the queue with `current` never cleared).
        let payload = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_job(&queue, &proxy, &undo, &tags, &tags_path, job, Arc::clone(&cancel))
        })) {
            Ok(payload) => payload,
            Err(_) => {
                eprintln!("file queue worker: job {job_id} panicked; continuing with the next job");
                failed_event(
                    job_id,
                    &mode,
                    conflict_label,
                    "Внутренняя ошибка: операция прервана",
                )
            }
        };
        // Clear current BEFORE notifying: a status query issued from the
        // JS finished handler must not observe the just-finished job.
        {
            let mut inner = queue.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.current = None;
            inner.current_cancel = None;
        }
        let _ = proxy.send_event(UserEvent::FileQueue(payload));
    });
}

/// Executes one queued transfer and returns the terminal UI event payload.
fn run_job(
    queue: &Arc<FileQueue>,
    proxy: &EventLoopProxy<UserEvent>,
    undo: &Arc<Mutex<UndoStack>>,
    tags: &Arc<Mutex<TagStore>>,
    tags_path: &Path,
    job: TransferJob,
    cancel: Arc<AtomicBool>,
) -> Value {
    let mut effective_conflict = job.conflict;
    let mut effective_rename_to: Option<String> = None;
    if effective_conflict == ConflictAction::Ask {
        let conflicts = plan_transfer(&job.sources, &job.dest_dir);
        if conflicts.is_empty() {
            effective_conflict = ConflictAction::KeepBoth;
        } else {
            let (request_id, rx) = queue.register_conflict();
            let ui_reachable = proxy
                .send_event(UserEvent::FileQueue(json!({
                    "kind": "conflict",
                    "id": job.id,
                    "requestId": request_id,
                    "conflicts": conflicts,
                })))
                .is_ok();
            if !ui_reachable {
                // Nobody can answer: do not block the worker for 600 s.
                queue.clear_pending(request_id);
                effective_conflict = ConflictAction::Skip;
            } else {
                // Poll so Cancel works during the prompt instead of only
                // after the 600 s timeout.
                let deadline = Instant::now() + Duration::from_secs(600);
                loop {
                    if cancel.load(Ordering::SeqCst) {
                        queue.clear_pending(request_id);
                        return finished_event(
                            job.id,
                            &job.mode,
                            "ask",
                            &FileOpResult {
                                processed: 0,
                                skipped: 0,
                                replaced: 0,
                                renamed: 0,
                                cancelled: true,
                                errors: Vec::new(),
                            },
                        );
                    }
                    match rx.recv_timeout(Duration::from_millis(100)) {
                        Ok((action, rename_to)) => {
                            effective_conflict = action;
                            // The dialog's explicit rename applies to the
                            // single-source job it was offered for.
                            effective_rename_to =
                                rename_to.filter(|_| job.sources.len() == 1);
                            break;
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                            if Instant::now() >= deadline {
                                effective_conflict = ConflictAction::Skip;
                                break;
                            }
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                            effective_conflict = ConflictAction::Skip;
                            break;
                        }
                    }
                }
                queue.clear_pending(request_id);
            }
        }
    }

    let queue_for_cancel = Arc::clone(queue);
    let cancel_for_cb = Arc::clone(&cancel);
    let is_cancelled = move || {
        while queue_for_cancel.paused.load(Ordering::SeqCst) {
            // Cancel must be honored while paused, not only after resume.
            if cancel_for_cb.load(Ordering::SeqCst) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(80));
        }
        cancel_for_cb.load(Ordering::SeqCst)
    };
    let proxy_progress = proxy.clone();
    let job_id = job.id;
    let mode = job.mode.clone();
    let conflict_label = match effective_conflict {
        ConflictAction::Replace => "replace",
        ConflictAction::KeepNewer => "keepNewer",
        ConflictAction::Skip => "skip",
        ConflictAction::KeepBoth => "keepBoth",
        ConflictAction::Ask => "ask",
    };
    let conflict_for_progress = conflict_label;
    let mut last_emit = Instant::now()
        .checked_sub(Duration::from_secs(1))
        .unwrap_or_else(Instant::now);
    let mut on_progress = move |p: TransferProgress| {
        let last_item = p.done_items >= p.total_items;
        if !last_item && last_emit.elapsed() < Duration::from_millis(60) {
            return;
        }
        last_emit = Instant::now();
        let _ = proxy_progress.send_event(UserEvent::FileQueue(json!({
            "kind": "progress",
            "id": job_id,
            "mode": mode,
            "conflict": conflict_for_progress,
            "doneItems": p.done_items,
            "totalItems": p.total_items,
            "bytesDone": p.bytes_done,
            "bytesTotal": p.bytes_total,
            "current": p.current,
        })));
    };

    let rename_to = effective_rename_to.as_deref().or(job.rename_to.as_deref());
    let result = if job.mode == "move" {
        // Record undo into a scratch stack during the transfer and merge
        // under the real lock only afterwards: holding the shared undo
        // lock for the whole move (incl. pause-sleeps in the callback)
        // would freeze every other undo-dependent operation app-wide.
        let mut local_undo = UndoStack::default();
        let result = move_items_controlled(
            &job.sources,
            &job.dest_dir,
            effective_conflict,
            rename_to,
            Some(&mut local_undo),
            &mut on_progress,
            &is_cancelled,
        );
        let actions = local_undo.take_undo_actions();
        let mut moved_pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
        for action in &actions {
            if let UndoAction::Move { pairs } = action {
                moved_pairs.extend(pairs.iter().cloned());
            }
        }
        if !actions.is_empty() {
            let mut real = undo.lock().unwrap_or_else(|e| e.into_inner());
            for action in actions {
                real.push(action);
            }
        }
        // Queued moves are the UI's main transfer path: tags must follow
        // the exact items that landed (previously only direct IPC moves
        // migrated them, leaving ghost tags at the old path).
        crate::migrate_tags_for_pairs(tags, tags_path, &moved_pairs);
        result
    } else {
        copy_items_controlled(
            &job.sources,
            &job.dest_dir,
            effective_conflict,
            rename_to,
            &mut on_progress,
            &is_cancelled,
        )
    };

    match result {
        Ok(r) => finished_event(job_id, &job.mode, conflict_label, &r),
        Err(e) => failed_event(job_id, &job.mode, conflict_label, &e.to_string()),
    }
}

fn finished_event(job_id: u64, mode: &str, conflict: &str, result: &FileOpResult) -> Value {
    json!({
        "kind": "finished",
        "id": job_id,
        "mode": mode,
        "conflict": conflict,
        "processed": result.processed,
        "skipped": result.skipped,
        "replaced": result.replaced,
        "renamed": result.renamed,
        "cancelled": result.cancelled,
        "errors": result.errors,
    })
}

fn failed_event(job_id: u64, mode: &str, conflict: &str, error: &str) -> Value {
    json!({
        "kind": "failed",
        "id": job_id,
        "mode": mode,
        "conflict": conflict,
        "error": error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finished_event_reports_conflict_outcome() {
        let result = FileOpResult {
            processed: 2,
            skipped: 1,
            replaced: 3,
            renamed: 4,
            cancelled: false,
            errors: vec!["one error".into()],
        };
        let event = finished_event(7, "copy", "replace", &result);
        assert_eq!(event["kind"], "finished");
        assert_eq!(event["id"], 7);
        assert_eq!(event["conflict"], "replace");
        assert_eq!(event["processed"], 2);
        assert_eq!(event["skipped"], 1);
        assert_eq!(event["replaced"], 3);
        assert_eq!(event["renamed"], 4);
        assert_eq!(event["cancelled"], false);
        assert_eq!(event["errors"][0], "one error");

        let failed = failed_event(8, "move", "skip", "boom");
        assert_eq!(failed["kind"], "failed");
        assert_eq!(failed["conflict"], "skip");
        assert_eq!(failed["error"], "boom");
    }
}
