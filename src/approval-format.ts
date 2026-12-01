import os from "node:os";
import type {
  ApprovalDiffLine,
  ApprovalFileEntry,
  ApprovalFileOp,
  PendingApprovalItem
} from "./types.js";

export interface CompactedPath {
  raw: string;
  display: string;
  dir: string;
  base: string;
  outsideWorkspace: boolean;
}

export interface CompactPathOptions {
  worktreePath?: string | null;
  workspaceRoot?: string | null;
  homeDir?: string;
}

export function normalizePosixPath(input: string): string {
  const slashes = input.trim().replaceAll("\\", "/");
  if (!slashes) return "";
  const isUnc = slashes.startsWith("//");
  const collapsed = slashes.replace(/\/{2,}/g, "/");
  const stripped =
    collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
  return isUnc ? `/${stripped}` : stripped;
}

function splitDirBase(displayPath: string): { dir: string; base: string } {
  if (!displayPath || displayPath === "/") return { dir: "", base: displayPath };
  const idx = displayPath.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: displayPath };
  return {
    dir: displayPath.slice(0, idx + 1),
    base: displayPath.slice(idx + 1)
  };
}

function stripRootPrefix(normPath: string, normRoot: string): string | null {
  if (!normRoot) return null;
  if (normPath === normRoot) return ".";
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  if (normPath.startsWith(prefix)) {
    return normPath.slice(prefix.length);
  }
  return null;
}

function computeNearbyRelative(
  normPath: string,
  normRoot: string,
  normHome: string,
  maxUpLevels = 2
): string | null {
  if (!normPath.startsWith("/") || !normRoot.startsWith("/")) return null;
  const pathParts = normPath.split("/").filter(Boolean);
  const rootParts = normRoot.split("/").filter(Boolean);
  const homeParts = normHome.startsWith("/") ? normHome.split("/").filter(Boolean) : [];

  let common = 0;
  const minLen = Math.min(pathParts.length, rootParts.length);
  while (common < minLen && pathParts[common] === rootParts[common]) {
    common += 1;
  }

  // Require a meaningful shared ancestor (at least 2 segments, and never climbing above $HOME if inside $HOME).
  if (common < 2) return null;
  if (homeParts.length > 0) {
    const rootInsideHome =
      rootParts.length >= homeParts.length &&
      homeParts.every((seg, i) => rootParts[i] === seg);
    if (rootInsideHome && common < homeParts.length) return null;
  }

  const up = rootParts.length - common;
  if (up < 1 || up > maxUpLevels) return null;

  const down = pathParts.slice(common);
  if (down.length === 0) return null;
  return `${Array.from({ length: up }, () => "..").join("/")}/${down.join("/")}`;
}

/**
 * Compacts an absolute or relative file path relative to the thread's worktree or project root.
 * Sibling/nearby repos within 2 levels (e.g. `../persona/mcp_servers/airlock_bridge.py` from `ha`)
 * are kept relative with `outsideWorkspace: true` so out-of-root edits are immediately obvious.
 */
export function compactApprovalPath(
  rawPath: string,
  opts: CompactPathOptions = {}
): CompactedPath {
  const normPath = normalizePosixPath(rawPath);
  if (!normPath) {
    return { raw: rawPath, display: "", dir: "", base: "", outsideWorkspace: false };
  }

  // Already relative path
  if (!normPath.startsWith("/") && !/^[a-zA-Z]:\//.test(normPath)) {
    const clean = normPath.startsWith("./") ? normPath.slice(2) : normPath;
    const outside = clean === ".." || clean.startsWith("../");
    const { dir, base } = splitDirBase(clean);
    return { raw: rawPath, display: clean, dir, base, outsideWorkspace: outside };
  }

  const normWorktree = opts.worktreePath ? normalizePosixPath(opts.worktreePath) : "";
  const normWorkspace = opts.workspaceRoot ? normalizePosixPath(opts.workspaceRoot) : "";
  const normHome = normalizePosixPath(opts.homeDir ?? os.homedir());

  const fromWorktree = stripRootPrefix(normPath, normWorktree);
  if (fromWorktree !== null) {
    const { dir, base } = splitDirBase(fromWorktree);
    return { raw: rawPath, display: fromWorktree, dir, base, outsideWorkspace: false };
  }

  const fromWorkspace = stripRootPrefix(normPath, normWorkspace);
  if (fromWorkspace !== null) {
    const { dir, base } = splitDirBase(fromWorkspace);
    return { raw: rawPath, display: fromWorkspace, dir, base, outsideWorkspace: false };
  }

  const primaryRoot = normWorktree || normWorkspace;
  if (primaryRoot) {
    const nearby = computeNearbyRelative(normPath, primaryRoot, normHome, 2);
    if (nearby !== null) {
      const { dir, base } = splitDirBase(nearby);
      return { raw: rawPath, display: nearby, dir, base, outsideWorkspace: true };
    }
  }

  if (normHome) {
    const fromHome = stripRootPrefix(normPath, normHome);
    if (fromHome !== null) {
      const display = fromHome === "." ? "~" : `~/${fromHome}`;
      const { dir, base } = splitDirBase(display);
      return { raw: rawPath, display, dir, base, outsideWorkspace: Boolean(primaryRoot) };
    }
  }

  const { dir, base } = splitDirBase(normPath);
  return { raw: rawPath, display: normPath, dir, base, outsideWorkspace: Boolean(primaryRoot) };
}

export function middleTruncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  if (maxChars <= 4) return `${text.slice(0, maxChars - 1)}…`;
  const dotIdx = text.lastIndexOf(".");
  const ext = dotIdx > 0 && text.length - dotIdx <= 8 ? text.slice(dotIdx) : "";
  const keepEnd = Math.max(ext.length + 2, Math.floor((maxChars - 1) * 0.38));
  const keepStart = Math.max(1, maxChars - 1 - keepEnd);
  return `${text.slice(0, keepStart)}…${text.slice(text.length - keepEnd)}`;
}

/**
 * Fits `dir + base` inside `maxChars` without ever wrapping mid-filename.
 * Preserves `base` intact and progressively elides middle directory segments first.
 */
export function fitPathToBudget(
  dir: string,
  base: string,
  maxChars: number
): { dir: string; base: string } {
  const safeMax = Math.max(4, maxChars);
  if (dir.length + base.length <= safeMax) {
    return { dir, base };
  }

  if (base.length >= safeMax - 2) {
    return { dir: "", base: middleTruncate(base, safeMax) };
  }

  const dirBudget = safeMax - base.length;
  if (!dir || dirBudget < 2) {
    return { dir: "", base };
  }

  const hasLeadingSlash = dir.startsWith("/");
  const segs = dir.split("/").filter(Boolean);
  if (segs.length === 0) {
    return { dir: "", base };
  }

  // Try anchor + /…/ + trailing parent segments
  const anchor = hasLeadingSlash ? `/${segs[0]}` : segs[0]!;
  if (segs.length >= 2) {
    for (let tailCount = segs.length - 1; tailCount >= 1; tailCount -= 1) {
      const tail = segs.slice(segs.length - tailCount).join("/");
      const candidate = `${anchor}/…/${tail}/`;
      if (candidate.length <= dirBudget) {
        return { dir: candidate, base };
      }
    }
    const anchorEllipsis = `${anchor}/…/`;
    if (anchorEllipsis.length <= dirBudget) {
      return { dir: anchorEllipsis, base };
    }
  }

  // Try …/ + trailing parent segments
  for (let tailCount = segs.length; tailCount >= 1; tailCount -= 1) {
    const tail = segs.slice(segs.length - tailCount).join("/");
    const candidate = `…/${tail}/`;
    if (candidate.length <= dirBudget) {
      return { dir: candidate, base };
    }
  }

  if (dirBudget >= 2) {
    return { dir: "…/", base };
  }
  return { dir: "", base };
}

export function formatEntryPathForWidth(
  entry: ApprovalFileEntry,
  opts: CompactPathOptions,
  maxChars: number
): { dir: string; base: string; outsideWorkspace: boolean } {
  const target = compactApprovalPath(entry.path, opts);
  if (!entry.oldPath) {
    const fitted = fitPathToBudget(target.dir, target.base, maxChars);
    return { ...fitted, outsideWorkspace: target.outsideWorkspace };
  }

  const oldComp = compactApprovalPath(entry.oldPath, opts);
  const outside = target.outsideWorkspace || oldComp.outsideWorkspace;
  if (oldComp.dir === target.dir) {
    const renameBase = `${oldComp.base} → ${target.base}`;
    const fitted = fitPathToBudget(target.dir, renameBase, maxChars);
    return { ...fitted, outsideWorkspace: outside };
  }

  const arrow = " → ";
  const full = `${oldComp.display}${arrow}${target.display}`;
  if (full.length <= maxChars) {
    return { dir: `${oldComp.display}${arrow}${target.dir}`, base: target.base, outsideWorkspace: outside };
  }

  const halfBudget = Math.max(6, Math.floor((maxChars - arrow.length) / 2));
  const left = fitPathToBudget(oldComp.dir, oldComp.base, halfBudget);
  const rightBudget = Math.max(6, maxChars - arrow.length - (left.dir.length + left.base.length));
  const right = fitPathToBudget(target.dir, target.base, rightBudget);
  return {
    dir: `${left.dir}${left.base}${arrow}${right.dir}`,
    base: right.base,
    outsideWorkspace: outside
  };
}

export function normalizeFileChangeOp(rawOp?: string, hasOldPath?: boolean): ApprovalFileOp {
  if (hasOldPath) return "rename";
  const op = (rawOp ?? "").trim().toLowerCase();
  if (op === "add" || op === "create" || op === "created" || op === "new" || op === "write") {
    return "add";
  }
  if (op === "delete" || op === "deleted" || op === "remove" || op === "removed") {
    return "delete";
  }
  if (op === "rename" || op === "renamed" || op === "move" || op === "moved") {
    return "rename";
  }
  if (op === "update" || op === "updated" || op === "modify" || op === "modified") {
    return "update";
  }
  return "edit";
}

function looksLikePathToken(candidate: string): boolean {
  const s = candidate.trim();
  if (!s) return false;
  if (s.includes("/") || s.includes("\\")) return true;
  if (!/\s/.test(s) && /\.[a-zA-Z0-9_-]{1,10}$/.test(s)) return true;
  if (/^(Makefile|Dockerfile|Justfile|Procfile|README|LICENSE|Cargo\.toml|package\.json)$/i.test(s)) {
    return true;
  }
  return false;
}

/**
 * Parses Codex's structured file-change approval prompt lines:
 *   add path/to/file.ts
 *   update old/a.ts -> new/b.ts
 *   delete path/to/gone.ts
 *   +4 more
 * Returns null if the prompt is free-text reasoning rather than a file list.
 */
export function parseCodexFileChangePrompt(prompt?: string | null): {
  files: ApprovalFileEntry[];
  overflowCount: number;
} | null {
  if (!prompt) return null;
  const lines = prompt
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const files: ApprovalFileEntry[] = [];
  let overflowCount = 0;

  for (const line of lines) {
    const moreMatch = /^\+(\d+)\s+more$/i.exec(line);
    if (moreMatch) {
      overflowCount += Number(moreMatch[1]) || 0;
      continue;
    }

    const opMatch = /^(add|update|delete|create|modify|remove|rename)\s+(.+)$/i.exec(line);
    if (!opMatch) return null;
    const rawOp = opMatch[1]!;
    const rest = opMatch[2]!.trim();

    const arrowIdx = rest.indexOf(" -> ");
    if (arrowIdx > 0) {
      const oldPath = rest.slice(0, arrowIdx).trim();
      const newPath = rest.slice(arrowIdx + 4).trim();
      if (!looksLikePathToken(oldPath) || !looksLikePathToken(newPath)) return null;
      files.push({
        op: "rename",
        oldPath,
        path: newPath
      });
    } else {
      if (!looksLikePathToken(rest)) return null;
      files.push({
        op: normalizeFileChangeOp(rawOp, false),
        path: rest
      });
    }
  }

  return files.length > 0 ? { files, overflowCount } : null;
}

const GENERIC_FILE_CHANGE_SUMMARIES = new Set([
  "changed files",
  "changed file",
  "file change",
  "file changes",
  "file edit",
  "edited file",
  "wrote file",
  "edit",
  "write",
  "multiedit",
  "notebookedit"
]);

export function isGenericFileChangeSummary(text?: string | null): boolean {
  if (!text) return true;
  return GENERIC_FILE_CHANGE_SUMMARIES.has(text.trim().toLowerCase());
}

export interface ParsedDiffResult {
  additions: number;
  deletions: number;
  perFile: Map<string, { additions: number; deletions: number }>;
  previewLines: ApprovalDiffLine[];
}

function stripDiffPrefix(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^"(.*)"$/, "$1");
  if (trimmed === "/dev/null") return "";
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

function dedentPreviewLines(lines: ApprovalDiffLine[]): ApprovalDiffLine[] {
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.kind === "hunk") continue;
    if (line.text.trim().length === 0) continue;
    const match = /^([ \t]*)/.exec(line.text);
    const expanded = (match?.[1] ?? "").replace(/\t/g, "  ").length;
    if (expanded < minIndent) minIndent = expanded;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) {
    return lines.map((l) => ({ ...l, text: l.text.replace(/\t/g, "  ") }));
  }
  const strip = Math.min(minIndent, 24);
  return lines.map((l) => {
    if (l.kind === "hunk") return l;
    const expanded = l.text.replace(/\t/g, "  ");
    return { ...l, text: expanded.slice(Math.min(strip, expanded.length)) };
  });
}

function compactHunkHeader(rawHunk: string): string {
  const match = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(rawHunk);
  if (!match) return rawHunk.trim();
  const newStart = match[2]!;
  const fnHint = match[3]?.trim();
  return fnHint ? `@@ L${newStart} · ${fnHint}` : `@@ L${newStart} @@`;
}

/**
 * Parses unified diff text into total + per-file +/- counts and compact preview lines.
 */
export function parseUnifiedDiff(diffStr: string, maxPreviewLines = 48): ParsedDiffResult {
  const rawLines = diffStr.replace(/\r\n/g, "\n").split("\n");
  let additions = 0;
  let deletions = 0;
  const perFile = new Map<string, { additions: number; deletions: number }>();
  let currentFile = "";
  const preview: ApprovalDiffLine[] = [];
  let sawChangeInHunk = false;
  let pendingContext: string | null = null;

  const bumpFile = (kind: "add" | "del"): void => {
    if (!currentFile) return;
    const entry = perFile.get(currentFile) ?? { additions: 0, deletions: 0 };
    if (kind === "add") entry.additions += 1;
    else entry.deletions += 1;
    perFile.set(currentFile, entry);
  };

  for (const raw of rawLines) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?)\s+b\/(.+)$/.exec(raw);
      if (m?.[2]) currentFile = normalizePosixPath(m[2]);
      pendingContext = null;
      sawChangeInHunk = false;
      continue;
    }
    if (raw.startsWith("index ") || raw.startsWith("new file mode") || raw.startsWith("deleted file mode")) {
      continue;
    }
    if (raw.startsWith("--- ")) {
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const nextFile = normalizePosixPath(stripDiffPrefix(raw.slice(4)));
      if (nextFile) currentFile = nextFile;
      continue;
    }
    if (raw.startsWith("\\ No newline")) {
      continue;
    }
    if (raw.startsWith("@@")) {
      pendingContext = null;
      sawChangeInHunk = false;
      if (preview.length < maxPreviewLines && preview.length > 0) {
        preview.push({ kind: "hunk", text: compactHunkHeader(raw) });
      }
      continue;
    }
    if (raw.startsWith("+")) {
      additions += 1;
      bumpFile("add");
      if (preview.length < maxPreviewLines) {
        if (pendingContext !== null && preview.length + 1 < maxPreviewLines) {
          preview.push({ kind: "ctx", text: pendingContext });
        }
        pendingContext = null;
        preview.push({ kind: "add", text: raw.slice(1) });
      }
      sawChangeInHunk = true;
      continue;
    }
    if (raw.startsWith("-")) {
      deletions += 1;
      bumpFile("del");
      if (preview.length < maxPreviewLines) {
        if (pendingContext !== null && preview.length + 1 < maxPreviewLines) {
          preview.push({ kind: "ctx", text: pendingContext });
        }
        pendingContext = null;
        preview.push({ kind: "del", text: raw.slice(1) });
      }
      sawChangeInHunk = true;
      continue;
    }
    if (raw.startsWith(" ")) {
      const ctxText = raw.slice(1);
      if (sawChangeInHunk && preview.length < maxPreviewLines && ctxText.trim().length > 0) {
        preview.push({ kind: "ctx", text: ctxText });
        sawChangeInHunk = false;
        pendingContext = null;
      } else if (ctxText.trim().length > 0) {
        pendingContext = ctxText;
      }
    }
  }

  return {
    additions,
    deletions,
    perFile,
    previewLines: dedentPreviewLines(preview)
  };
}

function splitLinesForDiff(text: string): string[] {
  if (text.length === 0) return [];
  const norm = text.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Computes line additions, deletions, and preview lines from `oldStr` and `newStr`.
 */
export function computeOldNewDiff(
  oldStr?: string,
  newStr?: string,
  maxPreviewLines = 48
): { additions: number; deletions: number; previewLines: ApprovalDiffLine[] } | null {
  if (oldStr === undefined && newStr === undefined) return null;
  const oldLines = splitLinesForDiff(oldStr ?? "");
  const newLines = splitLinesForDiff(newStr ?? "");

  // Trim common prefix and suffix
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const a = oldLines.slice(start, oldEnd);
  const b = newLines.slice(start, newEnd);
  const preview: ApprovalDiffLine[] = [];

  if (start > 0 && oldLines[start - 1]?.trim()) {
    preview.push({ kind: "ctx", text: oldLines[start - 1]! });
  }

  // Exact LCS for bounded diffs
  if (a.length * b.length <= 40_000) {
    const m = a.length;
    const n = b.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const cols = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i * cols + j] =
          a[i] === b[j]
            ? dp[(i + 1) * cols + (j + 1)]! + 1
            : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + (j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    let additions = 0;
    let deletions = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        if (preview.length < maxPreviewLines && a[i]!.trim().length > 0) {
          preview.push({ kind: "ctx", text: a[i]! });
        }
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        deletions += 1;
        if (preview.length < maxPreviewLines) preview.push({ kind: "del", text: a[i]! });
        i += 1;
      } else {
        additions += 1;
        if (preview.length < maxPreviewLines) preview.push({ kind: "add", text: b[j]! });
        j += 1;
      }
    }
    while (i < m) {
      deletions += 1;
      if (preview.length < maxPreviewLines) preview.push({ kind: "del", text: a[i]! });
      i += 1;
    }
    while (j < n) {
      additions += 1;
      if (preview.length < maxPreviewLines) preview.push({ kind: "add", text: b[j]! });
      j += 1;
    }
    return {
      additions,
      deletions,
      previewLines: dedentPreviewLines(preview)
    };
  }

  // Fallback for very large changed blocks
  const additions = b.length;
  const deletions = a.length;
  for (const line of a) {
    if (preview.length >= maxPreviewLines) break;
    preview.push({ kind: "del", text: line });
  }
  for (const line of b) {
    if (preview.length >= maxPreviewLines) break;
    preview.push({ kind: "add", text: line });
  }
  return {
    additions,
    deletions,
    previewLines: dedentPreviewLines(preview)
  };
}

/**
 * Shell-aware line wrapping for commands, file reads, and permission prompts.
 * Breaks cleanly at shell operators (&&, ||, |, ;), spaces, and path/flag delimiters
 * instead of splitting mid-word or mid-flag.
 */
export function wrapShellCommand(text: string, maxChars: number): string[] {
  const safeMax = Math.max(12, maxChars);
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];

  for (const raw of rawLines) {
    const trimmed = raw.trimEnd();
    if (trimmed.length === 0) continue;
    let remaining = trimmed;

    while (remaining.length > safeMax) {
      const minPreferred = Math.floor(safeMax * 0.42);
      let splitAt = -1;

      // 1. Prefer breaking right BEFORE a shell operator (keep operator at start of next line)
      for (const op of [" && ", " || ", " | ", "; "]) {
        const idx = remaining.lastIndexOf(op, safeMax - 1);
        if (idx >= minPreferred && idx > splitAt) {
          splitAt = op === "; " ? idx + 1 : idx;
        }
      }

      // 2. Otherwise break on the last space
      if (splitAt < minPreferred) {
        const spaceIdx = remaining.lastIndexOf(" ", safeMax);
        if (spaceIdx >= minPreferred) {
          splitAt = spaceIdx;
        }
      }

      // 3. For long unspaced tokens (paths, URLs, --flag=value), break cleanly AFTER /, =, ,, :
      if (splitAt < minPreferred) {
        let bestDelim = -1;
        for (const ch of ["/", "=", ",", ":"]) {
          const idx = remaining.lastIndexOf(ch, safeMax - 1);
          if (idx >= minPreferred && idx + 1 > bestDelim) {
            bestDelim = idx + 1;
          }
        }
        if (bestDelim >= minPreferred) {
          splitAt = bestDelim;
        }
      }

      // 4. Hard cut only as absolute last resort
      if (splitAt <= 0 || splitAt > safeMax) {
        splitAt = safeMax;
      }

      out.push(remaining.slice(0, splitAt).trimEnd());
      remaining = remaining.slice(splitAt).trimStart();
    }

    if (remaining.length > 0) out.push(remaining);
  }

  return out.length > 0 ? out : [""];
}

export const COMMAND_BOX_COLS = 94;
export const COMMAND_VISIBLE_LINES = 4;
export const SINGLE_DIFF_VISIBLE_LINES = 3;
export const FILE_LIST_SINGLE_COL_ROWS = 4;
export const FILE_LIST_GRID_ROWS = 4;
export const FILE_LIST_GRID_COLS = 2;

export function getApprovalMaxScroll(item: PendingApprovalItem | null): number {
  if (!item) return 0;

  if (item.requestKind === "file-change" && item.files && item.files.length > 0) {
    if (item.files.length === 1 && !item.filesOverflowCount) {
      const diffCount = item.diffPreviewLines?.length ?? 0;
      return Math.max(0, diffCount - SINGLE_DIFF_VISIBLE_LINES);
    }
    const totalEntries = item.files.length + (item.filesOverflowCount && item.filesOverflowCount > 0 ? 1 : 0);
    if (totalEntries <= FILE_LIST_SINGLE_COL_ROWS) {
      return 0;
    }
    const totalRows = Math.ceil(totalEntries / FILE_LIST_GRID_COLS);
    return Math.max(0, totalRows - FILE_LIST_GRID_ROWS);
  }

  const commandPrefix =
    item.requestKind === "command"
      ? "$ "
      : item.requestKind === "file-change"
        ? "✎ "
        : item.requestKind === "file-read"
          ? "◉ "
          : "▸ ";
  const rawDetail = item.prompt?.trim()
    ? `${commandPrefix}${item.prompt.trim()}`
    : "";
  if (!rawDetail) return 0;
  const lines = wrapShellCommand(rawDetail, COMMAND_BOX_COLS);
  return Math.max(0, lines.length - COMMAND_VISIBLE_LINES);
}
