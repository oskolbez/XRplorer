use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub struct DirectoryWatcher {
    _watcher: RecommendedWatcher,
    watched: usize,
}

impl DirectoryWatcher {
    /// How many of the requested paths are actually being watched.
    pub fn watched_count(&self) -> usize {
        self.watched
    }

    pub fn watch<F>(paths: &[PathBuf], mut on_change: F) -> notify::Result<Self>
    where
        F: FnMut(Vec<PathBuf>) + Send + 'static,
    {
        let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
        let mut watcher = notify::recommended_watcher(move |res| {
            let _ = tx.send(res);
        })?;

        let mut watched = 0usize;
        let mut first_error: Option<notify::Error> = None;
        for path in paths {
            if path.is_dir() {
                match watcher.watch(path, RecursiveMode::NonRecursive) {
                    Ok(()) => watched += 1,
                    Err(e) => {
                        if first_error.is_none() {
                            first_error = Some(e);
                        }
                    }
                }
            }
        }
        // Report failure when at least one path was requested but none
        // could be watched, instead of silently never delivering events.
        if watched == 0 && !paths.is_empty() {
            if let Some(e) = first_error {
                return Err(e);
            }
            return Err(notify::Error::generic("no watchable directories"));
        }

        std::thread::spawn(move || {
            let mut pending: HashSet<PathBuf> = HashSet::new();
            let mut last_event = Instant::now();
            let mut first_pending: Option<Instant> = None;
            let mut flush_pending = |pending: &mut HashSet<PathBuf>,
                                     first_pending: &mut Option<Instant>| {
                if pending.is_empty() {
                    return;
                }
                let paths: Vec<PathBuf> = pending.drain().collect();
                *first_pending = None;
                // A panicking callback must not kill watching.
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    on_change(paths)
                }));
            };
            loop {
                match rx.recv_timeout(Duration::from_millis(120)) {
                    Ok(Ok(event)) => {
                        for p in event.paths {
                            if pending.insert(p) && first_pending.is_none() {
                                first_pending = Some(Instant::now());
                            }
                        }
                        if !pending.is_empty() {
                            last_event = Instant::now();
                        }
                        // Hard 1 s cap evaluated on every event too: under a
                        // continuous stream recv_timeout never fires, so the
                        // timeout-branch cap alone would never flush.
                        if first_pending
                            .is_some_and(|t| t.elapsed() >= Duration::from_secs(1))
                        {
                            flush_pending(&mut pending, &mut first_pending);
                        }
                    }
                    Ok(Err(_)) => {}
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        // Flush after 100 ms of quiet, but never starve
                        // under a continuous event stream: hard 1 s cap.
                        let quiet = last_event.elapsed() >= Duration::from_millis(100);
                        let capped = first_pending
                            .is_some_and(|t| t.elapsed() >= Duration::from_secs(1));
                        if quiet || capped {
                            flush_pending(&mut pending, &mut first_pending);
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });

        Ok(Self {
            _watcher: watcher,
            watched,
        })
    }
}
