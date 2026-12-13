pub mod compare;
pub mod content;
pub mod hash;
pub mod listing;
pub mod meta;
pub mod ops;
pub mod smart;
pub mod split;
pub mod tags;
pub mod watcher;
pub mod wipe;

pub use compare::{diff_files, diff_text, DiffKind, DiffLine};
pub use content::{search_file_contents, ContentMatch, ContentSearchOptions};
pub use hash::{hash_file, HashAlgorithm};
pub use listing::{
    dir_stats, entry_from_path, filter_entries, find_duplicates, get_disk_free_bytes,
    list_directory, list_drives, search_files, sort_entries, sort_entries_by, sort_entries_by_with,
    sort_entries_by_with_opts,
    DirStats, DriveInfo, DuplicateGroup, FileEntry, SearchOptions, SortField, SortOrder,
};
pub use meta::{set_attributes, set_file_times, AttributeFlags};
pub use ops::{
    batch_rename, copy_items, copy_items_controlled, copy_items_with, create_dir, create_file,
    delete_permanent, delete_to_trash, move_items, move_items_controlled, move_items_with,
    plan_transfer, set_backup_replace_dir, set_preserve_perms, set_undo_enabled,
    set_undo_even_without_saving, set_undo_limit, set_undo_remember, undo_even_without_saving,
    undo_remember,
    is_valid_single_name, rename_item, unique_dest_path, ConflictAction, FileOpResult,
    TransferConflict,
    TransferProgress, UndoAction, UndoStack,
};
pub use split::{join_files, split_file};
pub use smart::{execute_smart_sort, plan_smart_sort, SmartPlanItem, SmartRule};
pub use tags::{FileMeta, TagStore, LABEL_COLORS};
pub use watcher::DirectoryWatcher;
pub use wipe::{wipe_items, WipeResult};

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Trash error: {0}")]
    Trash(String),
    #[error("Invalid path: {0}")]
    InvalidPath(String),
    #[error("Nothing to undo")]
    NothingToUndo,
    #[error("Nothing to redo")]
    NothingToRedo,
    #[error("Operation cancelled")]
    Cancelled,
}

pub type Result<T> = std::result::Result<T, CoreError>;
