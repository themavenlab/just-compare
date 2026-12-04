//! Explicit, single-use local action previews. Copies replace existing names only
//! with explicit overwrite intent and a matching destination content snapshot.
//!
//! Directory copy/move/recycle previews include their entire subtree. Attribute and
//! timestamp changes affect selected entries only. Checks are bounded and reject
//! links, but are not a race-free boundary against concurrent filesystem changes.
//! Basic permissions are preserved on copy; timestamps, ACLs and extended metadata
//! are not. Direct-target copy/move previews include missing parent directories,
//! which are created individually and retained if a later effect fails. Moves
//! copy first, then recycle, and are not transactional.
//! Rename checks for collisions before calling the portable rename API; concurrent
//! namespace changes can still race that check on platforms without no-replace
//! directory rename. Read-only/touch change an inode, including its hard-link aliases.
//! Touch accepts nonnegative Unix milliseconds and regular files only.
//! Overwrite merges preserve destination-only entries and existing destination
//! permissions. Previews expose every affected entry for all actions. Source and
//! destination trees share the 250000-entry budget; each file is limited to 100 MiB.
//! CopyTo/MoveTo accept exact file or directory targets. Non-nested batches retain
//! independent operation outcomes, reject overlapping operation footprints, and
//! share the same entry budget; they do not promise transactional execution.

use crate::folder::MAX_FOLDER_ENTRIES;
use crate::{checked_path, display_path, FileError};
use serde::{Deserialize, Serialize, Serializer};
use std::collections::BTreeMap;
use std::fs::{self, File, FileTimes, Metadata};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::SystemTime;
use tempfile::NamedTempFile;

const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;
/// Source files up to this size are hashed at preview and must match their streamed
/// hash when copied. Larger sources are identified by metadata at preview, which avoids
/// reading very large files twice.
const PREVIEW_HASH_MAX_BYTES: u64 = 64 * 1024 * 1024;

fn serialize_optional_display_path<S>(
  path: &Option<PathBuf>,
  serializer: S,
) -> Result<S::Ok, S::Error>
where
  S: Serializer,
{
  match path {
    Some(path) => serializer.serialize_str(&display_path(path)),
    None => serializer.serialize_none(),
  }
}

fn hashed_at_preview(len: u64) -> bool {
  len <= PREVIEW_HASH_MAX_BYTES
}

#[derive(Debug, Deserialize)]
#[serde(
  tag = "kind",
  rename_all = "camelCase",
  rename_all_fields = "camelCase",
  deny_unknown_fields
)]
pub enum FileActionRequest {
  Batch {
    requests: Vec<FileActionRequest>,
  },
  Copy {
    sources: Vec<PathBuf>,
    destination: PathBuf,
    #[serde(default)]
    overwrite: bool,
  },
  Move {
    sources: Vec<PathBuf>,
    destination: PathBuf,
    #[serde(default)]
    overwrite: bool,
  },
  CopyTo {
    source: PathBuf,
    destination: PathBuf,
    #[serde(default)]
    overwrite: bool,
  },
  MoveTo {
    source: PathBuf,
    destination: PathBuf,
    #[serde(default)]
    overwrite: bool,
  },
  Recycle {
    sources: Vec<PathBuf>,
  },
  Rename {
    source: PathBuf,
    name: String,
  },
  CreateDirectory {
    parent: PathBuf,
    name: String,
  },
  SetReadOnly {
    sources: Vec<PathBuf>,
    readonly: bool,
  },
  Touch {
    sources: Vec<PathBuf>,
    modified_ms: u64,
  },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(
  tag = "kind",
  rename_all = "camelCase",
  rename_all_fields = "camelCase"
)]
pub enum FileAction {
  Copy,
  Move,
  Recycle,
  Rename,
  CreateDirectory,
  SetReadOnly { readonly: bool },
  Touch { modified_ms: u64 },
}

/// A concrete selected-root operation; `entry_count` equals `entries.len()`.
/// Snapshots may cover more entries than the action changes.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileActionOperation {
  pub action: FileAction,
  #[serde(serialize_with = "serialize_optional_display_path")]
  pub source: Option<PathBuf>,
  #[serde(serialize_with = "serialize_optional_display_path")]
  pub destination: Option<PathBuf>,
  pub entry_count: usize,
  pub entries: Vec<FileActionEntry>,
}

/// Every affected entry and concrete target. Rename maps the entire subtree;
/// recycle lists the affected original paths, not an invented OS trash location.
/// In-place actions and recycle use the original path for both fields. Creation
/// uses the prospective path for both fields because no source exists. `action`
/// distinguishes these cases. Destination-only merge children are never removed.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileActionEntry {
  pub action: FileAction,
  #[serde(serialize_with = "serialize_optional_display_path")]
  pub source: Option<PathBuf>,
  #[serde(serialize_with = "serialize_optional_display_path")]
  pub destination: Option<PathBuf>,
  pub directory: bool,
  pub replaces_existing: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", content = "message", rename_all = "camelCase")]
pub enum FileActionStatus {
  Completed,
  Failed(String),
  Cancelled,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileActionOutcome {
  pub operation: FileActionOperation,
  pub result: FileActionStatus,
}

#[derive(Debug, PartialEq, Eq)]
struct Snapshot {
  directory: bool,
  len: u64,
  modified: SystemTime,
  readonly: bool,
  #[cfg(unix)]
  mode: u32,
  hash: Option<blake3::Hash>,
}

type Tree = BTreeMap<PathBuf, Snapshot>;

struct ApprovedOperation {
  operation: FileActionOperation,
  source: Tree,
  destination: Tree,
  destination_parent: Option<(PathBuf, ParentSnapshot)>,
  missing_ancestors: Vec<PathBuf>,
}

#[derive(PartialEq, Eq)]
struct ParentSnapshot {
  created: Option<SystemTime>,
  readonly: bool,
  #[cfg(unix)]
  identity: (u64, u64, u32),
}

fn parent_snapshot(path: &Path) -> Result<ParentSnapshot, FileError> {
  let metadata = fs::metadata(path)?;
  if !metadata.is_dir() {
    return Err(failure("Destination parent must remain a directory."));
  }
  Ok(ParentSnapshot {
    created: metadata.created().ok(),
    readonly: metadata.permissions().readonly(),
    #[cfg(unix)]
    identity: {
      use std::os::unix::fs::{MetadataExt, PermissionsExt};
      (
        metadata.dev(),
        metadata.ino(),
        metadata.permissions().mode(),
      )
    },
  })
}

/// A batch item that was left out of the plan, identified by its position in
/// the submitted batch. Other items in the batch remain approved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedRequest {
  pub request_index: usize,
  pub message: String,
}

/// Not deserializable or cloneable: adapters must retain this object behind an
/// opaque, single-use handle. The public preview is never execution input.
pub struct FileActionPlan {
  operations: Vec<FileActionOperation>,
  approved: Vec<ApprovedOperation>,
  skipped: Vec<SkippedRequest>,
}

fn failure(message: &str) -> FileError {
  FileError(message.into())
}

pub(crate) fn copy_hidden_system_attributes(
  source: &Path,
  destination: &Path,
) -> Result<(), FileError> {
  #[cfg(windows)]
  {
    use std::os::windows::{ffi::OsStrExt, fs::MetadataExt};
    use windows_sys::Win32::Storage::FileSystem::{
      SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_SYSTEM,
    };

    let mask = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM;
    let source_attributes = fs::metadata(source)?.file_attributes();
    let mut destination_attributes = fs::metadata(destination)?.file_attributes();
    destination_attributes = (destination_attributes & !mask) | (source_attributes & mask);
    if destination_attributes & !FILE_ATTRIBUTE_NORMAL != 0 {
      destination_attributes &= !FILE_ATTRIBUTE_NORMAL;
    }
    let path: Vec<u16> = destination
      .as_os_str()
      .encode_wide()
      .chain(std::iter::once(0))
      .collect();
    if unsafe { SetFileAttributesW(path.as_ptr(), destination_attributes) } == 0 {
      return Err(std::io::Error::last_os_error().into());
    }
  }
  #[cfg(not(windows))]
  let _ = (source, destination);
  Ok(())
}

fn set_path_modified_time(path: &Path, modified: SystemTime) -> Result<(), FileError> {
  #[cfg(windows)]
  let file = {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
      FILE_FLAG_BACKUP_SEMANTICS, FILE_WRITE_ATTRIBUTES,
    };
    std::fs::OpenOptions::new()
      .access_mode(FILE_WRITE_ATTRIBUTES)
      .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
      .open(path)?
  };
  #[cfg(not(windows))]
  let file = File::open(path)?;
  file.set_times(FileTimes::new().set_modified(modified))?;
  Ok(())
}

fn check_cancel(cancelled: &AtomicBool) -> Result<(), FileError> {
  if cancelled.load(Ordering::Relaxed) {
    Err(failure("File action cancelled."))
  } else {
    Ok(())
  }
}

fn safe_path(path: &Path, missing: bool) -> Result<PathBuf, FileError> {
  validate_path_syntax(path)?;
  checked_path(path, missing)
}

fn validate_path_syntax(path: &Path) -> Result<(), FileError> {
  if path.to_str().is_none() || path.components().any(|c| matches!(c, Component::CurDir)) {
    return Err(failure("Unicode paths without traversal are required."));
  }
  if !path.is_absolute()
    || path
      .components()
      .any(|component| matches!(component, Component::ParentDir))
  {
    return Err(failure(
      "An absolute path without parent traversal is required.",
    ));
  }
  Ok(())
}

/// Returns the nearest existing directory ancestor and missing ancestors,
/// ordered shallowest-first and rooted at the canonical ancestor path.
fn missing_ancestors(target: &Path) -> Result<(PathBuf, Vec<PathBuf>), FileError> {
  validate_path_syntax(target)?;
  let mut cursor = target
    .parent()
    .ok_or_else(|| failure("Destination has no parent directory."))?;
  let mut missing = Vec::new();
  loop {
    match fs::symlink_metadata(cursor) {
      Ok(metadata) => {
        if !metadata.is_dir() {
          return Err(failure(&format!(
            "Cannot create a folder because \"{}\" is not a directory.",
            display_path(cursor)
          )));
        }
        let canonical = checked_path(cursor, false)?;
        let missing = missing
          .iter()
          .rev()
          .map(|path: &PathBuf| {
            path
              .strip_prefix(cursor)
              .map(|relative| canonical.join(relative))
              .map_err(|_| failure("Invalid missing destination ancestor."))
          })
          .collect::<Result<Vec<_>, _>>()?;
        return Ok((canonical, missing));
      }
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
        if missing.len() == 64 {
          return Err(failure(
            "Destination has more than 64 missing parent folders.",
          ));
        }
        missing.push(cursor.to_path_buf());
        cursor = cursor
          .parent()
          .ok_or_else(|| failure("Destination has no existing ancestor."))?;
      }
      Err(error) if error.kind() == std::io::ErrorKind::NotADirectory => {
        cursor = cursor
          .parent()
          .ok_or_else(|| FileError(error.to_string()))?;
      }
      Err(error) => return Err(error.into()),
    }
  }
}

fn leaf_name(name: &str) -> Result<&Path, FileError> {
  let path = Path::new(name);
  if name.is_empty()
    || name.contains(['/', '\\', ':'])
    || name.ends_with(['.', ' '])
    || name.chars().any(|c| c.is_control())
    || path.components().count() != 1
    || !matches!(path.components().next(), Some(Component::Normal(_)))
  {
    return Err(failure(
      "A single ordinary filename without traversal is required.",
    ));
  }
  Ok(path)
}

fn overlaps(a: &Path, b: &Path) -> bool {
  a.starts_with(b) || b.starts_with(a)
}

fn tree_path(root: &Path, relative: &Path) -> PathBuf {
  if relative.as_os_str().is_empty() {
    root.to_path_buf()
  } else {
    root.join(relative)
  }
}

fn metadata_snapshot(
  metadata: &Metadata,
  hash: Option<blake3::Hash>,
) -> Result<Snapshot, FileError> {
  Ok(Snapshot {
    directory: metadata.is_dir(),
    len: metadata.len(),
    modified: metadata.modified()?,
    readonly: metadata.permissions().readonly(),
    #[cfg(unix)]
    mode: {
      use std::os::unix::fs::PermissionsExt;
      metadata.permissions().mode()
    },
    hash,
  })
}

/// `hashed` receives the file length and decides whether its bytes are hashed. Unhashed
/// files are identified by size, modification time and attributes alone.
fn entry_snapshot(
  path: &Path,
  hashed: impl FnOnce(u64) -> bool,
  cancelled: &AtomicBool,
) -> Result<Snapshot, FileError> {
  check_cancel(cancelled)?;
  safe_path(path, false)?;
  let metadata = fs::symlink_metadata(path)?;
  if !metadata.is_file() && !metadata.is_dir() {
    return Err(failure("Only regular files and directories are supported."));
  }
  let before = metadata_snapshot(&metadata, None)?;
  if metadata.is_file() && metadata.len() > MAX_FILE_BYTES {
    return Err(failure("File exceeds the 100 MiB action limit."));
  }
  let hash = if metadata.is_file() && hashed(metadata.len()) {
    let mut reader = File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buffer = [0; 64 * 1024];
    let mut total = 0;
    loop {
      check_cancel(cancelled)?;
      let n = reader.read(&mut buffer)?;
      if n == 0 {
        break;
      }
      total += n as u64;
      if total > MAX_FILE_BYTES {
        return Err(failure("File exceeds the 100 MiB action limit."));
      }
      hasher.update(&buffer[..n]);
    }
    Some(hasher.finalize())
  } else {
    None
  };
  safe_path(path, false)?;
  if before != metadata_snapshot(&fs::symlink_metadata(path)?, None)? {
    return Err(failure("Entry changed during preview. Preview again."));
  }
  Ok(Snapshot { hash, ..before })
}

/// A Move may recycle its source only if every approved entry is unchanged and every
/// file's current bytes match what the copy streamed.
fn moved_source_matches(current: &Tree, approved: &Tree, streamed: &StreamedHashes) -> bool {
  current.len() == approved.len()
    && approved.iter().all(|(relative, expected)| {
      let Some(actual) = current.get(relative) else {
        return false;
      };
      let hash_matches = match streamed.get(relative) {
        Some(hash) => actual.hash == Some(*hash),
        None => actual.hash.is_none(),
      };
      hash_matches && same_metadata(actual, expected)
    })
}

fn same_metadata(current: &Snapshot, approved: &Snapshot) -> bool {
  current.directory == approved.directory
    && current.len == approved.len
    && current.modified == approved.modified
    && current.readonly == approved.readonly
    && {
      #[cfg(unix)]
      {
        current.mode == approved.mode
      }
      #[cfg(not(unix))]
      {
        true
      }
    }
}

fn snapshot_tree(
  root: &Path,
  cancelled: &AtomicBool,
  count: &mut usize,
  hashed: impl Fn(&Path, u64) -> bool,
) -> Result<Tree, FileError> {
  let mut tree = BTreeMap::new();
  let mut pending = vec![PathBuf::new()];
  while let Some(relative) = pending.pop() {
    check_cancel(cancelled)?;
    *count += 1;
    if *count > MAX_FOLDER_ENTRIES {
      return Err(failure("Selection exceeds the 250,000-entry action limit."));
    }
    let path = tree_path(root, &relative);
    let snapshot = entry_snapshot(&path, |len| hashed(&relative, len), cancelled)?;
    if snapshot.directory {
      // Bound the queue as well as the completed traversal.
      for child in fs::read_dir(&path)? {
        check_cancel(cancelled)?;
        let child = child?;
        if child.file_name().to_str().is_none() {
          return Err(failure("Non-Unicode names are unsupported."));
        }
        if tree.len() + pending.len() + 1 >= MAX_FOLDER_ENTRIES {
          return Err(failure("Selection exceeds the 250,000-entry action limit."));
        }
        pending.push(relative.join(child.file_name()));
      }
    }
    tree.insert(relative, snapshot);
  }
  Ok(tree)
}

fn selected_paths(sources: Vec<PathBuf>) -> Result<Vec<PathBuf>, FileError> {
  if sources.is_empty() {
    return Err(failure("Select at least one entry."));
  }
  if sources.len() > MAX_FOLDER_ENTRIES {
    return Err(failure("Selection exceeds the 250,000-entry action limit."));
  }
  let mut paths = Vec::new();
  for source in sources {
    let source = safe_path(&source, false)?;
    if source.parent().is_none() || source.file_name().is_none() {
      return Err(failure("Filesystem roots cannot be action sources."));
    }
    paths.push(source);
  }
  paths.sort();
  paths.dedup();
  let mut roots: Vec<PathBuf> = Vec::new();
  for path in paths {
    if !roots.iter().any(|root| path.starts_with(root)) {
      roots.push(path);
    }
  }
  Ok(roots)
}

fn absent_destination(path: &Path) -> Result<PathBuf, FileError> {
  let path = safe_path(path, true)?;
  match fs::symlink_metadata(&path) {
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(path),
    Ok(_) => Err(failure(
      "Destination already exists; actions never overwrite entries.",
    )),
    Err(e) => Err(e.into()),
  }
}

fn absent_copy_destination(source: &Path, path: &Path) -> Result<PathBuf, FileError> {
  let path = safe_path(path, true)?;
  match fs::symlink_metadata(&path) {
    Ok(metadata) if metadata.is_dir() != source.is_dir() => {
      let kind = |is_dir: bool| if is_dir { "folder" } else { "file" };
      let name = source.file_name().map_or_else(
        || display_path(source),
        |n| n.to_string_lossy().into_owned(),
      );
      Err(failure(&format!(
        "Cannot copy {} \"{}\" because a {} with that name exists.",
        kind(source.is_dir()),
        name,
        kind(metadata.is_dir()),
      )))
    }
    _ => absent_destination(&path),
  }
}

fn display_paths(paths: &[PathBuf]) -> String {
  paths
    .iter()
    .map(|path| format!("\"{}\"", display_path(path)))
    .collect::<Vec<_>>()
    .join(", ")
}

fn preview_context(request: &FileActionRequest) -> Option<String> {
  match request {
    FileActionRequest::Batch { .. } => None,
    FileActionRequest::Copy {
      sources,
      destination,
      ..
    } => Some(format!(
      "Could not prepare copy of {} to the destination folder \"{}\"",
      display_paths(sources),
      display_path(destination)
    )),
    FileActionRequest::Move {
      sources,
      destination,
      ..
    } => Some(format!(
      "Could not prepare move of {} to the destination folder \"{}\"",
      display_paths(sources),
      display_path(destination)
    )),
    FileActionRequest::CopyTo {
      source,
      destination,
      ..
    } => Some(format!(
      "Could not prepare copy of \"{}\" to the destination folder \"{}\"",
      display_path(source),
      display_path(destination)
    )),
    FileActionRequest::MoveTo {
      source,
      destination,
      ..
    } => Some(format!(
      "Could not prepare move of \"{}\" to the destination folder \"{}\"",
      display_path(source),
      display_path(destination)
    )),
    FileActionRequest::Recycle { sources } => Some(format!(
      "Could not prepare recycle of {}",
      display_paths(sources)
    )),
    FileActionRequest::Rename { source, name } => Some(format!(
      "Could not prepare rename of \"{}\" to \"{}\"",
      display_path(source),
      display_path(&source.with_file_name(name))
    )),
    FileActionRequest::CreateDirectory { parent, name } => Some(format!(
      "Could not prepare create folder in \"{}\" at \"{}\"",
      display_path(parent),
      display_path(&parent.join(name))
    )),
    FileActionRequest::SetReadOnly { sources, readonly } => Some(format!(
      "Could not prepare set {} on {}",
      if *readonly { "read-only" } else { "writable" },
      display_paths(sources)
    )),
    FileActionRequest::Touch {
      sources,
      modified_ms: _,
    } => Some(format!(
      "Could not prepare touch of {}",
      display_paths(sources)
    )),
  }
}

fn operation_context(operation: &FileActionOperation) -> String {
  let source = operation
    .source
    .as_deref()
    .map(display_path)
    .unwrap_or_else(|| "(new entry)".into());
  let destination = operation
    .destination
    .as_deref()
    .map(display_path)
    .unwrap_or_else(|| "(unchanged)".into());
  match operation.action {
        FileAction::Copy => format!(
            "Could not copy \"{source}\" from the source side to \"{destination}\" on the destination side"
        ),
        FileAction::Move => format!(
            "Could not move \"{source}\" from the source side to \"{destination}\" on the destination side"
        ),
        FileAction::Recycle => format!("Could not recycle \"{source}\" on the selected side"),
        FileAction::Rename => {
            format!("Could not rename \"{source}\" to \"{destination}\"")
        }
        FileAction::CreateDirectory => format!("Could not create folder \"{destination}\""),
        FileAction::SetReadOnly { readonly } => format!(
            "Could not set {} on \"{source}\"",
            if readonly { "read-only" } else { "writable" }
        ),
        FileAction::Touch { .. } => format!("Could not touch \"{source}\""),
    }
}

impl FileActionPlan {
  pub fn preview(request: FileActionRequest, cancelled: &AtomicBool) -> Result<Self, FileError> {
    let context = preview_context(&request);
    Self::preview_inner(request, cancelled).map_err(|error| match context {
      Some(context) => error.context(context),
      None => error,
    })
  }

  fn preview_inner(request: FileActionRequest, cancelled: &AtomicBool) -> Result<Self, FileError> {
    check_cancel(cancelled)?;
    let request = match request {
      FileActionRequest::Batch { requests } => {
        if requests.is_empty() || requests.len() > MAX_FOLDER_ENTRIES {
          return Err(failure("Batch requires 1 to 250000 non-nested requests."));
        }
        let mut approved: Vec<ApprovedOperation> = Vec::new();
        let mut skipped: Vec<SkippedRequest> = Vec::new();
        let mut count = 0;
        for (request_index, request) in requests.into_iter().enumerate() {
          check_cancel(cancelled)?;
          if matches!(request, FileActionRequest::Batch { .. }) {
            return Err(failure("Nested action batches are unsupported."));
          }
          let plan = match Self::preview(request, cancelled) {
            Ok(plan) => plan,
            Err(error) => {
              check_cancel(cancelled)?;
              skipped.push(SkippedRequest {
                request_index,
                message: error.to_string(),
              });
              continue;
            }
          };
          // An item is accepted or skipped as a unit, so a conflicting
          // item never leaves partial operations in the batch.
          let mut item: Vec<ApprovedOperation> = Vec::new();
          let mut conflict = false;
          let mut item_count = 0;
          for next in plan.approved {
            item_count +=
              next.source.len().max(1) + next.destination.len() + next.missing_ancestors.len();
            let next_paths: Vec<_> = [
              next.operation.source.as_ref(),
              next.operation.destination.as_ref(),
            ]
            .into_iter()
            .flatten()
            .collect();
            if approved.iter().chain(item.iter()).any(|previous| {
              [
                previous.operation.source.as_ref(),
                previous.operation.destination.as_ref(),
              ]
              .into_iter()
              .flatten()
              .any(|path| next_paths.iter().any(|next| overlaps(path, next)))
            }) {
              conflict = true;
              break;
            }
            item.push(next);
          }
          if conflict {
            skipped.push(SkippedRequest {
              request_index,
              message: "Overlaps another item in this batch.".into(),
            });
            continue;
          }
          count += item_count;
          if count > MAX_FOLDER_ENTRIES {
            return Err(failure("Batch exceeds the 250,000-entry action limit."));
          }
          approved.extend(item);
        }
        if approved.is_empty() {
          let reason = skipped
            .first()
            .map(|skip| skip.message.as_str())
            .unwrap_or("No batch items were approved.");
          return Err(failure(&format!("No batch item can be applied: {reason}")));
        }
        return Ok(Self {
          operations: approved.iter().map(|a| a.operation.clone()).collect(),
          approved,
          skipped,
        });
      }
      request => request,
    };
    let mut overwrite = false;
    let mut direct_target = false;
    let (action, sources, destination) = match request {
      FileActionRequest::Copy {
        sources,
        destination,
        overwrite: allow,
      } => {
        overwrite = allow;
        (
          FileAction::Copy,
          selected_paths(sources)?,
          Some(safe_path(&destination, false)?),
        )
      }
      FileActionRequest::Move {
        sources,
        destination,
        overwrite: allow,
      } => {
        overwrite = allow;
        (
          FileAction::Move,
          selected_paths(sources)?,
          Some(safe_path(&destination, false)?),
        )
      }
      FileActionRequest::CopyTo {
        source,
        destination,
        overwrite: allow,
      } => {
        overwrite = allow;
        direct_target = true;
        validate_path_syntax(&destination)?;
        let sources = selected_paths(vec![source])?;
        (FileAction::Copy, sources, Some(destination))
      }
      FileActionRequest::MoveTo {
        source,
        destination,
        overwrite: allow,
      } => {
        overwrite = allow;
        direct_target = true;
        validate_path_syntax(&destination)?;
        (
          FileAction::Move,
          selected_paths(vec![source])?,
          Some(destination),
        )
      }
      FileActionRequest::Batch { .. } => unreachable!(),
      FileActionRequest::Recycle { sources } => {
        (FileAction::Recycle, selected_paths(sources)?, None)
      }
      FileActionRequest::Rename { source, name } => {
        let sources = selected_paths(vec![source])?;
        let destination = sources[0].parent().unwrap().join(leaf_name(&name)?);
        (FileAction::Rename, sources, Some(destination))
      }
      FileActionRequest::CreateDirectory { parent, name } => {
        let parent = safe_path(&parent, false)?;
        if !parent.is_dir() {
          return Err(failure("Destination parent must be a directory."));
        }
        let destination = parent.join(leaf_name(&name)?);
        (FileAction::CreateDirectory, Vec::new(), Some(destination))
      }
      FileActionRequest::SetReadOnly { sources, readonly } => (
        FileAction::SetReadOnly { readonly },
        selected_paths(sources)?,
        None,
      ),
      FileActionRequest::Touch {
        sources,
        modified_ms,
      } => {
        if modified_ms > 8_640_000_000_000_000
          || SystemTime::UNIX_EPOCH
            .checked_add(std::time::Duration::from_millis(modified_ms))
            .is_none()
        {
          return Err(failure(
            "Timestamp is outside the supported Unix millisecond range.",
          ));
        }
        (
          FileAction::Touch { modified_ms },
          selected_paths(sources)?,
          None,
        )
      }
    };
    if matches!(action, FileAction::Copy | FileAction::Move)
      && !direct_target
      && !destination.as_ref().unwrap().is_dir()
    {
      return Err(failure(
        "Copy/move destination must be an existing directory.",
      ));
    }
    let mut approved = Vec::new();
    let mut count = 0;
    let items = if sources.is_empty() {
      vec![None]
    } else {
      sources.iter().map(Some).collect()
    };
    for source in items {
      check_cancel(cancelled)?;
      let mut missing_directories = Vec::new();
      let mut existing_destination_parent = None;
      let target = match &action {
        FileAction::Copy | FileAction::Move => {
          let parent = destination.as_ref().unwrap();
          let source = source.unwrap();
          if !direct_target && parent.starts_with(source) {
            return Err(failure(
              "Destination directory cannot be within the source.",
            ));
          }
          let target = if direct_target {
            parent.clone()
          } else {
            parent.join(source.file_name().unwrap())
          };
          if direct_target {
            let (existing_parent, missing) = missing_ancestors(&target)?;
            if missing.is_empty() {
              Some(if overwrite {
                safe_path(&target, true)?
              } else {
                absent_copy_destination(source, &target)?
              })
            } else {
              let leaf = target
                .file_name()
                .ok_or_else(|| failure("Destination has no filename."))?;
              let target = missing.last().unwrap().join(leaf);
              existing_destination_parent = Some(existing_parent);
              missing_directories = missing;
              Some(target)
            }
          } else {
            Some(if overwrite {
              safe_path(&target, true)?
            } else {
              absent_copy_destination(source, &target)?
            })
          }
        }
        FileAction::Rename | FileAction::CreateDirectory => {
          Some(absent_destination(destination.as_ref().unwrap())?)
        }
        _ => None,
      };
      if direct_target
        && target
          .as_ref()
          .is_some_and(|target| target.starts_with(source.unwrap()))
      {
        return Err(failure(
          "Destination directory cannot be within the source.",
        ));
      }
      if let Some(target) = &target {
        if sources.iter().any(|s| overlaps(s, target))
          || approved.iter().any(|a: &ApprovedOperation| {
            a.operation
              .destination
              .as_ref()
              .is_some_and(|d| overlaps(d, target))
          })
        {
          return Err(failure(
            "Selected sources and destinations overlap or collide.",
          ));
        }
      }
      let tree = match source {
        Some(source) => snapshot_tree(source, cancelled, &mut count, |_, len| {
          hashed_at_preview(len)
        })?,
        None => BTreeMap::new(),
      };
      let destination_tree = if matches!(action, FileAction::Copy | FileAction::Move)
        && target.as_ref().unwrap().exists()
      {
        snapshot_tree(
          target.as_ref().unwrap(),
          cancelled,
          &mut count,
          |relative, _| tree.contains_key(relative),
        )?
      } else {
        BTreeMap::new()
      };
      for (relative, from) in &tree {
        if let Some(to) = destination_tree.get(relative) {
          if from.directory != to.directory {
            return Err(failure("File/directory collisions cannot be merged."));
          }
          if to.readonly {
            return Err(failure(
              "Read-only destinations cannot be overwritten or merged.",
            ));
          }
        }
      }
      let mut entries: Vec<_> = match &action {
        FileAction::Copy | FileAction::Move | FileAction::Rename => tree
          .iter()
          .map(|(relative, snapshot)| FileActionEntry {
            action: action.clone(),
            source: Some(tree_path(source.unwrap(), relative)),
            destination: Some(tree_path(target.as_ref().unwrap(), relative)),
            directory: snapshot.directory,
            replaces_existing: destination_tree.contains_key(relative),
          })
          .collect(),
        FileAction::Recycle => tree
          .iter()
          .map(|(relative, snapshot)| {
            let path = tree_path(source.unwrap(), relative);
            FileActionEntry {
              action: action.clone(),
              source: Some(path.clone()),
              destination: Some(path),
              directory: snapshot.directory,
              replaces_existing: false,
            }
          })
          .collect(),
        FileAction::CreateDirectory => {
          let path = target.as_ref().unwrap();
          vec![FileActionEntry {
            action: action.clone(),
            source: Some(path.clone()),
            destination: Some(path.clone()),
            directory: true,
            replaces_existing: false,
          }]
        }
        FileAction::SetReadOnly { .. } | FileAction::Touch { .. } => {
          let path = source.unwrap();
          vec![FileActionEntry {
            action: action.clone(),
            source: Some(path.clone()),
            destination: Some(path.clone()),
            directory: tree[Path::new("")].directory,
            replaces_existing: false,
          }]
        }
      };
      for ancestor in missing_directories.iter().rev() {
        entries.insert(
          0,
          FileActionEntry {
            action: FileAction::CreateDirectory,
            source: None,
            destination: Some(ancestor.clone()),
            directory: true,
            replaces_existing: false,
          },
        );
      }
      if matches!(action, FileAction::Touch { .. })
        && tree.get(Path::new("")).is_some_and(|s| s.directory)
      {
        return Err(failure("Touch supports regular files only."));
      }
      let destination_parent = target
        .as_ref()
        .map(|p| {
          let parent = existing_destination_parent
            .clone()
            .unwrap_or_else(|| p.parent().unwrap().to_path_buf());
          let snapshot = parent_snapshot(&parent)?;
          Ok::<_, FileError>((parent, snapshot))
        })
        .transpose()?;
      count += missing_directories.len();
      if count > MAX_FOLDER_ENTRIES {
        return Err(failure("File action exceeds the 250,000-entry limit."));
      }
      approved.push(ApprovedOperation {
        operation: FileActionOperation {
          action: action.clone(),
          source: source.cloned(),
          destination: target,
          entry_count: entries.len(),
          entries,
        },
        source: tree,
        destination: destination_tree,
        destination_parent,
        missing_ancestors: missing_directories,
      });
    }
    Ok(Self {
      operations: approved.iter().map(|a| a.operation.clone()).collect(),
      approved,
      skipped: Vec::new(),
    })
  }

  pub fn operations(&self) -> &[FileActionOperation] {
    &self.operations
  }

  /// Batch items left out of the plan. Empty for single-request previews.
  pub fn skipped(&self) -> &[SkippedRequest] {
    &self.skipped
  }

  /// Consumes approved state. Cancellation reports every unstarted operation;
  /// completed effects (including partial directory copies) are not rolled back.
  pub fn execute(
    self,
    cancelled: &AtomicBool,
    mut progress: impl FnMut(usize, usize),
  ) -> Vec<FileActionOutcome> {
    self.execute_with(cancelled, &mut progress, |path| {
      trash::delete(path).map_err(|e| FileError(e.to_string()))
    })
  }

  fn execute_with(
    self,
    cancelled: &AtomicBool,
    progress: &mut impl FnMut(usize, usize),
    mut recycle: impl FnMut(&Path) -> Result<(), FileError>,
  ) -> Vec<FileActionOutcome> {
    let total = self.approved.len();
    let mut results = Vec::with_capacity(total);
    for (index, approved) in self.approved.into_iter().enumerate() {
      let result = if cancelled.load(Ordering::Relaxed) {
        FileActionStatus::Cancelled
      } else {
        match execute_operation(&approved, cancelled, &mut recycle) {
          Ok(()) => FileActionStatus::Completed,
          Err(error) => FileActionStatus::Failed(format!(
            "Operation failed; any completed effects are retained. {}: {error}",
            operation_context(&approved.operation)
          )),
        }
      };
      results.push(FileActionOutcome {
        operation: approved.operation,
        result,
      });
      progress(index + 1, total);
    }
    results
  }
}

fn revalidate(approved: &ApprovedOperation, cancelled: &AtomicBool) -> Result<(), FileError> {
  check_cancel(cancelled)?;
  if let Some(source) = &approved.operation.source {
    if safe_path(source, false)? != *source
      || snapshot_tree(source, cancelled, &mut 0, |_, len| hashed_at_preview(len))?
        != approved.source
    {
      return Err(failure("Source changed since preview. Preview again."));
    }
  }
  if let Some(destination) = &approved.operation.destination {
    let (parent, snapshot) = approved.destination_parent.as_ref().unwrap();
    let target_matches = if !approved.missing_ancestors.is_empty() {
      for ancestor in &approved.missing_ancestors {
        match fs::symlink_metadata(ancestor) {
          Ok(metadata) if metadata.is_dir() => {
            if checked_path(ancestor, false)? != *ancestor {
              return Err(failure(
                "Destination ancestor changed since preview. Preview again.",
              ));
            }
          }
          Ok(_) => {
            return Err(failure(
              "A missing destination folder is now occupied by a non-folder.",
            ));
          }
          Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
          Err(error) => return Err(error.into()),
        }
      }
      match fs::symlink_metadata(destination) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Ok(_) => false,
        Err(error) => return Err(error.into()),
      }
    } else if approved.destination.is_empty() {
      absent_destination(destination)? == *destination
    } else {
      safe_path(destination, false)? == *destination
        && snapshot_tree(destination, cancelled, &mut 0, |relative, _| {
          approved.source.contains_key(relative)
        })?
          == approved.destination
    };
    if !target_matches
      || safe_path(parent, false)? != *parent
      || parent_snapshot(parent)? != *snapshot
    {
      return Err(failure("Destination changed since preview. Preview again."));
    }
  }
  Ok(())
}

/// Content hashes of the source files streamed by [`copy_tree`], keyed by relative path.
type StreamedHashes = BTreeMap<PathBuf, blake3::Hash>;

fn copy_tree(
  source: &Path,
  destination: &Path,
  tree: &Tree,
  destination_tree: &Tree,
  cancelled: &AtomicBool,
) -> Result<StreamedHashes, FileError> {
  let mut streamed = StreamedHashes::new();
  for (relative, expected) in tree {
    check_cancel(cancelled)?;
    let from = tree_path(source, relative);
    let to = tree_path(destination, relative);
    if !same_metadata(&entry_snapshot(&from, |_| false, cancelled)?, expected) {
      return Err(failure(
        "Source changed during copy. Partial destination retained.",
      ));
    }
    let existing = destination_tree.get(relative);
    if let Some(existing) = existing {
      if entry_snapshot(&to, |_| true, cancelled)? != *existing {
        return Err(failure("Destination changed during copy. Preview again."));
      }
    } else {
      absent_destination(&to)?;
    }
    if expected.directory {
      if existing.is_none() {
        fs::create_dir(&to)?;
      }
    } else {
      let mut input = File::open(&from)?;
      let mut output = NamedTempFile::new_in(to.parent().unwrap())?;
      let mut buffer = [0; 64 * 1024];
      let mut hasher = blake3::Hasher::new();
      let mut length = 0;
      loop {
        check_cancel(cancelled)?;
        let n = input.read(&mut buffer)?;
        if n == 0 {
          break;
        }
        length += n as u64;
        if length > MAX_FILE_BYTES || length > expected.len {
          return Err(failure(
            "Source changed during copy. Partial destination retained.",
          ));
        }
        hasher.update(&buffer[..n]);
        output.write_all(&buffer[..n])?;
      }
      if length != expected.len {
        return Err(failure(
          "Source changed during copy. Partial destination retained.",
        ));
      }
      let streamed_hash = hasher.finalize();
      if expected.hash.is_some_and(|hash| hash != streamed_hash) {
        return Err(failure(
          "Source changed during copy. Partial destination retained.",
        ));
      }
      streamed.insert(relative.clone(), streamed_hash);
      let permissions = fs::metadata(if existing.is_some() { &to } else { &from })?.permissions();
      output.as_file().sync_all()?;
      check_cancel(cancelled)?;
      if !same_metadata(&entry_snapshot(&from, |_| false, cancelled)?, expected) {
        return Err(failure(
          "Source changed during copy. Partial destination retained.",
        ));
      }
      let persisted = if let Some(existing) = existing {
        if entry_snapshot(&to, |_| true, cancelled)? != *existing {
          return Err(failure("Destination changed during copy. Preview again."));
        }
        output.persist(&to)
      } else {
        absent_destination(&to)?;
        output.persist_noclobber(&to)
      }
      .map_err(|e| FileError(e.to_string()))?;
      // Keep the owned temporary writable until published, so cancellation
      // cannot strand a read-only temporary on Windows.
      persisted.set_times(FileTimes::new().set_modified(expected.modified))?;
      persisted.set_permissions(permissions)?;
      copy_hidden_system_attributes(&from, &to)?;
      persisted.sync_all()?;
    }
  }
  // Delay directory permissions until children exist, deepest first.
  for (relative, snapshot) in tree.iter().rev() {
    if snapshot.directory && !destination_tree.contains_key(relative) {
      check_cancel(cancelled)?;
      let from = tree_path(source, relative);
      let to = tree_path(destination, relative);
      safe_path(&from, false)?;
      safe_path(&to, false)?;
      fs::set_permissions(to, fs::metadata(from)?.permissions())?;
    }
  }
  for (relative, snapshot) in tree.iter().rev() {
    if snapshot.directory {
      check_cancel(cancelled)?;
      let from = tree_path(source, relative);
      let to = tree_path(destination, relative);
      safe_path(&from, false)?;
      safe_path(&to, false)?;
      set_path_modified_time(&to, snapshot.modified)?;
    }
  }
  Ok(streamed)
}

fn execute_operation(
  approved: &ApprovedOperation,
  cancelled: &AtomicBool,
  recycle: &mut impl FnMut(&Path) -> Result<(), FileError>,
) -> Result<(), FileError> {
  revalidate(approved, cancelled)?;
  check_cancel(cancelled)?;
  let operation = &approved.operation;
  let source = operation.source.as_deref();
  let destination = operation.destination.as_deref();
  if matches!(operation.action, FileAction::Copy | FileAction::Move) {
    for directory in &approved.missing_ancestors {
      check_cancel(cancelled)?;
      match fs::symlink_metadata(directory) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
          match fs::create_dir(directory) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
              let metadata = fs::symlink_metadata(directory)?;
              if !metadata.is_dir() || checked_path(directory, false)? != *directory {
                return Err(failure(
                  "A missing destination folder is now occupied by a non-folder.",
                ));
              }
            }
            Err(error) => return Err(error.into()),
          }
          checked_path(directory, false)?;
        }
        Ok(metadata) if metadata.is_dir() => {
          if checked_path(directory, false)? != *directory {
            return Err(failure(
              "Destination ancestor changed since preview. Preview again.",
            ));
          }
        }
        Ok(_) => {
          return Err(failure(
            "A missing destination folder is now occupied by a non-folder.",
          ));
        }
        Err(error) => return Err(error.into()),
      }
    }
  }
  match &operation.action {
    FileAction::Copy | FileAction::Move => {
      let streamed = copy_tree(
        source.unwrap(),
        destination.unwrap(),
        &approved.source,
        &approved.destination,
        cancelled,
      )?;
      if operation.action == FileAction::Move {
        // Copy completion does not authorize recycling a newly changed source.
        // Moves hash each source file here, so the streamed bytes are the bytes
        // that get recycled.
        let current = snapshot_tree(source.unwrap(), cancelled, &mut 0, |relative, _| {
          streamed.contains_key(relative)
        })?;
        if !moved_source_matches(&current, &approved.source, &streamed) {
          return Err(failure(
            "Copy completed but source changed; source was not recycled.",
          ));
        }
        check_cancel(cancelled)?;
        recycle(source.unwrap())
          .map_err(|e| FileError(format!("Copy completed but source recycling failed: {e}")))?;
      }
    }
    FileAction::Recycle => recycle(source.unwrap())?,
    FileAction::Rename => {
      // std has no portable directory rename-no-replace primitive. Recheck
      // immediately before rename; concurrent namespace mutation is unsupported.
      absent_destination(destination.unwrap())?;
      fs::rename(source.unwrap(), destination.unwrap())?;
    }
    FileAction::CreateDirectory => fs::create_dir(destination.unwrap())?,
    FileAction::SetReadOnly { readonly } => {
      let source = source.unwrap();
      let mut permissions = fs::metadata(source)?.permissions();
      #[cfg(unix)]
      {
        use std::os::unix::fs::PermissionsExt;
        let mode = permissions.mode();
        permissions.set_mode(if *readonly {
          mode & !0o222
        } else {
          mode | 0o200
        });
      }
      #[cfg(not(unix))]
      permissions.set_readonly(*readonly);
      fs::set_permissions(source, permissions)?;
    }
    FileAction::Touch { modified_ms } => {
      let source = source.unwrap();
      if fs::metadata(source)?.permissions().readonly() {
        return Err(failure("Read-only files cannot be touched."));
      }
      File::options().write(true).open(source)?.set_times(
        FileTimes::new()
          .set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(*modified_ms)),
      )?;
    }
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use tempfile::{tempdir, TempDir};

  fn fixture() -> (TempDir, PathBuf, PathBuf) {
    let temp = tempdir().unwrap();
    let source = temp.path().join("source");
    let destination = temp.path().join("destination");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&destination).unwrap();
    fs::write(source.join("a.txt"), b"alpha").unwrap();
    (temp, source, destination)
  }

  fn copy(source: PathBuf, destination: PathBuf) -> FileActionRequest {
    FileActionRequest::Copy {
      sources: vec![source],
      destination,
      overwrite: false,
    }
  }

  fn copy_to(source: PathBuf, destination: PathBuf, overwrite: bool) -> FileActionRequest {
    FileActionRequest::CopyTo {
      source,
      destination,
      overwrite,
    }
  }

  fn run(plan: FileActionPlan) -> Vec<FileActionOutcome> {
    plan.execute(&AtomicBool::new(false), |_, _| {})
  }

  #[test]
  fn recursive_copy_deduplicates_descendants_and_is_exact() {
    let (_temp, source, destination) = fixture();
    fs::create_dir(source.join("empty")).unwrap();
    fs::create_dir(source.join("nested")).unwrap();
    fs::write(source.join("nested").join("b"), b"beta").unwrap();
    let request = FileActionRequest::Copy {
      sources: vec![source.join("a.txt"), source.clone(), source.clone()],
      destination: destination.clone(),
      overwrite: false,
    };
    let plan = FileActionPlan::preview(request, &AtomicBool::new(false)).unwrap();
    assert_eq!(plan.operations().len(), 1);
    assert_eq!(plan.operations()[0].entry_count, 5);
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert_eq!(
      fs::read(destination.join("source").join("nested").join("b")).unwrap(),
      b"beta"
    );
    assert!(destination.join("source").join("empty").is_dir());
    assert!(source.exists());
  }

  #[test]
  fn direct_directory_copy_previews_and_creates_missing_parent_folders() {
    let temp = tempdir().unwrap();
    let source = temp.path().join("source");
    let destination_root = temp.path().join("destination");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&destination_root).unwrap();
    fs::create_dir(source.join("sub")).unwrap();
    fs::write(source.join("a.txt"), b"alpha").unwrap();
    fs::write(source.join("sub").join("b.txt"), b"beta").unwrap();
    let destination = destination_root
      .join("missing1")
      .join("missing2")
      .join("leaf");

    let plan = FileActionPlan::preview(
      copy_to(source.clone(), destination.clone(), false),
      &AtomicBool::new(false),
    )
    .unwrap();
    let operation = &plan.operations()[0];
    let canonical_destination_root = fs::canonicalize(&destination_root).unwrap();
    let creation_entries: Vec<_> = operation
      .entries
      .iter()
      .filter(|entry| entry.action == FileAction::CreateDirectory)
      .collect();
    assert_eq!(
      creation_entries
        .iter()
        .map(|entry| entry.destination.as_ref().unwrap().clone())
        .collect::<Vec<_>>(),
      vec![
        canonical_destination_root.join("missing1"),
        canonical_destination_root.join("missing1").join("missing2"),
      ]
    );
    assert!(creation_entries.iter().all(|entry| entry.source.is_none()));
    assert_eq!(operation.entry_count, operation.entries.len());
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert_eq!(
      fs::read(destination.join("sub").join("b.txt")).unwrap(),
      b"beta"
    );
  }

  #[test]
  fn recursive_copy_preserves_file_and_directory_times_and_readonly_state() {
    let (_temp, source, destination) = fixture();
    let nested = source.join("nested");
    fs::create_dir(&nested).unwrap();
    let file = nested.join("readonly.txt");
    fs::write(&file, b"read-only data").unwrap();
    let root_time = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
    let nested_time = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_610_000_000);
    let file_time = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_620_000_000);
    set_path_modified_time(&source, root_time).unwrap();
    set_path_modified_time(&nested, nested_time).unwrap();
    set_path_modified_time(&file, file_time).unwrap();
    let mut permissions = fs::metadata(&file).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&file, permissions).unwrap();

    let plan = FileActionPlan::preview(
      copy(source.clone(), destination.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);

    let copied_root = destination.join("source");
    let copied_nested = copied_root.join("nested");
    let copied_file = copied_nested.join("readonly.txt");
    assert_eq!(
      fs::metadata(copied_root).unwrap().modified().unwrap(),
      root_time
    );
    assert_eq!(
      fs::metadata(copied_nested).unwrap().modified().unwrap(),
      nested_time
    );
    let copied_metadata = fs::metadata(copied_file).unwrap();
    assert_eq!(copied_metadata.modified().unwrap(), file_time);
    assert!(copied_metadata.permissions().readonly());
  }

  #[cfg(windows)]
  #[test]
  fn copy_preserves_windows_hidden_and_system_attributes() {
    use std::os::windows::{ffi::OsStrExt, fs::MetadataExt};
    use windows_sys::Win32::Storage::FileSystem::{
      SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM,
    };

    let (_temp, source, destination) = fixture();
    let source_file = source.join("a.txt");
    let path: Vec<u16> = source_file
      .as_os_str()
      .encode_wide()
      .chain(std::iter::once(0))
      .collect();
    let source_attributes = fs::metadata(&source_file).unwrap().file_attributes()
      | FILE_ATTRIBUTE_HIDDEN
      | FILE_ATTRIBUTE_SYSTEM;
    assert_ne!(
      unsafe { SetFileAttributesW(path.as_ptr(), source_attributes) },
      0
    );
    let plan = FileActionPlan::preview(
      copy(source_file, destination.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    let copied_attributes = fs::metadata(destination.join("a.txt"))
      .unwrap()
      .file_attributes();
    assert_eq!(
      copied_attributes & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM),
      source_attributes & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)
    );
  }

  #[test]
  fn direct_file_copy_creates_missing_parent_with_either_overwrite_setting() {
    let (_temp, source, destination_root) = fixture();
    for overwrite in [false, true] {
      let destination = destination_root
        .join(format!("target-{overwrite}"))
        .join("nested")
        .join("copy.txt");
      let plan = FileActionPlan::preview(
        copy_to(source.join("a.txt"), destination.clone(), overwrite),
        &AtomicBool::new(false),
      )
      .unwrap();
      assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
      assert_eq!(fs::read(destination).unwrap(), b"alpha");
    }
  }

  #[test]
  fn batch_direct_copies_can_share_missing_parent_folders() {
    let (_temp, source, destination_root) = fixture();
    fs::write(source.join("b.txt"), b"beta").unwrap();
    let parent = destination_root.join("shared").join("missing");
    let plan = FileActionPlan::preview(
      FileActionRequest::Batch {
        requests: vec![
          copy_to(source.join("a.txt"), parent.join("a.txt"), false),
          copy_to(source.join("b.txt"), parent.join("b.txt"), false),
        ],
      },
      &AtomicBool::new(false),
    )
    .unwrap();
    let results = run(plan);
    assert!(results
      .iter()
      .all(|result| result.result == FileActionStatus::Completed));
    assert_eq!(fs::read(parent.join("a.txt")).unwrap(), b"alpha");
    assert_eq!(fs::read(parent.join("b.txt")).unwrap(), b"beta");
  }

  #[test]
  fn a_file_in_the_destination_ancestor_chain_blocks_preview() {
    let (_temp, source, destination_root) = fixture();
    fs::write(destination_root.join("blocked"), b"not a folder").unwrap();
    let error = FileActionPlan::preview(
      copy_to(
        source.join("a.txt"),
        destination_root
          .join("blocked")
          .join("nested")
          .join("a.txt"),
        false,
      ),
      &AtomicBool::new(false),
    )
    .err()
    .unwrap();
    assert!(error.to_string().contains("Could not prepare copy of"));
    assert!(error
      .to_string()
      .contains(&display_path(&source.join("a.txt"))));
    assert!(error.to_string().contains("not a directory"));
    assert!(error.to_string().contains("blocked"));
    assert!(!destination_root.join("blocked").join("nested").exists());
  }

  #[test]
  fn copy_onto_an_opposite_kind_entry_names_the_conflict() {
    let (_temp, source, destination_root) = fixture();
    let file = source.join(".git");
    fs::write(&file, b"file").unwrap();
    fs::create_dir(destination_root.join(".git")).unwrap();
    let error = FileActionPlan::preview(
      copy_to(file.clone(), destination_root.join(".git"), false),
      &AtomicBool::new(false),
    )
    .err()
    .unwrap()
    .to_string();
    assert!(error.contains("Cannot copy file \".git\""), "{error}");
    assert!(error.contains("a folder with that name exists"), "{error}");

    let folder = source.join("folder");
    fs::create_dir(&folder).unwrap();
    fs::write(destination_root.join("folder"), b"file").unwrap();
    let error = FileActionPlan::preview(
      copy(folder.clone(), destination_root.clone()),
      &AtomicBool::new(false),
    )
    .err()
    .unwrap()
    .to_string();
    assert!(error.contains("Cannot copy folder \"folder\""), "{error}");
    assert!(error.contains("a file with that name exists"), "{error}");
    assert!(destination_root.join(".git").is_dir());
    assert!(destination_root.join("folder").is_file());
  }

  #[test]
  fn failed_copy_execution_reports_action_source_destination_and_reason() {
    let (_temp, source, destination_root) = fixture();
    let source_file = source.join("a.txt");
    let destination = destination_root.join("appeared-after-preview.txt");
    let plan = FileActionPlan::preview(
      copy_to(source_file.clone(), destination.clone(), false),
      &AtomicBool::new(false),
    )
    .unwrap();
    fs::write(&destination, b"external").unwrap();
    let outcome = run(plan).remove(0);
    let FileActionStatus::Failed(message) = outcome.result else {
      panic!("expected a failed operation");
    };
    assert!(message.contains("Could not copy"));
    assert!(message.contains(&display_path(&safe_path(&source_file, false).unwrap())));
    assert!(message.contains(&display_path(&safe_path(&destination, false).unwrap())));
    assert!(message.contains("Destination already exists"));
  }

  #[test]
  fn a_missing_ancestor_occupied_after_preview_is_rejected() {
    let (_temp, source, destination_root) = fixture();
    let blocked = destination_root.join("created-after-preview");
    let destination = blocked.join("nested").join("a.txt");
    let plan = FileActionPlan::preview(
      copy_to(source.join("a.txt"), destination.clone(), false),
      &AtomicBool::new(false),
    )
    .unwrap();
    fs::write(&blocked, b"now a file").unwrap();
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    assert!(!destination.exists());
    assert_eq!(fs::read(source.join("a.txt")).unwrap(), b"alpha");
  }

  #[test]
  fn move_to_missing_parent_recycles_source_only_after_copy_succeeds() {
    let (_temp, source, destination_root) = fixture();
    let source_file = source.join("a.txt");
    let recovered = destination_root.join("recovered");
    fs::create_dir(&recovered).unwrap();
    let destination = destination_root.join("move").join("nested").join("a.txt");
    let plan = FileActionPlan::preview(
      FileActionRequest::MoveTo {
        source: source_file.clone(),
        destination: destination.clone(),
        overwrite: false,
      },
      &AtomicBool::new(false),
    )
    .unwrap();
    let result = plan.execute_with(&AtomicBool::new(false), &mut |_, _| {}, |path| {
      fs::rename(path, recovered.join("a.txt")).map_err(Into::into)
    });
    assert_eq!(result[0].result, FileActionStatus::Completed);
    assert!(!source_file.exists());
    assert!(recovered.join("a.txt").exists());
    assert_eq!(fs::read(destination).unwrap(), b"alpha");

    fs::write(&source_file, b"alpha").unwrap();
    let destination = destination_root
      .join("move-failure")
      .join("nested")
      .join("a.txt");
    let plan = FileActionPlan::preview(
      FileActionRequest::MoveTo {
        source: source_file.clone(),
        destination: destination.clone(),
        overwrite: false,
      },
      &AtomicBool::new(false),
    )
    .unwrap();
    let result = plan.execute_with(&AtomicBool::new(false), &mut |_, _| {}, |_| {
      Err(failure("trash unavailable"))
    });
    assert!(matches!(result[0].result, FileActionStatus::Failed(_)));
    assert!(source_file.exists());
    assert_eq!(fs::read(destination).unwrap(), b"alpha");
  }

  #[test]
  fn stale_same_length_content_and_new_children_are_rejected() {
    let (_temp, source, destination) = fixture();
    let plan = FileActionPlan::preview(
      copy(source.clone(), destination.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    fs::write(source.join("a.txt"), b"ALPHA").unwrap();
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    assert!(!destination.join("source").exists());
    let plan = FileActionPlan::preview(
      copy(source.clone(), destination.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    fs::write(source.join("new"), b"new").unwrap();
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
  }

  fn rewrite_keeping_modified(path: &Path, bytes: &[u8]) {
    let modified = fs::metadata(path).unwrap().modified().unwrap();
    fs::write(path, bytes).unwrap();
    fs::OpenOptions::new()
      .write(true)
      .open(path)
      .unwrap()
      .set_times(FileTimes::new().set_modified(modified))
      .unwrap();
  }

  #[test]
  fn replaced_destination_with_same_size_and_mtime_is_rejected() {
    let (_temp, source, destination) = fixture();
    fs::write(destination.join("a.txt"), b"omega").unwrap();
    let plan = FileActionPlan::preview(
      copy_to(source.join("a.txt"), destination.join("a.txt"), true),
      &AtomicBool::new(false),
    )
    .unwrap();
    rewrite_keeping_modified(&destination.join("a.txt"), b"OMEGA");
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    assert_eq!(fs::read(destination.join("a.txt")).unwrap(), b"OMEGA");
  }

  #[test]
  fn small_source_same_size_and_mtime_edit_is_rejected_at_copy() {
    let (_temp, source, destination) = fixture();
    let plan = FileActionPlan::preview(
      copy(source.clone(), destination.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    rewrite_keeping_modified(&source.join("a.txt"), b"ALPHA");
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    assert!(!destination.join("source").join("a.txt").exists());
  }

  #[test]
  fn large_source_same_size_and_mtime_edit_is_copied_as_streamed() {
    let (_temp, source, destination) = fixture();
    let large = source.join("large.bin");
    let size = usize::try_from(PREVIEW_HASH_MAX_BYTES).unwrap() + 1;
    fs::write(&large, vec![b'a'; size]).unwrap();
    let plan = FileActionPlan::preview(
      copy(source.clone(), destination.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    rewrite_keeping_modified(&large, &vec![b'b'; size]);
    assert!(matches!(run(plan)[0].result, FileActionStatus::Completed));
    assert_eq!(
      fs::read(destination.join("source").join("large.bin")).unwrap(),
      vec![b'b'; size]
    );
  }

  #[test]
  fn destination_only_entries_do_not_block_a_merge() {
    let (_temp, source, destination) = fixture();
    fs::create_dir(destination.join("source")).unwrap();
    fs::write(destination.join("source").join("extra.txt"), b"keep").unwrap();
    let plan = FileActionPlan::preview(
      FileActionRequest::Copy {
        sources: vec![source.clone()],
        destination: destination.clone(),
        overwrite: true,
      },
      &AtomicBool::new(false),
    )
    .unwrap();
    rewrite_keeping_modified(&destination.join("source").join("extra.txt"), b"KEEP");
    assert!(matches!(run(plan)[0].result, FileActionStatus::Completed));
    assert_eq!(
      fs::read(destination.join("source").join("extra.txt")).unwrap(),
      b"KEEP"
    );
    assert_eq!(
      fs::read(destination.join("source").join("a.txt")).unwrap(),
      b"alpha"
    );
  }

  #[test]
  fn collisions_at_preview_and_execution_do_not_clobber() {
    let (_temp, source, destination) = fixture();
    let plan = FileActionPlan::preview(
      copy(source.join("a.txt"), destination.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    fs::write(destination.join("a.txt"), b"existing").unwrap();
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    assert_eq!(fs::read(destination.join("a.txt")).unwrap(), b"existing");
    assert!(FileActionPlan::preview(
      copy(source.join("a.txt"), destination),
      &AtomicBool::new(false)
    )
    .is_err());
  }

  #[test]
  fn rename_mkdir_attributes_and_touch() {
    let (_temp, source, _) = fixture();
    let cancel = AtomicBool::new(false);
    let plan = FileActionPlan::preview(
      FileActionRequest::Rename {
        source: source.join("a.txt"),
        name: "renamed".into(),
      },
      &cancel,
    )
    .unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert!(!source.join("a.txt").exists());
    let plan = FileActionPlan::preview(
      FileActionRequest::CreateDirectory {
        parent: source.clone(),
        name: "created".into(),
      },
      &cancel,
    )
    .unwrap();
    fs::create_dir(source.join("created")).unwrap();
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    for readonly in [true, false] {
      let plan = FileActionPlan::preview(
        FileActionRequest::SetReadOnly {
          sources: vec![source.join("renamed")],
          readonly,
        },
        &cancel,
      )
      .unwrap();
      assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
      assert_eq!(
        fs::metadata(source.join("renamed"))
          .unwrap()
          .permissions()
          .readonly(),
        readonly
      );
    }
    let modified = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
    let plan = FileActionPlan::preview(
      FileActionRequest::Touch {
        sources: vec![source.join("renamed")],
        modified_ms: 1_600_000_000_000,
      },
      &cancel,
    )
    .unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert_eq!(
      fs::metadata(source.join("renamed"))
        .unwrap()
        .modified()
        .unwrap(),
      modified
    );
  }

  #[test]
  fn cancellation_stops_unstarted_work_and_preserves_completed_work() {
    let (_temp, source, destination) = fixture();
    fs::write(source.join("b.txt"), b"beta").unwrap();
    let cancel = AtomicBool::new(false);
    let plan = FileActionPlan::preview(
      FileActionRequest::Copy {
        sources: vec![source.join("a.txt"), source.join("b.txt")],
        destination: destination.clone(),
        overwrite: false,
      },
      &cancel,
    )
    .unwrap();
    let outcomes = plan.execute(&cancel, |_, _| cancel.store(true, Ordering::Relaxed));
    assert_eq!(outcomes[0].result, FileActionStatus::Completed);
    assert_eq!(outcomes[1].result, FileActionStatus::Cancelled);
    assert!(destination.join("a.txt").exists());
    assert!(!destination.join("b.txt").exists());
    assert!(FileActionPlan::preview(copy(source, destination), &cancel).is_err());
  }

  #[test]
  fn failed_recycling_has_no_permanent_delete_fallback() {
    let (_temp, source, destination) = fixture();
    let cancel = AtomicBool::new(false);
    for request in [
      FileActionRequest::Move {
        sources: vec![source.join("a.txt")],
        destination: destination.clone(),
        overwrite: false,
      },
      FileActionRequest::Recycle {
        sources: vec![source.clone()],
      },
    ] {
      let plan = FileActionPlan::preview(request, &cancel).unwrap();
      let outcomes = plan.execute_with(&cancel, &mut |_, _| {}, |_| {
        Err(failure("trash unavailable"))
      });
      assert!(matches!(outcomes[0].result, FileActionStatus::Failed(_)));
      assert!(source.join("a.txt").exists());
    }
    assert_eq!(fs::read(destination.join("a.txt")).unwrap(), b"alpha");
  }

  #[test]
  fn move_and_recursive_recycle_use_only_the_approved_roots() {
    let (temp, source, destination) = fixture();
    let cancel = AtomicBool::new(false);
    let held = temp.path().join("recoverable");
    fs::create_dir(&held).unwrap();
    let plan = FileActionPlan::preview(
      FileActionRequest::Move {
        sources: vec![source.clone()],
        destination: destination.clone(),
        overwrite: false,
      },
      &cancel,
    )
    .unwrap();
    let result = plan.execute_with(&cancel, &mut |_, _| {}, |path| {
      fs::rename(path, held.join("source")).map_err(Into::into)
    });
    assert_eq!(result[0].result, FileActionStatus::Completed);
    assert!(!source.exists());
    assert!(held.join("source").join("a.txt").exists());
    assert!(destination.join("source").join("a.txt").exists());
  }

  #[test]
  fn unsafe_destinations_names_and_empty_selection_are_rejected() {
    let (_temp, source, destination) = fixture();
    let cancel = AtomicBool::new(false);
    fs::create_dir(source.join("nested")).unwrap();
    assert!(FileActionPlan::preview(copy(source.clone(), source.join("nested")), &cancel).is_err());
    assert!(FileActionPlan::preview(copy(source.join("a.txt"), source.clone()), &cancel).is_err());
    assert!(
      FileActionPlan::preview(copy(source.join("..").join("source"), destination), &cancel)
        .is_err()
    );
    for name in ["..", ".", "../outside", "a\\b", "x:y", "bad."] {
      assert!(FileActionPlan::preview(
        FileActionRequest::Rename {
          source: source.clone(),
          name: name.into(),
        },
        &cancel
      )
      .is_err());
    }
    assert!(
      FileActionPlan::preview(FileActionRequest::Recycle { sources: vec![] }, &cancel).is_err()
    );
  }

  #[test]
  fn oversized_files_are_rejected_without_reading_them() {
    let (_temp, source, destination) = fixture();
    File::create(source.join("large"))
      .unwrap()
      .set_len(MAX_FILE_BYTES + 1)
      .unwrap();
    assert!(FileActionPlan::preview(copy(source, destination), &AtomicBool::new(false)).is_err());
  }

  #[test]
  fn links_are_rejected_where_creation_is_permitted() {
    let (_temp, source, destination) = fixture();
    let link = source.join("link");
    #[cfg(unix)]
    let created = std::os::unix::fs::symlink(source.join("a.txt"), &link);
    #[cfg(windows)]
    let created = std::os::windows::fs::symlink_file(source.join("a.txt"), &link);
    if created.is_err() {
      // Windows symlink creation requires Developer Mode or privilege.
      return;
    }
    assert!(
      FileActionPlan::preview(copy(link, destination.clone()), &AtomicBool::new(false)).is_err()
    );
    assert!(FileActionPlan::preview(copy(source, destination), &AtomicBool::new(false)).is_err());
  }

  #[test]
  fn mkdir_and_directory_rename_are_no_clobber() {
    let (_temp, source, _) = fixture();
    let cancel = AtomicBool::new(false);
    let request = FileActionRequest::CreateDirectory {
      parent: source.clone(),
      name: "created".into(),
    };
    let plan = FileActionPlan::preview(request, &cancel).unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    fs::write(source.join("created").join("child"), b"child").unwrap();
    let plan = FileActionPlan::preview(
      FileActionRequest::Rename {
        source: source.join("created"),
        name: "renamed".into(),
      },
      &cancel,
    )
    .unwrap();
    fs::create_dir(source.join("renamed")).unwrap();
    fs::write(source.join("renamed").join("keep"), b"existing").unwrap();
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    assert_eq!(
      fs::read(source.join("renamed").join("keep")).unwrap(),
      b"existing"
    );
    let plan = FileActionPlan::preview(
      FileActionRequest::Rename {
        source: source.join("created"),
        name: "fresh".into(),
      },
      &cancel,
    )
    .unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert_eq!(
      fs::read(source.join("fresh").join("child")).unwrap(),
      b"child"
    );
  }

  #[test]
  fn public_preview_is_not_authoritative_execution_state() {
    let (_temp, source, destination) = fixture();
    let mut plan = FileActionPlan::preview(
      copy(source.join("a.txt"), destination.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    plan.operations[0].action = FileAction::Recycle;
    plan.operations[0].source = Some(destination.clone());
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert!(source.join("a.txt").exists());
    assert_eq!(fs::read(destination.join("a.txt")).unwrap(), b"alpha");
  }

  #[test]
  fn snapshots_bound_count_and_detect_permissions() {
    let (_temp, source, destination) = fixture();
    let cancel = AtomicBool::new(false);
    let mut count = MAX_FOLDER_ENTRIES;
    assert!(snapshot_tree(&source, &cancel, &mut count, |_, _| false).is_err());
    let plan = FileActionPlan::preview(copy(source.join("a.txt"), destination), &cancel).unwrap();
    let readonly = FileActionPlan::preview(
      FileActionRequest::SetReadOnly {
        sources: vec![source.join("a.txt")],
        readonly: true,
      },
      &cancel,
    )
    .unwrap();
    assert_eq!(run(readonly)[0].result, FileActionStatus::Completed);
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    let writable = FileActionPlan::preview(
      FileActionRequest::SetReadOnly {
        sources: vec![source.join("a.txt")],
        readonly: false,
      },
      &cancel,
    )
    .unwrap();
    assert_eq!(run(writable)[0].result, FileActionStatus::Completed);
  }

  #[test]
  fn request_and_outcome_transport_is_explicit() {
    let request: FileActionRequest = serde_json::from_value(serde_json::json!({
        "kind": "touch", "sources": [], "modifiedMs": 1600000000000_u64
    }))
    .unwrap();
    assert!(matches!(
      request,
      FileActionRequest::Touch {
        modified_ms: 1_600_000_000_000,
        ..
      }
    ));
    assert!(
      serde_json::from_value::<FileActionRequest>(serde_json::json!({
          "kind": "recycle", "sources": [], "permanent": true
      }))
      .is_err()
    );
    assert_eq!(
      serde_json::to_value(FileActionStatus::Failed("reason".into())).unwrap(),
      serde_json::json!({"status": "failed", "message": "reason"})
    );
    assert_eq!(
      serde_json::to_value(FileAction::Touch { modified_ms: 42 }).unwrap(),
      serde_json::json!({"kind": "touch", "modifiedMs": 42})
    );

    let operation = FileActionOperation {
      action: FileAction::Recycle,
      source: Some(PathBuf::from(r"\\?\C:\Users\me\file.txt")),
      destination: None,
      entry_count: 1,
      entries: vec![FileActionEntry {
        action: FileAction::Recycle,
        source: Some(PathBuf::from(r"\\?\C:\Users\me\file.txt")),
        destination: None,
        directory: false,
        replaces_existing: false,
      }],
    };
    assert_eq!(
      serde_json::to_value(operation).unwrap(),
      serde_json::json!({
        "action": {"kind": "recycle"},
        "source": r"C:\Users\me\file.txt",
        "destination": null,
        "entryCount": 1,
        "entries": [{
          "action": {"kind": "recycle"},
          "source": r"C:\Users\me\file.txt",
          "destination": null,
          "directory": false,
          "replacesExisting": false
        }]
      })
    );
  }

  #[test]
  fn serialized_action_paths_preserve_native_values() {
    for (source, destination, shown_source, shown_destination) in [
      (
        r"\\?\C:\left\file.txt",
        r"\\?\UNC\server\share\file.txt",
        r"C:\left\file.txt",
        r"\\server\share\file.txt",
      ),
      (
        r"\\?\Volume{abc}\file.txt",
        "/tmp/file.txt",
        r"\\?\Volume{abc}\file.txt",
        "/tmp/file.txt",
      ),
    ] {
      let operation = FileActionOperation {
        action: FileAction::Recycle,
        source: Some(PathBuf::from(source)),
        destination: Some(PathBuf::from(destination)),
        entry_count: 1,
        entries: vec![FileActionEntry {
          action: FileAction::Recycle,
          source: Some(PathBuf::from(source)),
          destination: Some(PathBuf::from(destination)),
          directory: false,
          replaces_existing: false,
        }],
      };
      let serialized = serde_json::to_value(&operation).unwrap();
      assert_eq!(serialized["source"], shown_source);
      assert_eq!(serialized["destination"], shown_destination);
      assert_eq!(serialized["entries"][0]["source"], shown_source);
      assert_eq!(serialized["entries"][0]["destination"], shown_destination);
      assert_eq!(operation.source.as_deref(), Some(Path::new(source)));
      assert_eq!(
        operation.destination.as_deref(),
        Some(Path::new(destination))
      );
      assert_eq!(
        operation.entries[0].source.as_deref(),
        Some(Path::new(source))
      );
      assert_eq!(
        operation.entries[0].destination.as_deref(),
        Some(Path::new(destination))
      );
    }
  }

  #[test]
  fn safe_copy_to_an_ancestor_directory_is_allowed() {
    let (_temp, source, _) = fixture();
    let nested = source.join("nested");
    fs::create_dir(&nested).unwrap();
    fs::write(nested.join("other"), b"other").unwrap();
    let plan = FileActionPlan::preview(
      copy(nested.join("other"), source.clone()),
      &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert_eq!(fs::read(source.join("other")).unwrap(), b"other");
  }

  #[test]
  fn recursive_merge_replaces_only_approved_leaves_and_retains_extras() {
    let (_temp, source, destination) = fixture();
    let target = destination.join("source");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("a.txt"), b"old").unwrap();
    fs::write(target.join("extra"), b"keep").unwrap();
    fs::create_dir(source.join("nested")).unwrap();
    fs::write(source.join("nested").join("new"), b"new").unwrap();
    let plan = FileActionPlan::preview(
      FileActionRequest::Copy {
        sources: vec![source.clone()],
        destination,
        overwrite: true,
      },
      &AtomicBool::new(false),
    )
    .unwrap();
    let entries = &plan.operations()[0].entries;
    assert_eq!(entries.len(), 4);
    assert!(entries.iter().any(|e| e.source
      == Some(safe_path(&source.join("a.txt"), false).unwrap())
      && e.destination == Some(safe_path(&target.join("a.txt"), false).unwrap())
      && e.replaces_existing));
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert_eq!(fs::read(target.join("a.txt")).unwrap(), b"alpha");
    assert_eq!(fs::read(target.join("extra")).unwrap(), b"keep");
    assert_eq!(fs::read(target.join("nested").join("new")).unwrap(), b"new");
  }

  #[test]
  fn explicit_counterpart_copy_and_stale_destination_content() {
    let (_temp, source, destination) = fixture();
    let target = destination.join("different-name");
    fs::write(&target, b"first").unwrap();
    let request = || FileActionRequest::CopyTo {
      source: source.join("a.txt"),
      destination: target.clone(),
      overwrite: true,
    };
    let plan = FileActionPlan::preview(request(), &AtomicBool::new(false)).unwrap();
    let modified = fs::metadata(&target).unwrap().modified().unwrap();
    fs::write(&target, b"other").unwrap();
    File::options()
      .write(true)
      .open(&target)
      .unwrap()
      .set_times(FileTimes::new().set_modified(modified))
      .unwrap();
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    assert_eq!(fs::read(&target).unwrap(), b"other");
    let plan = FileActionPlan::preview(request(), &AtomicBool::new(false)).unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert_eq!(fs::read(&target).unwrap(), b"alpha");
    assert!(source.join("a.txt").exists());
  }

  #[test]
  fn merges_reject_collisions_and_new_destination_children() {
    let (_temp, source, destination) = fixture();
    let target = destination.join("source");
    fs::create_dir(&target).unwrap();
    fs::create_dir(target.join("a.txt")).unwrap();
    let request = || FileActionRequest::Copy {
      sources: vec![source.clone()],
      destination: destination.clone(),
      overwrite: true,
    };
    assert!(FileActionPlan::preview(request(), &AtomicBool::new(false)).is_err());
    fs::remove_dir(target.join("a.txt")).unwrap();
    let plan = FileActionPlan::preview(request(), &AtomicBool::new(false)).unwrap();
    fs::write(target.join("external"), b"external").unwrap();
    assert!(matches!(run(plan)[0].result, FileActionStatus::Failed(_)));
    assert!(!target.join("a.txt").exists());
  }

  #[test]
  fn move_overwrite_copies_before_recycling_and_retains_original_on_failure() {
    let (_temp, source, destination) = fixture();
    fs::write(destination.join("a.txt"), b"old").unwrap();
    let cancel = AtomicBool::new(false);
    let plan = FileActionPlan::preview(
      FileActionRequest::Move {
        sources: vec![source.join("a.txt")],
        destination: destination.clone(),
        overwrite: true,
      },
      &cancel,
    )
    .unwrap();
    let result = plan.execute_with(&cancel, &mut |_, _| {}, |_| {
      Err(failure("trash unavailable"))
    });
    assert!(matches!(result[0].result, FileActionStatus::Failed(_)));
    assert_eq!(fs::read(destination.join("a.txt")).unwrap(), b"alpha");
    assert_eq!(fs::read(source.join("a.txt")).unwrap(), b"alpha");
  }

  #[test]
  fn overwrite_requires_explicit_intent_and_cancellation_preserves_destination() {
    let (_temp, source, destination) = fixture();
    let target = destination.join("counterpart");
    fs::write(&target, b"old").unwrap();
    let request: FileActionRequest = serde_json::from_value(serde_json::json!({
        "kind": "copyTo", "source": source.join("a.txt"), "destination": target
    }))
    .unwrap();
    let cancel = AtomicBool::new(false);
    assert!(FileActionPlan::preview(request, &cancel).is_err());
    let plan = FileActionPlan::preview(
      FileActionRequest::CopyTo {
        source: source.join("a.txt"),
        destination: target.clone(),
        overwrite: true,
      },
      &cancel,
    )
    .unwrap();
    cancel.store(true, Ordering::Relaxed);
    assert_eq!(
      plan.execute(&cancel, |_, _| {})[0].result,
      FileActionStatus::Cancelled
    );
    assert_eq!(fs::read(&target).unwrap(), b"old");
    let target = destination.join("fresh-counterpart");
    let plan = FileActionPlan::preview(
      FileActionRequest::CopyTo {
        source: source.join("a.txt"),
        destination: target.clone(),
        overwrite: false,
      },
      &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
    assert_eq!(fs::read(target).unwrap(), b"alpha");
  }

  #[test]
  fn read_only_destination_rejects_overwrite_without_changing_it() {
    let (_temp, source, destination) = fixture();
    let target = destination.join("a.txt");
    fs::write(&target, b"old").unwrap();
    let cancel = AtomicBool::new(false);
    for readonly in [true, false] {
      let plan = FileActionPlan::preview(
        FileActionRequest::SetReadOnly {
          sources: vec![target.clone()],
          readonly,
        },
        &cancel,
      )
      .unwrap();
      assert_eq!(run(plan)[0].result, FileActionStatus::Completed);
      if readonly {
        assert!(FileActionPlan::preview(
          FileActionRequest::Copy {
            sources: vec![source.join("a.txt")],
            destination: destination.clone(),
            overwrite: true,
          },
          &cancel
        )
        .is_err());
        assert_eq!(fs::read(&target).unwrap(), b"old");
      }
    }
  }

  #[test]
  fn every_request_kind_has_concrete_authoritative_entry_previews() {
    let (_temp, source, destination) = fixture();
    let cancel = AtomicBool::new(false);
    let source = safe_path(&source, false).unwrap();
    let destination = safe_path(&destination, false).unwrap();
    let file = source.join("a.txt");
    let requests = vec![
      (
        FileActionRequest::Copy {
          sources: vec![source.clone()],
          destination: destination.clone(),
          overwrite: false,
        },
        FileAction::Copy,
        source.clone(),
        destination.join("source"),
        2,
        true,
      ),
      (
        FileActionRequest::Move {
          sources: vec![file.clone()],
          destination: destination.clone(),
          overwrite: false,
        },
        FileAction::Move,
        file.clone(),
        destination.join("a.txt"),
        1,
        false,
      ),
      (
        FileActionRequest::CopyTo {
          source: source.clone(),
          destination: destination.join("exact-copy"),
          overwrite: false,
        },
        FileAction::Copy,
        source.clone(),
        destination.join("exact-copy"),
        2,
        true,
      ),
      (
        FileActionRequest::MoveTo {
          source: source.clone(),
          destination: destination.join("exact-move"),
          overwrite: false,
        },
        FileAction::Move,
        source.clone(),
        destination.join("exact-move"),
        2,
        true,
      ),
      (
        FileActionRequest::Rename {
          source: source.clone(),
          name: "renamed".into(),
        },
        FileAction::Rename,
        source.clone(),
        source.parent().unwrap().join("renamed"),
        2,
        true,
      ),
      (
        FileActionRequest::Recycle {
          sources: vec![source.clone()],
        },
        FileAction::Recycle,
        source.clone(),
        source.clone(),
        2,
        true,
      ),
      (
        FileActionRequest::CreateDirectory {
          parent: destination.clone(),
          name: "new".into(),
        },
        FileAction::CreateDirectory,
        destination.join("new"),
        destination.join("new"),
        1,
        true,
      ),
      (
        FileActionRequest::SetReadOnly {
          sources: vec![source.clone()],
          readonly: true,
        },
        FileAction::SetReadOnly { readonly: true },
        source.clone(),
        source.clone(),
        1,
        true,
      ),
      (
        FileActionRequest::Touch {
          sources: vec![file.clone()],
          modified_ms: 42,
        },
        FileAction::Touch { modified_ms: 42 },
        file.clone(),
        file,
        1,
        false,
      ),
    ];
    for (request, action, from, to, count, directory) in requests {
      let plan = FileActionPlan::preview(request, &cancel).unwrap();
      let operation = &plan.operations()[0];
      assert_eq!(operation.entries.len(), count);
      assert_eq!(operation.entry_count, count);
      let entry = &operation.entries[0];
      assert_eq!(entry.action, action);
      assert_eq!(entry.source, Some(from.clone()));
      assert_eq!(entry.destination, Some(to.clone()));
      assert_eq!(entry.directory, directory);
      assert!(!entry.replaces_existing);
      if count == 2 {
        assert_eq!(operation.entries[1].source, Some(from.join("a.txt")));
        assert_eq!(operation.entries[1].destination, Some(to.join("a.txt")));
      }
      assert_eq!(
        serde_json::to_value(entry).unwrap(),
        serde_json::json!({
            "action": action,
            "source": display_path(&from),
            "destination": display_path(&to),
            "directory": directory, "replacesExisting": false
        })
      );
    }
  }

  #[test]
  fn batch_exact_targets_preserve_distinct_names_and_directories() {
    let (_temp, source, destination) = fixture();
    let nested = source.join("nested");
    fs::create_dir(&nested).unwrap();
    fs::write(nested.join("b"), b"beta").unwrap();
    let cancel = AtomicBool::new(false);
    let plan = FileActionPlan::preview(
      FileActionRequest::Batch {
        requests: vec![
          FileActionRequest::CopyTo {
            source: source.join("a.txt"),
            destination: destination.join("aligned"),
            overwrite: false,
          },
          FileActionRequest::CopyTo {
            source: nested.clone(),
            destination: destination.join("other-parent"),
            overwrite: false,
          },
        ],
      },
      &cancel,
    )
    .unwrap();
    assert_eq!(plan.operations().len(), 2);
    assert!(run(plan)
      .iter()
      .all(|o| o.result == FileActionStatus::Completed));
    assert_eq!(fs::read(destination.join("aligned")).unwrap(), b"alpha");
    assert_eq!(
      fs::read(destination.join("other-parent").join("b")).unwrap(),
      b"beta"
    );
    let moved = destination.join("moved-tree");
    let plan = FileActionPlan::preview(
      FileActionRequest::MoveTo {
        source: nested.clone(),
        destination: moved.clone(),
        overwrite: false,
      },
      &cancel,
    )
    .unwrap();
    let (_temp2, held, _) = fixture();
    let results = plan.execute_with(&cancel, &mut |_, _| {}, |path| {
      fs::rename(path, held.join("recoverable")).map_err(Into::into)
    });
    assert_eq!(results[0].result, FileActionStatus::Completed);
    assert!(!nested.exists());
    assert_eq!(fs::read(moved.join("b")).unwrap(), b"beta");
  }

  #[test]
  fn batch_rejects_cross_operation_collisions_overlap_and_nesting() {
    let (_temp, source, destination) = fixture();
    let cancel = AtomicBool::new(false);
    let first = || FileActionRequest::CopyTo {
      source: source.join("a.txt"),
      destination: destination.join("same"),
      overwrite: false,
    };
    for second in [
      FileActionRequest::CopyTo {
        source: source.clone(),
        destination: destination.join("same"),
        overwrite: false,
      },
      FileActionRequest::Recycle {
        sources: vec![source.clone()],
      },
      FileActionRequest::CreateDirectory {
        parent: destination.clone(),
        name: "same".into(),
      },
      FileActionRequest::CopyTo {
        source: source.clone(),
        destination: source.join("a.txt"),
        overwrite: true,
      },
    ] {
      let plan = FileActionPlan::preview(
        FileActionRequest::Batch {
          requests: vec![first(), second],
        },
        &cancel,
      )
      .unwrap();
      assert_eq!(plan.operations().len(), 1);
      assert_eq!(plan.skipped().len(), 1);
      assert_eq!(plan.skipped()[0].request_index, 1);
    }
    for requests in [
      vec![],
      vec![FileActionRequest::Batch {
        requests: vec![first()],
      }],
    ] {
      assert!(FileActionPlan::preview(FileActionRequest::Batch { requests }, &cancel).is_err());
    }
  }

  #[test]
  fn batch_skips_invalid_items_and_approves_the_rest() {
    let (_temp, source, destination) = fixture();
    fs::write(source.join("c.txt"), b"gamma").unwrap();
    let cancel = AtomicBool::new(false);
    let plan = FileActionPlan::preview(
      FileActionRequest::Batch {
        requests: vec![
          FileActionRequest::CopyTo {
            source: source.join("a.txt"),
            destination: destination.join("ok"),
            overwrite: false,
          },
          FileActionRequest::CopyTo {
            source: source.join("missing"),
            destination: destination.join("missing"),
            overwrite: false,
          },
          FileActionRequest::CopyTo {
            source: source.join("c.txt"),
            destination: destination.join("ok-too"),
            overwrite: false,
          },
        ],
      },
      &cancel,
    )
    .unwrap();
    assert_eq!(plan.operations().len(), 2);
    assert_eq!(plan.skipped().len(), 1);
    assert_eq!(plan.skipped()[0].request_index, 1);
    assert!(!plan.skipped()[0].message.is_empty());
    let results = run(plan);
    assert!(results
      .iter()
      .all(|o| o.result == FileActionStatus::Completed));
    assert_eq!(fs::read(destination.join("ok")).unwrap(), b"alpha");
    assert_eq!(fs::read(destination.join("ok-too")).unwrap(), b"gamma");
    assert!(!destination.join("missing").exists());
  }

  #[test]
  fn batch_retains_destination_stale_checks_per_operation() {
    let (_temp, source, destination) = fixture();
    let counterpart = destination.join("counterpart");
    fs::write(&counterpart, b"old").unwrap();
    fs::write(source.join("b"), b"beta").unwrap();
    let plan = FileActionPlan::preview(
      FileActionRequest::Batch {
        requests: vec![
          FileActionRequest::CopyTo {
            source: source.join("a.txt"),
            destination: destination.join("new"),
            overwrite: false,
          },
          FileActionRequest::MoveTo {
            source: source.join("b"),
            destination: counterpart.clone(),
            overwrite: true,
          },
        ],
      },
      &AtomicBool::new(false),
    )
    .unwrap();
    fs::write(&counterpart, b"changed").unwrap();
    let results = run(plan);
    assert_eq!(results[0].result, FileActionStatus::Completed);
    assert!(matches!(results[1].result, FileActionStatus::Failed(_)));
    assert!(source.join("b").exists());
    assert_eq!(fs::read(counterpart).unwrap(), b"changed");
  }

  #[test]
  fn batch_transport_and_directory_exact_target_merge_are_supported() {
    let (_temp, source, destination) = fixture();
    let target = destination.join("aligned-directory");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("a.txt"), b"old").unwrap();
    fs::write(target.join("extra"), b"extra").unwrap();
    let request = serde_json::from_value::<FileActionRequest>(serde_json::json!({
        "kind": "batch",
        "requests": [{
            "kind": "moveTo", "source": source, "destination": target, "overwrite": true
        }]
    }))
    .unwrap();
    let cancel = AtomicBool::new(false);
    let plan = FileActionPlan::preview(request, &cancel).unwrap();
    assert_eq!(plan.operations()[0].entries.len(), 2);
    assert!(plan.operations()[0]
      .entries
      .iter()
      .all(|e| e.replaces_existing));
    let result = plan.execute_with(&cancel, &mut |_, _| {}, |_| {
      Err(failure("recycling unavailable"))
    });
    assert!(matches!(result[0].result, FileActionStatus::Failed(_)));
    assert_eq!(fs::read(target.join("a.txt")).unwrap(), b"alpha");
    assert_eq!(fs::read(target.join("extra")).unwrap(), b"extra");
    assert!(source.exists());
  }
}
