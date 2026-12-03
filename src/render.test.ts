import assert from "node:assert/strict";
import test from "node:test";
import {
  compactApprovalPath,
  computeOldNewDiff,
  fitPathToBudget,
  formatEntryPathForWidth,
  isGenericFileChangeSummary,
  parseCodexFileChangePrompt,
  parseUnifiedDiff,
  wrapShellCommand
} from "./approval-format.js";
import {
  escXml,
  renderApprovalPanoramicFrame,
  renderApproveKey,
  renderFleetAttentionKey,
  renderFullPanoramicSvg,
  renderModeEffortDialCanvas,
  renderModelDialCanvas,
  renderQuestionPanoramicFrame,
  renderThreadDialCanvas,
  renderUsageDialCanvas,
  wrapLines
} from "./render.js";
import type { PendingApprovalItem, PendingQuestionItem, ThreadShell } from "./types.js";

const sampleThread: ThreadShell = {
  id: "t-1",
  projectId: "p-1",
  title: "Fix <auth> & Stream Deck",
  providerInstanceId: "claudeAgent",
  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-8" },
  runtimeMode: "auto",
  interactionMode: "plan",
  branch: "feat/deck",
  worktreePath: null,
  pullRequests: [{ number: 42, url: "https://github.com/org/repo/pull/42", state: "open" }],
  latestRunId: "r-1",
  activeRunId: "r-1",
  status: "running",
  pendingRuntimeRequest: {
    id: "req-1",
    kind: "command",
    createdAt: "2026-11-20T01:00:00Z"
  },
  itemCount: 5,
  createdAt: "2026-11-20T00:00:00Z",
  updatedAt: "2026-11-20T01:00:00Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null
};

test("escXml escapes special XML entities", () => {
  assert.equal(escXml(`A & B <C> "D"`), "A &amp; B &lt;C&gt; &quot;D&quot;");
});

test("wrapLines splits cleanly within line bounds", () => {
  const lines = wrapLines("Refactor authentication middleware for edge runtime", 14, 3);
  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.ok(line.length <= 14);
  }
});

test("SVG renderers emit valid escaped SVG for keys and dials", () => {
  const fleet = renderFleetAttentionKey(
    { approvals: 1, questions: 0, failed: 0, running: 3, waiting: 0, active: 5, total: 10 },
    true
  );
  assert.match(fleet, /^<svg /);
  assert.match(fleet, /1 NEED YOU/);

  const approve = renderApproveKey(sampleThread, sampleThread);
  assert.match(approve, /APPROVE/);
  assert.match(approve, /SHELL CMD/);

  const dialThread = renderThreadDialCanvas(sampleThread, "lab", "active", 0, 5, true);
  assert.match(dialThread, /Fix &lt;auth&gt; &amp; Stream Deck/);
  assert.match(dialThread, /PR #42/);

  const dialModel = renderModelDialCanvas(sampleThread, [], -1, null);
  assert.match(dialModel, /^<svg /);

  const dialMode = renderModeEffortDialCanvas(sampleThread, null);
  assert.match(dialMode, /PLAN MODE/);
  assert.match(dialMode, /MODE: AUTO/);

  const dialUsage = renderUsageDialCanvas(
    {
      id: "claudeAgent",
      label: "Claude",
      driver: "claudeAgent",
      accentColor: "#E07A5F",
      sessionWindow: { id: "s", kind: "session", label: "5h", usedPercent: 31 },
      weeklyWindow: { id: "w", kind: "weekly", label: "7d", usedPercent: 72 }
    },
    0,
    3,
    true
  );
  assert.match(dialUsage, /31%/);
  assert.match(dialUsage, /72%/);
});

test("compactApprovalPath strips worktree/workspace roots, detects siblings, and avoids partial prefix bugs", () => {
  const opts = {
    worktreePath: "/Users/dev/projects/app/.worktrees/feat",
    workspaceRoot: "/Users/dev/projects/app",
    homeDir: "/Users/dev"
  };

  const inWorktree = compactApprovalPath("/Users/dev/projects/app/.worktrees/feat/src/bridge.py", opts);
  assert.equal(inWorktree.display, "src/bridge.py");
  assert.equal(inWorktree.dir, "src/");
  assert.equal(inWorktree.base, "bridge.py");
  assert.equal(inWorktree.outsideWorkspace, false);

  const inRoot = compactApprovalPath("/Users/dev/projects/app/config/automations.yaml", {
    workspaceRoot: "/Users/dev/projects/app",
    homeDir: "/Users/dev"
  });
  assert.equal(inRoot.display, "config/automations.yaml");
  assert.equal(inRoot.outsideWorkspace, false);

  const sibling = compactApprovalPath("/Users/dev/projects/tools/mcp_servers/bridge.py", {
    workspaceRoot: "/Users/dev/projects/app",
    homeDir: "/Users/dev"
  });
  assert.equal(sibling.display, "../tools/mcp_servers/bridge.py");
  assert.equal(sibling.dir, "../tools/mcp_servers/");
  assert.equal(sibling.base, "bridge.py");
  assert.equal(sibling.outsideWorkspace, true);

  // Partial directory name prefix (/app vs /app-tools) must NOT be treated as inside /app
  const partialPrefix = compactApprovalPath("/Users/dev/projects/app-tools/cli.ts", {
    workspaceRoot: "/Users/dev/projects/app",
    homeDir: "/Users/dev"
  });
  assert.equal(partialPrefix.display, "../app-tools/cli.ts");
  assert.equal(partialPrefix.outsideWorkspace, true);

  // Farther than 2 levels up inside $HOME falls back to ~/...
  const farInHome = compactApprovalPath("/Users/dev/Desktop/notes.md", {
    workspaceRoot: "/Users/dev/Documents/projects/work/app",
    homeDir: "/Users/dev"
  });
  assert.equal(farInHome.display, "~/Desktop/notes.md");
  assert.equal(farInHome.outsideWorkspace, true);
});

test("fitPathToBudget and formatEntryPathForWidth elide middle dirs and simplify same-dir renames", () => {
  const fitted = fitPathToBudget("packages/server/src/auth/internal/", "session-store.ts", 34);
  assert.equal(fitted.base, "session-store.ts");
  assert.ok(fitted.dir.includes("…/"), `expected elided dir, got ${fitted.dir}`);
  assert.ok(fitted.dir.length + fitted.base.length <= 34);

  const sameDirRename = formatEntryPathForWidth(
    {
      op: "rename",
      oldPath: "/repo/src/old.ts",
      path: "/repo/src/new.ts"
    },
    { workspaceRoot: "/repo", homeDir: "/Users/dev" },
    40
  );
  assert.equal(sameDirRename.dir, "src/");
  assert.equal(sameDirRename.base, "old.ts → new.ts");
  assert.equal(sameDirRename.outsideWorkspace, false);
});

test("parseCodexFileChangePrompt parses structured lists, renames, overflow, and rejects prose", () => {
  const parsed = parseCodexFileChangePrompt(
    [
      "add src/new.ts",
      "update src/old.ts -> src/renamed.ts",
      "delete src/unused.ts",
      "+4 more"
    ].join("\n")
  );
  assert.ok(parsed);
  assert.equal(parsed.files.length, 3);
  assert.equal(parsed.files[0]!.op, "add");
  assert.equal(parsed.files[1]!.op, "rename");
  assert.equal(parsed.files[1]!.oldPath, "src/old.ts");
  assert.equal(parsed.files[1]!.path, "src/renamed.ts");
  assert.equal(parsed.files[2]!.op, "delete");
  assert.equal(parsed.overflowCount, 4);

  assert.equal(parseCodexFileChangePrompt("Update the auth middleware to support scoped tokens"), null);
  assert.equal(isGenericFileChangeSummary("Changed files"), true);
  assert.equal(isGenericFileChangeSummary("Update bridge timeout handling"), false);
});

test("parseUnifiedDiff and computeOldNewDiff extract stats and dedented preview lines", () => {
  const multiDiff = parseUnifiedDiff(`diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@ function run() {
     const a = 1;
-    const b = 2;
+    const b = 3;
+    const c = 4;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,1 @@
-export const oldFlag = true;
 export const ok = true;
`);
  assert.equal(multiDiff.additions, 2);
  assert.equal(multiDiff.deletions, 2);
  assert.deepEqual(multiDiff.perFile.get("src/a.ts"), { additions: 2, deletions: 1 });
  assert.deepEqual(multiDiff.perFile.get("src/b.ts"), { additions: 0, deletions: 1 });

  const indentedDiff = parseUnifiedDiff(`diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@ function run() {
     const a = 1;
-    const b = 2;
+    const b = 3;
+      const c = 4;
`);
  assert.ok(indentedDiff.previewLines.some((l) => l.kind === "del" && l.text === "const b = 2;"));
  assert.ok(indentedDiff.previewLines.some((l) => l.kind === "add" && l.text === "  const c = 4;"));

  const oldNew = computeOldNewDiff(
    "    function hi() {\n      return 1;\n    }\n",
    "    function hi() {\n      const x = 2;\n      return x;\n    }\n"
  );
  assert.ok(oldNew);
  assert.equal(oldNew.additions, 2);
  assert.equal(oldNew.deletions, 1);
  assert.equal(oldNew.previewLines.find((l) => l.kind === "del")?.text, "  return 1;");
});

test("wrapShellCommand breaks cleanly on operators, spaces, and path/flag delimiters", () => {
  const cmd =
    "$ npm run typecheck:strict && npm run test:unit -- --reporter=spec | tee /Users/dev/projects/t3-deck/out.log";
  const lines = wrapShellCommand(cmd, 48);
  assert.ok(lines.length >= 3);
  for (const line of lines) {
    assert.ok(line.length <= 48, `line exceeded 48 chars: ${line}`);
  }
  assert.ok(lines.some((l) => l.startsWith("&& ") || l.startsWith("| ")));

  const longUrl = wrapShellCommand(
    "curl https://example.com/api/v2/projects/t3-deck/deployments/latest?include=logs,metrics",
    36
  );
  assert.ok(longUrl.length >= 3);
  assert.ok(longUrl[0]!.endsWith("/") || longUrl[0]!.endsWith("=") || longUrl[0]!.endsWith(","));
});

test("renderApprovalPanoramicFrame renders adaptive layouts for single file, diff, 3-file list, 10-file grid, and shell command", () => {
  const baseApproval: PendingApprovalItem = {
    threadId: "t-1",
    requestId: "r-1",
    requestKind: "file-change",
    createdAt: "2026-12-01T14:00:00Z",
    threadTitle: "Bridge MCP tools",
    projectName: "app",
    workspaceRoot: "/Users/dev/projects/app",
    branch: "feat/bridge",
    responseCapability: "live",
    dangerous: false,
    detailsLoaded: true
  };

  // 1. Single file without diff preview (outside workspace root)
  const singleNoDiff = renderApprovalPanoramicFrame(
    {
      ...baseApproval,
      files: [{ op: "edit", path: "/Users/dev/projects/tools/mcp_servers/bridge.py" }]
    },
    0,
    1
  );
  const svg1 = renderFullPanoramicSvg(singleNoDiff);
  assert.ok(svg1.includes("bridge.py"));
  assert.ok(svg1.includes("tools/mcp_servers/"));
  assert.ok(svg1.includes("OUTSIDE ROOT"));
  assert.ok(!svg1.includes("Changed files"));

  // 2. Single file WITH diff preview
  const diff = parseUnifiedDiff(
    "diff --git a/src/store.ts b/src/store.ts\n--- a/src/store.ts\n+++ b/src/store.ts\n@@ -1,3 +1,5 @@\n a\n-oldLine\n+newLine1\n+newLine2\n+newLine3\n+newLine4\n"
  );
  const singleWithDiff = renderApprovalPanoramicFrame(
    {
      ...baseApproval,
      files: [{ op: "update", path: "/Users/dev/projects/app/src/store.ts", additions: 4, deletions: 1 }],
      diffAdditions: 4,
      diffDeletions: 1,
      diffPreviewLines: diff.previewLines
    },
    0,
    2,
    0
  );
  assert.ok(singleWithDiff.inner.includes("store.ts"));
  assert.ok(singleWithDiff.inner.includes("+4"));
  assert.ok(singleWithDiff.inner.includes("-1"));
  assert.ok(singleWithDiff.inner.includes("oldLine"));
  assert.ok(singleWithDiff.inner.includes("DIAL 2: SCROLL"));

  // 3. 3-file list (1-column, rename + per-file stats)
  const threeFiles = renderApprovalPanoramicFrame(
    {
      ...baseApproval,
      files: [
        { op: "add", path: "/Users/dev/projects/app/src/a.ts", additions: 20, deletions: 0 },
        {
          op: "rename",
          oldPath: "/Users/dev/projects/app/src/old.ts",
          path: "/Users/dev/projects/app/src/new.ts",
          additions: 5,
          deletions: 2
        },
        { op: "delete", path: "/Users/dev/projects/app/src/gone.ts", additions: 0, deletions: 12 }
      ],
      diffAdditions: 25,
      diffDeletions: 14
    },
    1,
    3
  );
  assert.ok(threeFiles.inner.includes("old.ts → new.ts"));
  assert.ok(threeFiles.inner.includes("+20"));
  assert.ok(threeFiles.inner.includes("-12"));
  assert.ok(!threeFiles.inner.includes("DIAL 2: SCROLL"));

  // 4. 10-file 2-column grid + overflow cell, including scrolling to end
  const tenFileItem: PendingApprovalItem = {
    ...baseApproval,
    files: Array.from({ length: 10 }, (_, i) => ({
      op: i % 2 === 0 ? ("update" as const) : ("add" as const),
      path: `/Users/dev/projects/app/src/mod-${i}.ts`
    })),
    filesOverflowCount: 3
  };
  const gridTop = renderApprovalPanoramicFrame(tenFileItem, 0, 1, 0);
  assert.ok(gridTop.inner.includes("mod-0.ts"));
  assert.ok(gridTop.inner.includes("mod-7.ts"));
  assert.ok(!gridTop.inner.includes("mod-9.ts"));
  assert.ok(gridTop.inner.includes("1-8/13"));

  const gridBottom = renderApprovalPanoramicFrame(tenFileItem, 0, 1, 99);
  assert.ok(gridBottom.inner.includes("mod-9.ts"));
  assert.ok(gridBottom.inner.includes("+3 more in T3"));

  // 5. Long shell command (4 lines + scroll + valid XML escaping)
  const longCmdItem: PendingApprovalItem = {
    ...baseApproval,
    requestKind: "command",
    prompt:
      "echo 'one & two' && " +
      Array.from({ length: 12 }, (_, i) => `npm run step-${i} -- --flag=val-${i}`).join(" && ")
  };
  const cmdTop = renderApprovalPanoramicFrame(longCmdItem, 0, 1, 0);
  const cmdSvg = renderFullPanoramicSvg(cmdTop);
  assert.ok(cmdSvg.includes("one &amp; two"));
  assert.ok(cmdSvg.includes("DIAL 2: SCROLL"));
  assert.ok(!/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(cmdSvg));
  const cmdEnd = renderApprovalPanoramicFrame(longCmdItem, 0, 1, 99);
  assert.ok(cmdEnd.inner.includes("step-11"));
});

test("renderQuestionPanoramicFrame and renderApproveKey render secret inputs and free-text questions cleanly", () => {
  const secretThread: ThreadShell = {
    ...sampleThread,
    status: "waiting_input",
    pendingRuntimeRequest: {
      id: "turn-item:secret-request:sec-42",
      kind: "user_input",
      createdAt: "2026-12-02T16:51:04Z"
    }
  };
  const secretKeySvg = renderApproveKey(secretThread, secretThread);
  assert.ok(secretKeySvg.includes("SECRET REQ"));
  assert.ok(secretKeySvg.includes("SECRET"));

  const secretItem: PendingQuestionItem = {
    threadId: "t-sec",
    requestId: "turn-item:secret-request:sec-42",
    createdAt: "2026-12-02T16:51:04Z",
    threadTitle: "Nightly Backup Sync & Storage Audit",
    projectName: "infra",
    inputKind: "secret",
    secretLabel: "Remote host sudo password",
    secretReason: "Read backup task status on remote host; the earlier one-use secret file has expired.",
    secretDelivery: "file",
    questions: [],
    dismissible: false,
    detailsLoaded: true
  };
  const secretFrame = renderQuestionPanoramicFrame(secretItem, 0, 0, [], 0, 1);
  const secretSvg = renderFullPanoramicSvg(secretFrame);
  assert.ok(secretFrame.leftInner?.includes("SECRET INPUT"));
  assert.ok(secretFrame.rightInner?.includes("SECRET · FILE"));
  assert.ok(secretSvg.includes("Remote host sudo password"));
  assert.ok(secretSvg.includes("OPEN IN T3"));
  assert.ok(!secretSvg.includes("Loading question"));
  assert.ok(!/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(secretSvg));

  const freeTextItem: PendingQuestionItem = {
    threadId: "t-free",
    requestId: "req-free-1",
    createdAt: "2026-12-02T16:52:00Z",
    threadTitle: "Deploy staging",
    projectName: "infra",
    inputKind: "question",
    questions: [{ id: "q1", header: "Release Notes", question: "Provide the release note summary", options: [] }],
    dismissible: true,
    detailsLoaded: true
  };
  const freeFrame = renderQuestionPanoramicFrame(freeTextItem, 0, 0, [], 0, 1);
  const freeSvg = renderFullPanoramicSvg(freeFrame);
  assert.ok(freeSvg.includes("Free-text input required in T3 Code Desktop"));
  assert.ok(freeSvg.includes("OPEN IN T3"));
  assert.ok(!freeSvg.includes("TAP OPTION ON STRIP"));
});
