import { invoke, isTauri } from "@tauri-apps/api/core";
import type { DiffSpan } from "./comparison";

export function alignmentGaps(spans: DiffSpan[], side: "left" | "right") {
  const result: { line: number; count: number }[] = [];
  for (const span of spans) {
    const own =
      side === "left"
        ? span.leftEnd - span.leftStart
        : span.rightEnd - span.rightStart;
    const other =
      side === "left"
        ? span.rightEnd - span.rightStart
        : span.leftEnd - span.leftStart;
    if (other > own) {
      const line = side === "left" ? span.leftEnd : span.rightEnd;
      const previous = result.at(-1);
      if (previous?.line === line) previous.count += other - own;
      else result.push({ line, count: other - own });
    }
  }
  return result;
}

export interface DocumentView {
  id: string;
  path: string;
  text: string;
  encoding: string;
  bom: boolean;
}
export interface Settings {
  version: number;
  theme: "light" | "dark";
  recent: string[];
  recoverDrafts: boolean;
  recentFolders?: string[];
  recentComparisons?: RecentComparison[];
  lineDetail?: { collapsed: boolean; height: number };
  sessions: {
    name: string;
    left: string;
    right: string;
    mode: string;
    base?: string;
    folderRules?: FolderRules;
  }[];
  folderRules?: FolderRules;
  contentComparison?: {
    method: "binary" | "rules" | "crc";
    showResults: boolean;
    prompt: boolean;
  };
  ignoreCase: boolean;
  ignoreWhitespace: boolean;
  ignoreLineEndings: boolean;
  unimportantPatterns: string[];
  formats: {
    suffix: string;
    ignoreCase: boolean;
    ignoreWhitespace: boolean;
    ignoreLineEndings: boolean;
    patterns: string[];
  }[];
}
export interface DraftRecovery {
  id: string;
  updatedAt: number;
  mode: "text" | "merge";
  leftPath: string;
  rightPath: string;
  basePath: string;
  leftText: string;
  rightText: string;
  baseText: string;
  output: string;
  choices: Record<number, string>;
}
export interface RecentComparison {
  mode: string;
  left: string;
  right: string;
  base: string;
}
export const defaults: Settings = {
  version: 1,
  theme: "light",
  recent: [],
  recoverDrafts: false,
  sessions: [],
  ignoreCase: false,
  ignoreWhitespace: false,
  ignoreLineEndings: false,
  unimportantPatterns: [],
  formats: [],
};
export type FolderStatus =
  "same" | "different" | "leftOnly" | "rightOnly" | "error";
export type ComparisonImportance =
  "equal" | "unimportant" | "important" | "unknown";
export interface FolderEntry {
  relative: string;
  status: FolderStatus;
  leftSize: number | null;
  rightSize: number | null;
  detail: string | null;
  isDirectory: boolean;
  leftKind: FolderEntryKind | null;
  rightKind: FolderEntryKind | null;
  leftModified: number | null;
  rightModified: number | null;
  leftRelative: string | null;
  rightRelative: string | null;
  newer: "left" | "right" | null;
  newerMixed: boolean;
  error: string | null;
  importance: ComparisonImportance;
  counts: FolderCounts;
}
/** Descendant file counts beneath a directory row. Folders are not counted. */
export interface FolderCounts {
  different: number;
  leftOnly: number;
  rightOnly: number;
  error: number;
}
export type FolderEntryKind = "file" | "directory" | "link";
export interface FolderScan {
  /** Handle for `refresh_folder_paths`. Empty when the scan is not cached. */
  scanId: string;
  entries: FolderEntry[];
  /** True when a side hit the entry limit; the rows are a prefix of the tree. */
  truncated: boolean;
}
/** Identity of a folder row; kind is part of identity. */
export interface FolderRowId {
  relative: string;
  isDirectory: boolean;
}
/** Row changes from a scoped refresh. Apply `removed` first, then upsert `upserted`. */
export interface FolderPatch {
  removed: FolderRowId[];
  upserted: FolderEntry[];
}
export interface Preview {
  id: string;
  operations: { relative: string; action: string }[];
  /** Rows Sync will not act on, with the reason shown in the preview. */
  skipped: { relative: string; reason: string }[];
}
export interface Outcome {
  relative: string;
  error: string | null;
}
export type LocalActionRequest =
  | { kind: "batch"; requests: LocalActionRequest[] }
  | {
      kind: "copyTo" | "moveTo";
      source: string;
      destination: string;
      overwrite?: boolean;
    }
  | {
      kind: "copy" | "move";
      sources: string[];
      destination: string;
      overwrite?: boolean;
    }
  | { kind: "recycle"; sources: string[] }
  | { kind: "rename"; source: string; name: string }
  | { kind: "createDirectory"; parent: string; name: string }
  | { kind: "setReadOnly"; sources: string[]; readonly: boolean }
  | { kind: "touch"; sources: string[]; modifiedMs: number };
export type FileAction =
  | { kind: "copy" | "move" | "recycle" | "rename" | "createDirectory" }
  | { kind: "setReadOnly"; readonly: boolean }
  | { kind: "touch"; modifiedMs: number };
export interface LocalOperation {
  action: FileAction;
  source: string | null;
  destination: string | null;
  entryCount: number;
  entries: {
    action: FileAction;
    source: string | null;
    destination: string | null;
    directory: boolean;
    replacesExisting: boolean;
  }[];
}
export interface LocalPreview {
  id: string;
  operations: LocalOperation[];
  skipped: { requestIndex: number; message: string }[];
}

export interface FolderRules {
  compareSize: boolean;
  compareModified: boolean;
  timestampToleranceMs: number;
  timezoneOffsetMinutes: number;
  ignoreDst: boolean;
  compareFilenameCase: boolean;
  alignCase: boolean;
  alignExtensions: boolean;
  compareReadonly: boolean;
  compareArchive: boolean;
  compareSystem: boolean;
  compareHidden: boolean;
  content: "none" | "binary" | "rules" | "crc";
  quickTest: "none" | "size" | "modified";
  quickTestPolicy: "override" | "skip" | "requireAll";
  textRules: {
    ignoreCase: boolean;
    ignoreWhitespace: boolean;
    ignoreLineEndings: boolean;
    unimportant: string[];
    unicodeNormalization: boolean;
  };
  executableVersion: boolean;
}
export const defaultFolderRules: FolderRules = {
  compareSize: false,
  compareModified: false,
  timestampToleranceMs: 2000,
  timezoneOffsetMinutes: 0,
  ignoreDst: false,
  compareFilenameCase: false,
  alignCase: true,
  alignExtensions: false,
  compareReadonly: false,
  compareArchive: false,
  compareSystem: false,
  compareHidden: false,
  content: "none",
  quickTest: "modified",
  quickTestPolicy: "override",
  textRules: {
    ignoreCase: false,
    ignoreWhitespace: false,
    ignoreLineEndings: false,
    unimportant: [],
    unicodeNormalization: false,
  },
  executableVersion: false,
};
export function supportedFolderRules(rules: FolderRules): FolderRules {
  const supported = { ...rules } as FolderRules & Record<string, unknown>;
  for (const key of Object.keys(supported))
    if (!(key in defaultFolderRules)) delete supported[key];
  const textRules = { ...supported.textRules } as FolderRules["textRules"] &
    Record<string, unknown>;
  for (const key of Object.keys(textRules))
    if (!(key in defaultFolderRules.textRules)) delete textRules[key];
  return { ...supported, textRules };
}
export type Block =
  | { kind: "resolved"; text: string }
  | { kind: "conflict"; base: string; left: string; right: string };

interface CompareOptions {
  ignoreCase: boolean;
  ignoreWhitespace: boolean;
  ignoreLineEndings: boolean;
  patterns: string[];
  alignmentAnchors?: { left: number; right: number }[];
}
interface FolderOptions {
  exclude: string[];
  excludeFiles: string[];
  excludeDirectories: string[];
}
interface Commands {
  take_shell_requests: { args: Record<string, never>; result: string[][] };
  shell_action: {
    args: { args: string[] };
    result:
      | { kind: "selected"; path: string }
      | {
          kind: "compare";
          mode: "text" | "folder";
          left: string;
          right: string;
        };
  };
  clear_shell_selection: { args: Record<string, never>; result: void };
  explorer_integration: { args: { enabled: boolean | null }; result: boolean };
  remember_history: {
    args: {
      folders: string[];
      comparison: RecentComparison | null;
    };
    result: Settings;
  };
  write_history: {
    args: {
      recentFolders: string[] | null;
      recentComparisons: RecentComparison[] | null;
    };
    result: Settings;
  };
  write_line_detail: {
    args: { lineDetail: { collapsed: boolean; height: number } };
    result: void;
  };
  validate_folder_rules: {
    args: { rules: FolderRules; options: FolderOptions };
    result: void;
  };
  parent_folder: { args: { path: string }; result: string };
  path_metadata: {
    args: { path: string };
    result: {
      bytes: number;
      modified: number | null;
      directory: boolean;
      readOnly: boolean;
    };
  };
  reveal_path: { args: { path: string }; result: void };
  open_with: { args: { path: string; application: string }; result: void };
  compare_text: {
    args: {
      left: string;
      right: string;
      jobId: string;
      options: CompareOptions;
      showMinor?: boolean;
      documents?: { left: string | null; right: string | null };
    };
    result: DiffSpan[];
  };
  search_text: {
    args: {
      text: string;
      query: string;
      matchCase: boolean;
      wholeWord: boolean;
      regex: boolean;
    };
    result: {
      start: number;
      end: number;
      sourceStart: number;
      sourceEnd: number;
    }[];
  };
  refine_text: { args: { left: string; right: string }; result: DiffSpan[] };
  open_document: {
    args: { path: string; encoding: string | null };
    result: DocumentView;
  };
  close_document: { args: { id: string }; result: void };
  document_changed: { args: { id: string }; result: boolean };
  save_document: {
    args: {
      id: string | null;
      text: string;
      destination: string | null;
      convertUtf8: boolean;
    };
    result: DocumentView;
  };
  scan_folders: {
    args: {
      left: string;
      right: string;
      options: FolderOptions;
      jobId: string;
      rules?: FolderRules;
    };
    result: FolderScan;
  };
  refresh_folder_paths: {
    args: { scanId: string; paths: string[]; jobId: string };
    result: FolderPatch;
  };
  preview_local_action: {
    args: { request: LocalActionRequest; jobId: string };
    result: LocalPreview;
  };
  compare_folder_selection: {
    args: {
      left: string;
      right: string;
      options: FolderOptions;
      rules: FolderRules;
      selected: string[];
      jobId: string;
    };
    result: FolderScan;
  };
  execute_local_action: {
    args: { id: string; jobId: string };
    result: {
      operation: LocalOperation;
      result: {
        status: "completed" | "failed" | "cancelled";
        message?: string;
      };
    }[];
  };
  normalize_folder_roots: {
    args: { left: string; right: string };
    result: { left: string; right: string };
  };
  relative_folder_path: {
    args: { left: string; right: string; path: string };
    result: string | null;
  };
  disk_space: {
    args: { path: string };
    result: { availableBytes: string; totalBytes: string };
  };
  preview_sync: {
    args: {
      scanId: string;
      mode: string;
      selected: FolderRowId[] | null;
      destination: "left" | "right";
      jobId?: string;
    };
    result: Preview;
  };
  execute_sync: { args: { id: string; jobId: string }; result: Outcome[] };
  cancel_job: { args: { jobId: string }; result: void };
  merge_text: {
    args: { base: string; left: string; right: string; gitSession: boolean };
    result: Block[];
  };
  read_settings: { args: undefined; result: Settings };
  write_settings: { args: { settings: Settings }; result: void };
  load_recoveries: { args: undefined; result: DraftRecovery[] };
  save_recoveries: {
    args: { recoveries: DraftRecovery[] };
    result: DraftRecovery[];
  };
  discard_recovery: {
    args: { id: string };
    result: DraftRecovery[];
  };
  set_draft_recovery: { args: { enabled: boolean }; result: Settings };
  launch_arguments: { args: undefined; result: string[] };
  open_git_output: { args: undefined; result: DocumentView | null };
  finish_git_merge: {
    args: {
      success: boolean;
      outputId: string;
      resolutions: (string | null)[];
    };
    result: void;
  };
}

export function native<C extends keyof Commands>(
  command: C,
  ...args: Commands[C]["args"] extends undefined ? [] : [Commands[C]["args"]]
): Promise<Commands[C]["result"]> {
  if (!isTauri())
    return Promise.reject(
      new Error("This operation requires the native desktop app."),
    );
  return invoke<Commands[C]["result"]>(command, args[0]);
}

export interface TextLine {
  content: string;
  full: string;
  start: number;
  end: number;
}
const liveComparisonMaxBytes = 256 * 1024;
const liveComparisonMaxLines = 5000;
const utf8Encoder = new TextEncoder();

export function textLines(text: string): TextLine[] {
  const lines: TextLine[] = [];
  const expression = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  for (const match of text.matchAll(expression)) {
    if (!match[0]) break;
    lines.push({
      content: match[1] ?? "",
      full: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return lines;
}

export function fitsLiveComparisonBounds(text: string): boolean {
  return (
    utf8Encoder.encode(text).length <= liveComparisonMaxBytes &&
    textLines(text).length <= liveComparisonMaxLines
  );
}

export function copyRange(
  source: string,
  target: string,
  sourceStart: number,
  sourceEnd: number,
  targetStart: number,
  targetEnd: number,
): string {
  const a = textLines(source);
  const b = textLines(target);
  const offset = (lines: TextLine[], index: number, text: string) =>
    lines[index]?.start ?? text.length;
  return (
    target.slice(0, offset(b, targetStart, target)) +
    source.slice(offset(a, sourceStart, source), offset(a, sourceEnd, source)) +
    target.slice(offset(b, targetEnd, target))
  );
}
