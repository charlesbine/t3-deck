import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyApprovalDanger,
  classifyThread,
  formatResetCountdown,
  resolveReasoningValue,
  T3Store
} from "./store.js";
import {
  geometryFromDevice,
  handleOverlayDialRotate,
  handleOverlayDialTapOrPress,
  handleOverlayKeyPress,
  itemIndexForSlot,
  overlayKeyNeedsLongPress,
  renderCompleteDeckSvgs,
  renderOverlayDialSvg,
  renderOverlayKeySvg,
  usesVirtualTopBanner,
  type SurfaceDispatchCallbacks
} from "./surface.js";
import {
  renderApprovalPanoramicFrame,
  renderThreadDialCanvas,
  renderUsageDialCanvas,
  renderVoiceDialCanvas,
  renderVoiceKey
} from "./render.js";
import { T3Client } from "./t3-client.js";
import type { ServerProvider, ThreadShell } from "./types.js";
import {
  defaultSpeechOptions,
  encodeSpeechPcmRequest,
  sanitizeFloat32Pcm
} from "./voice.js";

function makeThread(overrides: Partial<ThreadShell> = {}): ThreadShell {
  return {
    id: overrides.id ?? "t-1",
    projectId: overrides.projectId ?? "p-1",
    title: overrides.title ?? "Test Thread",
    providerInstanceId: overrides.providerInstanceId ?? "claudeAgent",
    modelSelection: overrides.modelSelection ?? {
      instanceId: "claudeAgent",
      model: "claude-opus-4-8"
    },
    runtimeMode: overrides.runtimeMode ?? "auto",
    interactionMode: overrides.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
    latestRunId: "run-1",
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    itemCount: 10,
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T01:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides
  };
}

test("priority sorting places approvals > questions > recent visits, and attention sorts by severity", () => {
  const store = new T3Store();
  store.applyShellSnapshot(
    [{ id: "p-1", title: "lab", workspaceRoot: "/tmp/lab" }],
    [
      makeThread({
        id: "t-done",
        status: "completed",
        updatedAt: "2026-11-20T05:00:00Z",
        lastVisitedAt: "2026-11-20T05:00:00Z"
      }),
      makeThread({
        id: "t-run",
        status: "running",
        activeRunId: "r-2",
        updatedAt: "2026-11-20T02:00:00Z",
        lastVisitedAt: "2026-11-20T04:00:00Z"
      }),
      makeThread({
        id: "t-fail",
        status: "failed",
        updatedAt: "2026-11-20T01:00:00Z",
        lastVisitedAt: "2026-11-20T01:00:00Z"
      }),
      makeThread({
        id: "t-ask",
        status: "waiting",
        pendingRuntimeRequest: { id: "req-q", kind: "user_input", createdAt: "2026-11-20T00:10:00Z" }
      }),
      makeThread({
        id: "t-app",
        status: "waiting",
        pendingRuntimeRequest: { id: "req-a", kind: "command", createdAt: "2026-11-20T00:05:00Z" }
      })
    ],
    false
  );

  // Initial focus snaps to the most recently visited thread in T3 Code
  assert.equal(store.getFocusedThread()?.id, "t-done");

  // Active list keeps approvals/questions on top, then most recently visited (Cmd+Tab order)
  assert.deepEqual(
    store.getFilteredThreads("active").map((t) => t.id),
    ["t-app", "t-ask", "t-done", "t-run", "t-fail"]
  );

  // Attention filter sorts by severity (approval > question > failed)
  assert.deepEqual(
    store.getFilteredThreads("attention").map((t) => t.id),
    ["t-app", "t-ask", "t-fail"]
  );

  const stats = store.getFleetStats();
  assert.equal(stats.approvals, 1);
  assert.equal(stats.questions, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.running, 1);
  assert.equal(store.getNextAttentionThread()?.id, "t-app");
});

test("live focus follows the thread opened/visited in T3 Code", () => {
  const store = new T3Store();
  store.applyShellSnapshot(
    [{ id: "p-1", title: "lab", workspaceRoot: "/tmp/lab" }],
    [
      makeThread({ id: "t-a", title: "Alpha", lastVisitedAt: "2026-11-20T01:00:00Z" }),
      makeThread({ id: "t-b", title: "Beta", lastVisitedAt: "2026-11-20T02:00:00Z" })
    ],
    false
  );
  assert.equal(store.getFocusedThread()?.id, "t-b");

  // User clicks into Alpha in T3 Code -> opens.openedAt advances
  store.applyThreadUpdated(
    makeThread({
      id: "t-a",
      title: "Alpha",
      lastVisitedAt: "2026-11-20T03:00:00Z",
      opens: { openedAt: Date.parse("2026-11-20T03:00:00Z") }
    }),
    "active"
  );
  assert.equal(store.getFocusedThread()?.id, "t-a");

  // User twists Dial 1 to Beta (and wrap-around works in both directions)
  store.stepFocus(1);
  assert.equal(store.getFocusedThread()?.id, "t-b");
  store.stepFocus(-1);
  assert.equal(store.getFocusedThread()?.id, "t-a");
  store.stepFocus(-1);
  assert.equal(store.getFocusedThread()?.id, "t-b");

  // Streaming read-watermark bump on already-open Alpha must NOT yank focus away from Beta
  store.applyThreadUpdated(
    makeThread({
      id: "t-a",
      title: "Alpha",
      lastVisitedAt: "2026-11-20T03:05:00Z",
      opens: { openedAt: Date.parse("2026-11-20T03:00:00Z") }
    }),
    "active"
  );
  assert.equal(store.getFocusedThread()?.id, "t-b");
});

test("enrichment-only snapshot merges projects without wiping threads", () => {
  const store = new T3Store();
  store.applyShellSnapshot(
    [{ id: "p-1", title: "lab", workspaceRoot: "/tmp/lab" }],
    [makeThread({ id: "t-1" })],
    false
  );
  store.applyShellSnapshot(
    [{ id: "p-1", title: "lab-renamed", workspaceRoot: "/tmp/lab" }],
    [],
    true
  );

  assert.equal(store.getAllThreads().length, 1);
  assert.equal(store.getProjectName("p-1"), "lab-renamed");
});

test("subagent threads with pending approvals surface in active and attention filters", () => {
  const store = new T3Store();
  store.applyShellSnapshot(
    [{ id: "p-1", title: "lab", workspaceRoot: "/tmp/lab" }],
    [
      makeThread({
        id: "sub-idle",
        lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent" },
        status: "completed"
      }),
      makeThread({
        id: "sub-app",
        lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent" },
        status: "waiting",
        pendingRuntimeRequest: { id: "req-1", kind: "file-change", createdAt: "2026-11-20T01:00:00Z" }
      })
    ],
    false
  );

  assert.deepEqual(
    store.getFilteredThreads("active").map((t) => t.id),
    ["sub-app"]
  );
  assert.equal(classifyThread(store.getFilteredThreads("active")[0]!), "approval");
});

test("model catalog, reasoning effort extraction, and usage cards", () => {
  const store = new T3Store();
  const providers: ServerProvider[] = [
    {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      installed: true,
      status: "ready",
      models: [
        {
          slug: "claude-opus-4-8",
          name: "Claude Opus 4.8",
          shortName: "Opus 4.8",
          isDefault: true,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High", isDefault: true },
                  { id: "max", label: "Max" }
                ]
              }
            ]
          }
        }
      ],
      usageLimits: {
        checkedAt: "2026-11-20T01:00:00Z",
        windows: [
          { id: "sess", kind: "session", label: "5h", usedPercent: 31 },
          { id: "wk", kind: "weekly", label: "7d", usedPercent: 42 }
        ]
      }
    }
  ];

  store.applyConfigSnapshot({
    environment: { environmentId: "env-1" },
    providers
  });

  const catalog = store.getModelCatalog();
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0]?.shortName, "Opus 4.8");
  assert.equal(
    resolveReasoningValue(
      { instanceId: "claudeAgent", model: "claude-opus-4-8", options: [{ id: "effort", value: "max" }] },
      catalog[0]?.reasoningDescriptor
    ),
    "max"
  );

  const cards = store.getUsageCards();
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.sessionWindow?.usedPercent, 31);
  assert.equal(cards[0]?.weeklyWindow?.usedPercent, 42);
});

test("model catalog defaults to favorites in exact favorite order and toggles cleanly to native full order", () => {
  const store = new T3Store();
  const providers: ServerProvider[] = [
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex Personal",
      enabled: true,
      installed: true,
      status: "ready",
      models: [
        { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", capabilities: null },
        { slug: "gpt-6.2-astra", name: "GPT-6.2 Astra", capabilities: null },
        { slug: "gpt-6-astra", name: "GPT-6 Astra", isDefault: true, capabilities: null }
      ]
    },
    {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      installed: true,
      status: "ready",
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", shortName: "Opus 5.5", capabilities: null },
        { slug: "claude-fable-5-2", name: "Claude Fable 5.2", shortName: "Fable 5.2", capabilities: null }
      ]
    }
  ];

  store.applyConfigSnapshot({
    environment: { environmentId: "env-1" },
    providers,
    settings: {
      favorites: [
        { provider: "claudeAgent", model: "claude-opus-5-5" },
        { provider: "codex", model: "gpt-6.2-astra" }
      ]
    }
  });

  // Default scope is favorites-only in exact favorite order
  assert.equal(store.getEffectiveModelScope(), "favorites");
  assert.deepEqual(
    store.getModelCatalog().map((m) => m.slug),
    ["claude-opus-5-5", "gpt-6.2-astra"]
  );

  // Toggling to all preserves T3 Code's exact native provider order (no isDefault scramble)
  assert.equal(store.toggleModelScope(), "all");
  assert.deepEqual(
    store.getModelCatalog().map((m) => m.slug),
    ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "claude-opus-5-5", "claude-fable-5-2"]
  );
  assert.equal(store.toggleModelScope(), "favorites");
});

test("formatResetCountdown renders compact durations", () => {
  const now = Date.parse("2026-11-20T10:00:00.000Z");
  assert.equal(formatResetCountdown("2026-11-20T10:45:00.000Z", now), "45m");
  assert.equal(formatResetCountdown("2026-11-20T13:15:00.000Z", now), "3h15m");
  assert.equal(formatResetCountdown("2026-11-22T14:00:00.000Z", now), "2d4h");
});

test("approval danger classifier flags destructive commands and overrides", () => {
  assert.equal(classifyApprovalDanger("npm test -- auth.spec.ts").dangerous, false);
  assert.equal(classifyApprovalDanger("rm -rf dist/migrations && prisma migrate reset --force").dangerous, true);
  assert.equal(classifyApprovalDanger("git push --force origin main").reason, "FORCE PUSH");
  assert.equal(classifyApprovalDanger("echo hi", "unskippable_safety").reason, "SAFETY CHECK");
});

test("panoramic approval & question queue advances across subagents and closes cleanly", () => {
  const store = new T3Store();
  store.setConnection("connected");
  const proj = { id: "proj-1", title: "t3code", workspaceRoot: "/tmp/t3code", deletedAt: null, archivedAt: null };
  const parent = makeThread({ id: "t-parent", title: "Refactor Auth Middleware" });
  const sub1 = makeThread({
    id: "t-sub-1",
    title: "Auth Migration Tests",
    lineage: { parentThreadId: "t-parent", relationshipToParent: "subagent" },
    pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: "2026-11-20T10:00:00Z" }
  });
  const sub2 = makeThread({
    id: "t-sub-2",
    title: "Schema Diff Audit",
    lineage: { parentThreadId: "t-parent", relationshipToParent: "subagent" },
    pendingRuntimeRequest: { id: "req-2", kind: "command", createdAt: "2026-11-20T10:01:00Z" }
  });
  const qThread = makeThread({
    id: "t-q",
    title: "Token Strategy",
    pendingRuntimeRequest: { id: "req-q1", kind: "user_input", createdAt: "2026-11-20T10:02:00Z" }
  });

  store.applyShellSnapshot([proj], [parent, sub1, sub2, qThread], false);
  assert.deepEqual(
    store
      .getProjectionFetchTargets()
      .map((t) => t.threadId)
      .sort(),
    ["t-q", "t-sub-1", "t-sub-2"]
  );

  store.applyThreadProjection("t-sub-1", {
    runtimeRequests: [
      {
        id: "req-1",
        nodeId: "n1",
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-20T10:00:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-1",
        type: "approval_request",
        requestId: "req-1",
        requestKind: "command",
        prompt: "npm test -- src/auth/middleware.test.ts --run",
        reason: "Verify middleware token expiry"
      }
    ]
  });

  store.applyThreadProjection("t-sub-2", {
    runtimeRequests: [
      {
        id: "req-2",
        nodeId: "n2",
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-20T10:01:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-2",
        type: "approval_request",
        requestId: "req-2",
        requestKind: "command",
        prompt: "rm -rf dist/migrations && prisma migrate reset --force",
        reason: "Reset local dev DB schema"
      }
    ]
  });

  store.applyThreadProjection("t-q", {
    runtimeRequests: [
      {
        id: "req-q1",
        nodeId: "n3",
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-20T10:02:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-q1",
        type: "user_input_request",
        requestId: "req-q1",
        questions: [
          {
            id: "auth_mode",
            header: "Auth",
            question: "Which token format should we use for local sessions?",
            options: [
              { label: "Opaque Bearer", description: "Revocable random token in sqlite" },
              { label: "Short-lived JWT", description: "Signed Ed25519 with refresh" }
            ]
          }
        ]
      }
    ]
  });

  assert.equal(store.openApprovalOverlay(), true);
  let active = store.getActiveOverlayApproval();
  assert.equal(active.total, 2);
  assert.equal(active.item?.requestId, "req-1");
  assert.equal(active.item?.parentThreadTitle, "Refactor Auth Middleware");
  assert.equal(active.item?.dangerous, false);

  const deckApproval1 = renderCompleteDeckSvgs(store);
  assert.equal(deckApproval1.keys.length, 8);
  assert.equal(deckApproval1.dials.length, 4);
  assert.ok(deckApproval1.dials[1]!.includes("npm test"));

  // Resolving req-1 immediately slides req-2 into view
  store.markRequestResolvedLocally("t-sub-1", "req-1");
  active = store.getActiveOverlayApproval();
  assert.equal(store.overlay.kind, "approval");
  assert.equal(active.total, 1);
  assert.equal(active.item?.requestId, "req-2");
  assert.equal(active.item?.dangerous, true);

  // Resolving req-2 transitions seamlessly to waiting question req-q1
  store.markRequestResolvedLocally("t-sub-2", "req-2");
  assert.equal(String(store.overlay.kind), "question");
  const picked = store.selectQuestionOption(0);
  assert.equal(picked.readyToSubmit, true);
  assert.deepEqual(picked.answers, { auth_mode: "Opaque Bearer" });

  // Resolving the question closes the overlay back to Base Mission Control
  store.markRequestResolvedLocally("t-q", "req-q1");
  assert.equal(String(store.overlay.kind), "none");
});

test("Dial 1 renders SNOOZED badge and ETA when focused thread is snoozed", () => {
  const futureIso = new Date(Date.now() + 55 * 60_000).toISOString();
  const snoozed = makeThread({
    id: "t-snoozed",
    title: "Refactor Auth Middleware",
    snoozedUntil: futureIso
  });
  const svg = renderThreadDialCanvas(snoozed, "t3code", "active", 0, 4, true);
  assert.ok(svg.includes("SNOOZED"));
  assert.ok(svg.includes("55M") || svg.includes("54M"));
});

test("dynamic 8-preset T3 snooze settings split cleanly into default tap + 7 hold slots", () => {
  const store = new T3Store();
  store.applySettingsUpdated({
    snoozePresets: [
      { kind: "after", minutes: 15 },
      { kind: "after", minutes: 30 },
      { kind: "after", minutes: 60 },
      { kind: "after", minutes: 180 },
      { kind: "after", minutes: 240 },
      { kind: "at", day: "today", time: "18:00" },
      { kind: "at", day: "tomorrow", time: "09:00" },
      { kind: "at", day: "monday", time: "09:00" }
    ]
  });
  const now = Date.parse("2026-11-21T10:00:00");
  const def = store.getDefaultSnoozePreset(now);
  const secondary = store.getSecondarySnoozePresets(now);
  assert.equal(def.shortLabel, "15M");
  assert.equal(secondary.length, 7);
  assert.equal(secondary[0]?.shortLabel, "30M");
});

test("two-level New Chat overlay drills from project picker to model picker and renders cleanly", () => {
  const store = new T3Store();
  store.setConnection("connected");
  store.applyConfigSnapshot({
    environment: { environmentId: "env-1" },
    providers: [
      {
        instanceId: "claude-default",
        driver: "claudeAgent",
        displayName: "Claude",
        accentColor: "#E07A5F",
        enabled: true,
        installed: true,
        status: "ready",
        models: [
          { slug: "claude-opus-5-5", name: "Opus 5.5", shortName: "Opus 5.5", capabilities: null }
        ]
      }
    ],
    settings: {
      favorites: [{ provider: "claudeAgent", model: "claude-opus-5-5" }]
    }
  });
  store.applyShellSnapshot(
    [
      { id: "p1", title: "t3code", workspaceRoot: "/tmp/t3code", pinnedAt: "2026-11-20T00:00:00Z" },
      { id: "p2", title: "t3-deck", workspaceRoot: "/tmp/t3-deck" }
    ],
    [],
    false
  );

  store.openNewChatProjectOverlay(4);
  assert.equal(store.overlay.kind, "new-chat-project");
  const projSvgs = renderCompleteDeckSvgs(store);
  // BACK sits right at originSlot 4 (row 1, col 0 — NEW CHAT's exact key!)
  assert.ok(projSvgs.keys[4]!.includes("BACK"));
  assert.ok(projSvgs.keys[0]!.includes("T3CODE"));
  assert.ok(projSvgs.dials[0]!.includes("PICK PROJECT"));

  // Drilling from slot 1 into Model Picker places BACK at slot 1
  store.openNewChatModelOverlay("p1", { originSlot: 1, parentKind: "new-chat-project", parentOriginSlot: 4 });
  assert.equal(String(store.overlay.kind), "new-chat-model");
  store.toggleNewChatInteractionMode();
  const modelSvgs = renderCompleteDeckSvgs(store);
  assert.ok(modelSvgs.keys[1]!.includes("BACK"));
  assert.ok(modelSvgs.keys[0]!.includes("OPUS 5.5"));
  assert.ok(modelSvgs.dials[0]!.includes("PICK MODEL"));

  // Environment-first picker also places BACK at originSlot 4
  store.applyPeerLinksUpdated([{ environmentId: "env-vps", label: "VPS" }]);
  store.openNewChatEnvOverlay(4);
  const envSvgs = renderCompleteDeckSvgs(store);
  assert.ok(envSvgs.keys[4]!.includes("BACK"));
  assert.ok(envSvgs.keys[0]!.includes("LOCAL"));
  assert.ok(envSvgs.keys[1]!.includes("WORKTREE"));
  assert.ok(envSvgs.keys[5]!.includes("VPS"));

  // 4-knob Cockpit New Chat Builder uses all 4 dials + BACK at slot 4 + LAUNCH at slot 0
  store.openNewChatBuilderOverlay(4, "project", "default");
  assert.equal(String(store.overlay.kind), "new-chat-builder");
  store.stepNewChatBuilderDial(0, 1); // switch project via Dial 1
  store.stepNewChatBuilderDial(2, 1); // switch workspace local -> worktree via Dial 3
  store.toggleNewChatBuilderDial(2);  // toggle CODE -> PLAN via Dial 3 tap
  const builderSvgs = renderCompleteDeckSvgs(store);
  assert.ok(builderSvgs.keys[4]!.includes("BACK"));
  assert.ok(builderSvgs.keys[0]!.includes("LAUNCH"));
  assert.ok(builderSvgs.dials[0]!.includes("t3-deck"));
  assert.ok(builderSvgs.dials[2]!.includes("WORKTREE"));
  assert.ok(builderSvgs.dials[3]!.includes("LAUNCH CHAT"));
});

test("T3Client outbound orchestration commands include required T3 Code v2 wire fields", async () => {
  const calls: Array<{ tag: string; payload: Record<string, unknown> }> = [];
  const client = new T3Client({
    onConnectionChange: () => {},
    onConfigSnapshot: () => {},
    onProvidersUpdated: () => {},
    onUsageLimitSourcesUpdated: () => {},
    onShellSnapshot: () => {},
    onProjectUpdated: () => {},
    onProjectRemoved: () => {},
    onThreadUpdated: () => {},
    onThreadRemoved: () => {}
  });
  client.callRpc = async (tag: string, payload: unknown) => {
    calls.push({ tag, payload: payload as Record<string, unknown> });
    if (tag === "projects.ensureScratch") return { projectId: "scratch-proj" };
    if (tag === "orchestration.launchThread") return { threadId: "wt-thread-1" };
    return {};
  };

  // message.dispatch: idle -> start_immediately, active+auto -> steer_active, active+queue -> queue_after_active
  await client.sendQuickMessage("t-1", "Continue", "auto", null);
  await client.sendQuickMessage("t-1", "Fix tests", "auto", "run-active");
  await client.sendQuickMessage("t-1", "Run lint", "queue", "run-active");
  assert.equal(calls[0]?.tag, "orchestration.dispatchCommand");
  assert.equal(calls[0]?.payload.type, "message.dispatch");
  assert.equal(calls[0]?.payload.createdBy, "user");
  assert.equal(calls[0]?.payload.creationSource, "web");
  assert.deepEqual(calls[0]?.payload.dispatchMode, { type: "start_immediately" });
  assert.deepEqual(calls[1]?.payload.dispatchMode, { type: "steer_active", targetRunId: "run-active" });
  assert.deepEqual(calls[2]?.payload.dispatchMode, { type: "queue_after_active" });

  // thread.create (local + scratch) and orchestration.launchThread (worktree)
  await client.createThread({
    projectId: "proj-1",
    modelSelection: { instanceId: "claudeAgent", provider: "claudeAgent", model: "claude-opus-5-5" },
    workspaceMode: "local"
  });
  const localCreate = calls[3]!;
  assert.equal(localCreate.payload.type, "thread.create");
  assert.equal(localCreate.payload.createdBy, "user");
  assert.equal(localCreate.payload.creationSource, "web");

  const wtId = await client.createThread({
    projectId: "proj-1",
    modelSelection: { instanceId: "claudeAgent", provider: "claudeAgent", model: "claude-opus-5-5" },
    workspaceMode: "worktree"
  });
  assert.equal(wtId, "wt-thread-1");
  assert.equal(calls[4]?.tag, "orchestration.launchThread");
  assert.equal(calls[4]?.payload.creationSource, "web");

  await client.createThread({
    projectId: "proj-1",
    modelSelection: { instanceId: "claudeAgent", provider: "claudeAgent", model: "claude-opus-5-5" },
    workspaceMode: "scratch"
  });
  assert.equal(calls[5]?.tag, "projects.ensureScratch");
  assert.equal(calls[6]?.payload.projectId, "scratch-proj");

  // runtime-request.respond (approval + user input), dismiss, interrupt, mark-unread
  await client.approveRequest("t-1", "req-1", "acceptForSession");
  await client.respondToUserInput("t-1", "req-q", { q1: "Option A" });
  await client.dismissUserInput("t-1", "req-q");
  await client.interruptRun("t-1", "run-1");
  await client.markThreadUnread("t-1");
  assert.equal(calls[7]?.payload.type, "runtime-request.respond");
  assert.equal(calls[7]?.payload.decision, "acceptForSession");
  assert.deepEqual(calls[8]?.payload.answers, { q1: "Option A" });
  assert.equal(calls[9]?.payload.type, "thread.user-input.dismiss");
  assert.equal(calls[10]?.payload.type, "run.interrupt");
  assert.equal(calls[11]?.payload.type, "thread.mark-unread");
});

test("Thread Tools disables UNREAD on threads without a completed run", async () => {
  const store = new T3Store();
  store.setConnection("connected");
  const emptyThread = makeThread({ id: "t-empty", latestRunId: null, status: "idle" });
  const doneThread = makeThread({ id: "t-done", latestRunId: "run-9", status: "completed" });
  store.applyShellSnapshot([{ id: "p-1", title: "lab", workspaceRoot: "/tmp/lab" }], [emptyThread, doneThread], false);

  const unreadCalls: string[] = [];
  const noopCb: SurfaceDispatchCallbacks = {
    approveRequest: async () => {},
    respondToUserInput: async () => {},
    dismissUserInput: async () => {},
    sendPrompt: async () => {},
    snoozeThreadUntil: async () => {},
    unsnoozeThread: async () => {},
    settleToggle: async () => {},
    pinToggle: async () => {},
    markThreadUnread: async (id) => {
      unreadCalls.push(id);
    },
    interruptOrStop: async () => {},
    createAndOpenThread: async () => {},
    openThread: () => {},
    openUrl: () => {},
    resync: async () => {}
  };

  store.focusThread("t-empty");
  store.openThreadToolsOverlay(3);
  // With originSlot = 3, slot 2 maps to item idx 2 (UNREAD)
  const emptySvgs = renderCompleteDeckSvgs(store);
  assert.ok(emptySvgs.keys[2]!.includes("NO RUNS"));
  await handleOverlayKeyPress(store, 2, 0, false, noopCb);
  assert.deepEqual(unreadCalls, []);

  store.focusThread("t-done");
  store.openThreadToolsOverlay(3);
  const doneSvgs = renderCompleteDeckSvgs(store);
  assert.ok(doneSvgs.keys[2]!.includes("MARK NEW"));
  await handleOverlayKeyPress(store, 2, 0, false, noopCb);
  assert.deepEqual(unreadCalls, ["t-done"]);
});

test("Usage dial surfaces probeFailed providers (like expired Antigravity) while hiding unsupported ones", () => {
  const store = new T3Store();
  store.applyProvidersUpdated([
    {
      instanceId: "opencode",
      driver: "opencode",
      displayName: "OpenCode",
      enabled: true,
      installed: true,
      status: "ready",
      models: [],
      usageLimits: {
        checkedAt: "2026-11-22T02:00:00Z",
        windows: [],
        unavailable: { reason: "unsupported", message: "No OpenCode workspace signed in." }
      }
    },
    {
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      status: "ready",
      models: [],
      usageLimits: {
        checkedAt: "2026-11-22T02:54:00Z",
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "Antigravity's saved sign-in has expired. Start an Antigravity turn to renew it."
        }
      }
    }
  ]);

  const cards = store.getUsageCards();
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.id, "antigravity");
  assert.equal(cards[0]?.unavailable?.reason, "probeFailed");
  const svg = renderUsageDialCanvas(cards[0]!, 0, 1, true);
  assert.ok(svg.includes("ANTIGRAVITY"));
  assert.ok(svg.includes("SIGN-IN EXPIRED"));
});

test("itemIndexForSlot reserves originSlot for BACK and maps all other 7 slots monotonically", () => {
  for (let origin = 0; origin < 8; origin++) {
    const mapped: number[] = [];
    for (let slot = 0; slot < 8; slot++) {
      const idx = itemIndexForSlot(slot, origin);
      if (slot === origin) {
        assert.equal(idx, -1, `Expected -1 at originSlot=${origin}`);
      } else {
        mapped.push(idx);
      }
    }
    assert.deepEqual(mapped, [0, 1, 2, 3, 4, 5, 6]);
  }
});

test("overlay key & dial handlers dispatch Approval, Multi-Select Question, Snooze Scrubber, AI Prompt, and 4-Knob New Chat", async () => {
  const store = new T3Store();
  store.setConnection("connected");
  store.applyConfigSnapshot({
    environment: { environmentId: "env-1" },
    providers: [
      {
        instanceId: "claude-default",
        driver: "claudeAgent",
        displayName: "Claude",
        accentColor: "#E07A5F",
        enabled: true,
        installed: true,
        status: "ready",
        models: [
          { slug: "claude-opus-5-5", name: "Opus 5.5", shortName: "Opus 5.5", capabilities: null },
          { slug: "claude-fable-5-2", name: "Fable 5.2", shortName: "Fable 5.2", capabilities: null }
        ]
      }
    ],
    settings: {
      favorites: [{ provider: "claudeAgent", model: "claude-opus-5-5" }],
      snoozePresets: [
        { kind: "after", minutes: 15 },
        { kind: "after", minutes: 30 },
        { kind: "after", minutes: 60 }
      ]
    }
  });

  const t1 = makeThread({
    id: "t-app",
    projectId: "p-1",
    title: "Approve Task",
    pendingRuntimeRequest: { id: "req-a", kind: "command", createdAt: "2026-11-21T10:00:00Z" }
  });
  const t2 = makeThread({
    id: "t-multi",
    projectId: "p-1",
    title: "Multi Question",
    pendingRuntimeRequest: { id: "req-m", kind: "user_input", createdAt: "2026-11-21T10:01:00Z" }
  });
  store.applyShellSnapshot(
    [
      { id: "p-1", title: "lab", workspaceRoot: "/tmp/lab" },
      { id: "p-2", title: "t3code", workspaceRoot: "/tmp/t3code" }
    ],
    [t1, t2],
    false
  );
  store.applyThreadProjection("t-app", {
    runtimeRequests: [
      {
        id: "req-a",
        nodeId: "n1",
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-21T10:00:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-a",
        type: "approval_request",
        requestId: "req-a",
        requestKind: "command",
        prompt: "npm test"
      }
    ]
  });
  store.applyThreadProjection("t-multi", {
    runtimeRequests: [
      {
        id: "req-m",
        nodeId: "n2",
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-21T10:01:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-m",
        type: "user_input_request",
        requestId: "req-m",
        questions: [
          {
            id: "targets",
            header: "Targets",
            question: "Which platforms?",
            multiSelect: true,
            options: [
              { label: "macOS", description: "Apple Silicon" },
              { label: "Linux", description: "x86_64" }
            ]
          }
        ]
      }
    ]
  });
  store.setPromptSuggestion({ threadId: "t-app", runId: "r-1", text: "Push and open PR" });

  const events: string[] = [];
  const cb: SurfaceDispatchCallbacks = {
    approveRequest: async (tid, rid, dec) => {
      events.push(`approve:${tid}:${rid}:${dec}`);
    },
    respondToUserInput: async (tid, rid, ans) => {
      events.push(`answer:${tid}:${rid}:${JSON.stringify(ans)}`);
    },
    dismissUserInput: async (tid, rid) => {
      events.push(`dismiss:${tid}:${rid}`);
    },
    sendPrompt: async (tid, text) => {
      events.push(`prompt:${tid}:${text}`);
    },
    snoozeThreadUntil: async (tid) => {
      events.push(`snooze:${tid}`);
    },
    unsnoozeThread: async () => {},
    settleToggle: async () => {},
    pinToggle: async () => {},
    markThreadUnread: async () => {},
    interruptOrStop: async () => {},
    createAndOpenThread: async (inp) => {
      events.push(`create:${inp.projectId}:${inp.modelSelection.model}:${inp.workspaceMode}:${inp.interactionMode}`);
    },
    openThread: () => {},
    openUrl: () => {},
    resync: async () => {}
  };

  // 1. Approval Inspector: hold slot 1 (col 1, row 0) approves for session and advances to multi-select question
  assert.equal(store.openApprovalOverlay(), true);
  await handleOverlayKeyPress(store, 1, 0, true, cb);
  assert.equal(events[0], "approve:t-app:req-a:acceptForSession");
  assert.equal(String(store.overlay.kind), "question");

  // 2. Multi-select question (originSlot = 1 -> BACK at col 1, SUBMIT at col 0):
  //    tap option 0 & option 1 on touch strip (dials 0 & 1), then press SUBMIT (col 0, row 0)
  assert.ok(renderOverlayKeySvg(store, 1, 0)?.includes("BACK"));
  assert.ok(renderOverlayKeySvg(store, 0, 0)?.includes("SUBMIT"));
  await handleOverlayDialTapOrPress(store, 0, cb);
  await handleOverlayDialTapOrPress(store, 1, cb);
  await handleOverlayKeyPress(store, 0, 0, false, cb);
  assert.equal(events[1], 'answer:t-multi:req-m:{"targets":["macOS","Linux"]}');
  assert.equal(String(store.overlay.kind), "none");

  // 3. Snooze custom dial scrubber: twist Dial 1 -> tap Dial 1 to apply custom snooze
  store.focusThread("t-app");
  store.openSnoozeOverlay(7);
  handleOverlayDialRotate(store, 0, 2);
  await handleOverlayDialTapOrPress(store, 0, cb);
  assert.equal(events[2], "snooze:t-app");
  assert.equal(String(store.overlay.kind), "none");

  // 4. Quick Prompts drawer: Dial 1 tap at index 0 dispatches live AI-predicted prompt
  store.openPromptsOverlay(5);
  await handleOverlayDialTapOrPress(store, 0, cb);
  assert.equal(events[3], "prompt:t-app:Push and open PR");
  assert.equal(String(store.overlay.kind), "none");

  // 5. 4-Knob Cockpit New Chat Builder: select 2nd project, toggle ALL models + pick 2nd model, switch to worktree + plan, launch via Dial 4
  store.openNewChatBuilderOverlay(4, "project", "default");
  handleOverlayDialRotate(store, 0, 1); // project -> t3code
  await handleOverlayDialTapOrPress(store, 1, cb); // FAVS -> ALL
  handleOverlayDialRotate(store, 1, 1); // model -> claude-fable-5-2
  handleOverlayDialRotate(store, 2, 1); // local -> worktree
  await handleOverlayDialTapOrPress(store, 2, cb); // default -> plan
  await handleOverlayDialTapOrPress(store, 3, cb); // Dial 4 LAUNCH CHAT
  assert.equal(events[4], "create:p-2:claude-fable-5-2:worktree:plan");
  assert.equal(String(store.overlay.kind), "none");
});

test("renderCompleteDeckSvgs emits 8 valid key SVGs and 4 valid dial SVGs for every overlay mode", () => {
  const store = new T3Store();
  store.setConnection("connected");
  store.applyConfigSnapshot({
    environment: { environmentId: "env-1" },
    providers: [
      {
        instanceId: "claude-default",
        driver: "claudeAgent",
        displayName: "Claude",
        accentColor: "#E07A5F",
        enabled: true,
        installed: true,
        status: "ready",
        models: [{ slug: "claude-opus-5-5", name: "Opus 5.5", shortName: "Opus 5.5", capabilities: null }]
      }
    ],
    settings: { favorites: [{ provider: "claudeAgent", model: "claude-opus-5-5" }] }
  });
  const t = makeThread({
    id: "t-1",
    projectId: "p-1",
    title: "Refactor & Fix <Auth>",
    pendingRuntimeRequest: { id: "r-1", kind: "command", createdAt: "2026-11-21T10:00:00Z" }
  });
  store.applyShellSnapshot([{ id: "p-1", title: "lab & dev", workspaceRoot: "/tmp/lab" }], [t], false);
  store.applyThreadProjection("t-1", {
    runtimeRequests: [
      {
        id: "r-1",
        nodeId: "n1",
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-21T10:00:00Z"
      }
    ],
    turnItems: [
      { id: "ti-1", type: "approval_request", requestId: "r-1", requestKind: "command", prompt: "echo a && echo b" }
    ]
  });

  const assertValidDeck = (label: string) => {
    const { keys, dials } = renderCompleteDeckSvgs(store);
    assert.equal(keys.length, 8, `${label}: 8 keys`);
    assert.equal(dials.length, 4, `${label}: 4 dials`);
    for (const svg of [...keys, ...dials]) {
      assert.ok(svg.startsWith("<svg ") && svg.trimEnd().endsWith("</svg>"), `${label}: valid SVG envelope`);
      assert.ok(!/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(svg), `${label}: escaped XML entities`);
    }
  };

  assertValidDeck("base");
  store.openApprovalOverlay();
  assertValidDeck("approval");
  store.openSnoozeOverlay(7);
  assertValidDeck("snooze");
  store.openPromptsOverlay(5);
  assertValidDeck("prompts");
  store.openFleetOverlay(0);
  assertValidDeck("fleet");
  store.openThreadToolsOverlay(3);
  assertValidDeck("thread-tools");
  store.openNewChatBuilderOverlay(4);
  assertValidDeck("new-chat-builder");
  store.openNewChatProjectOverlay(4);
  assertValidDeck("new-chat-project");
  store.openNewChatEnvOverlay(4);
  assertValidDeck("new-chat-env");
  store.openNewChatModelOverlay("p-1", { originSlot: 4 });
  assertValidDeck("new-chat-model");
  store.openModelPickerOverlay(1);
  assertValidDeck("model-picker");
  store.openModeEffortOverlay(2);
  assertValidDeck("mode-effort");
});

test("multi-device geometry adapts across Plus XL, MK.2, XL, Neo, and Mini with independent per-device overlays", async () => {
  const store = new T3Store();
  store.setConnection("connected");
  store.applyConfigSnapshot({
    environment: { environmentId: "env-1" },
    providers: [
      {
        instanceId: "claude-default",
        driver: "claudeAgent",
        displayName: "Claude",
        accentColor: "#E07A5F",
        enabled: true,
        installed: true,
        status: "ready",
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Opus 5.5",
            shortName: "Opus 5.5",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High", isDefault: true }
                  ]
                }
              ]
            }
          },
          { slug: "claude-fable-5-2", name: "Fable 5.2", shortName: "Fable 5.2", capabilities: null }
        ]
      }
    ],
    settings: { favorites: [{ provider: "claudeAgent", model: "claude-opus-5-5" }] }
  });

  const t = makeThread({
    id: "t-multi-dev",
    projectId: "p-1",
    title: "Deploy Worker",
    modelSelection: { instanceId: "claude-default", model: "claude-opus-5-5" },
    pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: "2026-11-21T10:00:00Z" }
  });
  store.applyShellSnapshot([{ id: "p-1", title: "lab", workspaceRoot: "/tmp/lab" }], [t], false);
  store.applyThreadProjection("t-multi-dev", {
    runtimeRequests: [
      {
        id: "req-1",
        nodeId: "n1",
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-21T10:00:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-1",
        type: "approval_request",
        requestId: "req-1",
        requestKind: "command",
        prompt: "rm -rf dist && npm run build"
      }
    ]
  });

  const mk2 = geometryFromDevice({ id: "dev-mk2", type: 0, size: { columns: 5, rows: 3 } });
  const mini = geometryFromDevice({ id: "dev-mini", type: 1, size: { columns: 3, rows: 2 } });
  const xl = geometryFromDevice({ id: "dev-xl", type: 2, size: { columns: 8, rows: 4 } });
  const neo = geometryFromDevice({ id: "dev-neo", type: 9, size: { columns: 4, rows: 2 } });
  const plusXl = geometryFromDevice({ id: "dev-pxl", type: 13, size: { columns: 9, rows: 4 } });

  assert.equal(usesVirtualTopBanner(mk2, "approval"), true);
  assert.equal(usesVirtualTopBanner(xl, "approval"), true);
  assert.equal(usesVirtualTopBanner(mini, "approval"), false);
  assert.equal(usesVirtualTopBanner(neo, "approval"), false);
  assert.equal(usesVirtualTopBanner(plusXl, "approval"), false);
  assert.equal(plusXl.stripCols, 6);

  // Open approval overlay on MK.2 while Plus XL opens model-picker independently!
  store.openApprovalOverlay("t-multi-dev", 1, mk2.deviceId);
  store.openModelPickerOverlay(1, plusXl.deviceId);
  assert.equal(store.getOverlay(mk2.deviceId).kind, "approval");
  assert.equal(store.getOverlay(plusXl.deviceId).kind, "model-picker");
  assert.equal(store.getOverlay(mini.deviceId).kind, "none");

  // MK.2 renders 15 keys with Row 0 (cols 0..4) as bezel-safe self-contained info cards (zero split letters!)
  const mk2Deck = renderCompleteDeckSvgs(store, undefined, undefined, mk2);
  assert.equal(mk2Deck.keys.length, 15);
  assert.equal(mk2Deck.dials.length, 0);
  assert.ok(mk2Deck.keys[0]!.includes('viewBox="0 0 144 144"'), "MK.2 Row 0 uses self-contained 144x144 cards");
  assert.ok(mk2Deck.keys[0]!.includes("DANGER"));
  assert.ok(mk2Deck.keys[1]!.includes("Deploy Worker"));
  assert.ok(mk2Deck.keys[2]!.includes("COMMAND") && mk2Deck.keys[2]!.includes("rm -rf"));
  assert.ok(mk2Deck.keys[5]!.includes("BACK")); // Row 1 Col 0 = BACK
  assert.ok(mk2Deck.keys[6]!.includes("APPROVE")); // Row 1 Col 1 = APPROVE

  // Plus XL renders 36 keys + 6 dials (2400px panoramic strip!)
  const pxlDeck = renderCompleteDeckSvgs(store, undefined, undefined, plusXl);
  assert.equal(pxlDeck.keys.length, 36);
  assert.equal(pxlDeck.dials.length, 6);
  assert.ok(pxlDeck.dials[5]!.includes('width="2392"'), "Plus XL extends strip to 2400px");

  // Mini (3x2) compact approval overlay fits all 6 keys cleanly with inline DANGER inspect tile
  store.openApprovalOverlay("t-multi-dev", 1, mini.deviceId);
  const miniDeck = renderCompleteDeckSvgs(store, undefined, undefined, mini);
  assert.equal(miniDeck.keys.length, 6);
  assert.ok(miniDeck.keys[0]!.includes("BACK"));
  assert.ok(miniDeck.keys[1]!.includes("APPROVE"));
  assert.ok(miniDeck.keys[3]!.includes("DANGER"));

  // Keypad-native Model Picker & Mode/Effort overlays dispatch live RPC callbacks cleanly
  const actions: string[] = [];
  const cb: SurfaceDispatchCallbacks = {
    approveRequest: async () => {},
    respondToUserInput: async () => {},
    dismissUserInput: async () => {},
    sendPrompt: async () => {},
    snoozeThreadUntil: async () => {},
    unsnoozeThread: async () => {},
    settleToggle: async () => {},
    pinToggle: async () => {},
    markThreadUnread: async () => {},
    interruptOrStop: async () => {},
    setModelSelection: async (tid, sel) => {
      actions.push(`model:${tid}:${sel.model}:${JSON.stringify(sel.options ?? [])}`);
    },
    setRuntimeMode: async (tid, mode) => {
      actions.push(`runtime:${tid}:${mode}`);
    },
    setInteractionMode: async (tid, mode) => {
      actions.push(`interaction:${tid}:${mode}`);
    },
    createAndOpenThread: async () => {},
    openThread: () => {},
    openUrl: () => {},
    resync: async () => {}
  };

  // On Plus XL model-picker (originSlot = 1): slot 0 = idx 0 (FAVS/ALL toggle), slot 2 = idx 1 (1st model)
  await handleOverlayKeyPress(store, 0, 0, false, cb, plusXl); // FAVS -> ALL
  await handleOverlayKeyPress(store, 3, 0, false, cb, plusXl); // idx 2 -> 2nd model (Fable 5.2)
  assert.equal(actions[0], "model:t-multi-dev:claude-fable-5-2:[]");
  assert.equal(store.getOverlay(plusXl.deviceId).kind, "none");

  // On XL (8x4) mode-effort (originSlot = 0): slot 1 = idx 0 (PLAN/CODE), slot 2 = idx 1 (ASK)
  store.openModeEffortOverlay(0, xl.deviceId);
  const xlModeDeck = renderCompleteDeckSvgs(store, undefined, undefined, xl);
  assert.equal(xlModeDeck.keys.length, 32);
  assert.ok(xlModeDeck.keys[0]!.includes("BACK"));
  assert.ok(xlModeDeck.keys[1]!.includes("CODE MODE"));
  await handleOverlayKeyPress(store, 1, 0, false, cb, xl); // toggle PLAN
  assert.equal(actions[1], "interaction:t-multi-dev:plan");

  // Approving on MK.2 reconciles and closes BOTH MK.2 and Mini approval overlays!
  store.markRequestResolvedLocally("t-multi-dev", "req-1");
  assert.equal(store.getOverlay(mk2.deviceId).kind, "none");
  assert.equal(store.getOverlay(mini.deviceId).kind, "none");
});

test("mixed-page overlays map cleanly onto sparse T3 keys and keep XL / Plus XL Fleet Wall live", async () => {
  const store = new T3Store();
  store.setConnection("connected");
  const t = makeThread({
    id: "t-mix",
    projectId: "p-1",
    title: "Mix Page Task",
    pendingRuntimeRequest: { id: "req-mix", kind: "command", createdAt: "2026-11-22T10:00:00Z" }
  });
  store.applyShellSnapshot([{ id: "p-1", title: "lab", workspaceRoot: "/tmp/lab" }], [t], false);
  store.applyThreadProjection("t-mix", {
    runtimeRequests: [
      {
        id: "req-mix",
        nodeId: "n1",
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-22T10:00:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-mix",
        type: "approval_request",
        requestId: "req-mix",
        requestKind: "command",
        prompt: "npm test"
      }
    ]
  });

  const approved: string[] = [];
  const cb: SurfaceDispatchCallbacks = {
    approveRequest: async (tid, rid, dec) => {
      approved.push(`${tid}:${rid}:${dec}`);
    },
    respondToUserInput: async () => {},
    dismissUserInput: async () => {},
    sendPrompt: async () => {},
    snoozeThreadUntil: async () => {},
    unsnoozeThread: async () => {},
    settleToggle: async () => {},
    pinToggle: async () => {},
    markThreadUnread: async () => {},
    interruptOrStop: async () => {},
    createAndOpenThread: async () => {},
    openThread: () => {},
    openUrl: () => {},
    resync: async () => {}
  };

  // 1. Mixed 4x2 page: Spotify/OBS occupy slots 0..4; ONLY 3 T3 buttons sit at bottom-right (slots 5, 6, 7)
  const mixed3 = {
    ...geometryFromDevice({ id: "dev-mix3", type: 9, size: { columns: 4, rows: 2 } }),
    activeKeySlots: [5, 6, 7]
  };
  store.openApprovalOverlay("t-mix", 6, mixed3.deviceId);
  assert.equal(renderOverlayKeySvg(store, 0, 0, mixed3), null); // Spotify key untouched
  assert.ok(renderOverlayKeySvg(store, 1, 1, mixed3)!.includes("BACK")); // slot 5
  assert.ok(renderOverlayKeySvg(store, 2, 1, mixed3)!.includes("APPROVE")); // slot 6
  assert.ok(renderOverlayKeySvg(store, 3, 1, mixed3)!.includes("DENY")); // slot 7

  // Pressing Spotify key returns false; pressing slot 6 (col 2, row 1) approves cleanly!
  assert.equal(await handleOverlayKeyPress(store, 0, 0, false, cb, mixed3), false);
  assert.equal(await handleOverlayKeyPress(store, 2, 1, false, cb, mixed3), true);
  assert.equal(approved[0], "t-mix:req-mix:accept");

  // 2. XL (8x4) and Plus XL (9x4 + 6 dials) zone-scoped approval overlays keep right-hand Fleet Wall live!
  const t2 = makeThread({
    id: "t-xl",
    projectId: "p-1",
    title: "XL Task",
    pendingRuntimeRequest: { id: "req-xl", kind: "command", createdAt: "2026-11-22T10:01:00Z" }
  });
  store.applyThreadUpdated(t2, "active");
  store.applyThreadProjection("t-xl", {
    runtimeRequests: [
      {
        id: "req-xl",
        nodeId: "n2",
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-11-22T10:01:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-xl",
        type: "approval_request",
        requestId: "req-xl",
        requestKind: "command",
        prompt: "npm run build"
      }
    ]
  });

  const xl = geometryFromDevice({ id: "dev-xl-zone", type: 2, size: { columns: 8, rows: 4 } });
  const pxl = geometryFromDevice({ id: "dev-pxl-zone", type: 13, size: { columns: 9, rows: 4 } });
  store.openApprovalOverlay("t-xl", 1, xl.deviceId);
  store.openApprovalOverlay("t-xl", 1, pxl.deviceId);

  // Left zone handles approval; right Fleet Wall (col 4..7 / 4..8) stays untouched (returns null/false)!
  assert.ok(renderOverlayKeySvg(store, 1, 1, xl)!.includes("APPROVE"));
  assert.equal(renderOverlayKeySvg(store, 4, 0, xl), null);
  assert.equal(await handleOverlayKeyPress(store, 4, 0, false, cb, xl), false);

  assert.ok(renderOverlayKeySvg(store, 1, 0, pxl)!.includes("APPROVE"));
  assert.equal(renderOverlayKeySvg(store, 4, 0, pxl), null);
  assert.equal(renderOverlayKeySvg(store, 0, 2, pxl), null);
  assert.ok(renderOverlayDialSvg(store, 5, pxl)!.includes("FLEET QUEUE"));
});

test("T3 native Voice PCM framing, Float32 sanitization, and Voice STT overlay across devices", async () => {
  // 1. Float32 sanitization clamps NaN / out-of-range samples to [-1, 1]
  const raw = new Float32Array([0.5, 2.5, -3.2, Number.NaN, -0.25]);
  const { pcm, level } = sanitizeFloat32Pcm(new Uint8Array(raw.buffer));
  assert.equal(pcm.byteLength, 20);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  assert.equal(view.getFloat32(0, true), 0.5);
  assert.equal(view.getFloat32(4, true), 1);
  assert.equal(view.getFloat32(8, true), -1);
  assert.equal(view.getFloat32(12, true), 0);
  assert.equal(view.getFloat32(16, true), -0.25);
  assert.ok(level > 0 && level <= 1);

  // 2. Binary framing matches T3 Code decodeSpeechPcmRequest: [uint32LE(jsonLen)][utf8(json)][pcm]
  const opts = defaultSpeechOptions({ speechLanguage: "en" });
  const framed = encodeSpeechPcmRequest(pcm, opts);
  const fView = new DataView(framed.buffer, framed.byteOffset, framed.byteLength);
  const jsonLen = fView.getUint32(0, true);
  const decodedOpts = JSON.parse(new TextDecoder().decode(framed.subarray(4, 4 + jsonLen)));
  assert.equal(decodedOpts.speechLanguage, "en");
  assert.equal(framed.byteLength, 4 + jsonLen + pcm.byteLength);

  // 3. Full Voice overlay lifecycle + multi-device & mixed-page rendering
  const store = new T3Store();
  store.setConnection("connected");
  const t = makeThread({ id: "t-v", title: "Voice Vibe Coding", status: "completed", activeRunId: null });
  store.applyShellSnapshot([{ id: "p-1", title: "t3-deck", workspaceRoot: "/dev/t3-deck" }], [t], false);

  const sent: Array<{ threadId: string; text: string; mode: string }> = [];
  const actions: string[] = [];
  const cb: SurfaceDispatchCallbacks = {
    approveRequest: async () => {},
    respondToUserInput: async () => {},
    dismissUserInput: async () => {},
    sendPrompt: async (threadId, text, mode) => {
      sent.push({ threadId, text, mode });
    },
    snoozeThreadUntil: async () => {},
    unsnoozeThread: async () => {},
    settleToggle: async () => {},
    pinToggle: async () => {},
    markThreadUnread: async () => {},
    interruptOrStop: async () => {},
    createAndOpenThread: async () => {},
    openThread: () => {},
    openUrl: () => {},
    resync: async () => {},
    startVoice: async (devId, slot) => {
      actions.push(`start:${devId}:${slot}`);
      store.openVoiceOverlay(slot, devId);
    },
    stopVoice: async (devId) => {
      actions.push(`stop:${devId}`);
      store.updateVoiceOverlay(devId, {
        phase: "draft",
        draftText: "Refactor the auth middleware and add unit tests"
      });
    },
    cancelVoice: (devId) => {
      actions.push(`cancel:${devId}`);
    },
    downloadVoiceModel: async (devId, modelId) => {
      actions.push(`download:${devId}:${modelId}`);
      store.updateVoiceOverlay(devId, { phase: "downloading" });
    }
  };

  // Base Voice key & dial SVG validity
  const baseKeySvg = renderVoiceKey(t, true, "toggle");
  const baseDialSvg = renderVoiceDialCanvas(t, "t3-deck", true, false);
  assert.ok(baseKeySvg.includes("SPEAK") && baseKeySvg.startsWith("<svg "));
  assert.ok(baseDialSvg.includes("T3 NATIVE VOICE") && baseDialSvg.startsWith("<svg "));

  // Quick Prompts drawer slot idx=2 launches Voice STT!
  store.openPromptsOverlay(5);
  assert.ok(renderOverlayKeySvg(store, 2, 0)!.includes("VOICE"));
  await handleOverlayKeyPress(store, 2, 0, false, cb);
  assert.equal(store.getOverlay().kind, "voice");
  assert.equal(actions[0], "start:default:2");

  // Listening state renders live captions & VU bars on panoramic strip + STOP button
  store.updateVoiceOverlay("default", {
    level: 0.72,
    durationSec: 4.2,
    committed: "Refactor the auth",
    tentative: "middleware"
  });
  const listenDeck = renderCompleteDeckSvgs(store);
  assert.ok(listenDeck.keys[1]!.includes("STOP"));
  assert.ok(listenDeck.dials[0]!.includes("LIVE VOICE"));
  for (const svg of [...listenDeck.keys, ...listenDeck.dials]) {
    assert.ok(!/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(svg), "valid XML escaping");
  }

  // Tap STOP -> transitions to draft -> SEND dispatches directly to thread!
  await handleOverlayKeyPress(store, 1, 0, false, cb);
  assert.equal(store.getOverlay().kind, "voice");
  assert.equal((store.getOverlay() as Extract<typeof store.overlay, { kind: "voice" }>).phase, "draft");
  const draftDeck = renderCompleteDeckSvgs(store);
  assert.ok(draftDeck.keys[1]!.includes("SEND"));
  assert.ok(draftDeck.dials[0]!.includes("VOICE DRAFT READY"));
  await handleOverlayKeyPress(store, 1, 0, false, cb);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.text, "Refactor the auth middleware and add unit tests");
  assert.equal(store.getOverlay().kind, "none");

  // Missing-model state offers 1-tap DOWNLOAD right on the deck (including MK.2 Row 0 info cards & 2-key mixed page)
  const mk2 = geometryFromDevice({ id: "dev-mk2-v", type: 0, size: { columns: 5, rows: 3 } });
  store.openVoiceOverlay(5, mk2.deviceId, { phase: "missing-model" });
  store.updateVoiceOverlay(mk2.deviceId, { modelId: "parakeet-0.6b", modelName: "Parakeet 0.6B" });
  assert.ok(renderOverlayKeySvg(store, 0, 0, mk2)!.includes("NO MODEL"));
  assert.ok(renderOverlayKeySvg(store, 1, 1, mk2)!.includes("DOWNLOAD"));
  await handleOverlayKeyPress(store, 1, 1, false, cb, mk2);
  assert.ok(actions.includes("download:dev-mk2-v:parakeet-0.6b"));

  // 2-key mixed page: key 0 = STOP/SEND, key 1 = CANCEL
  const mixed2 = {
    ...geometryFromDevice({ id: "dev-mix2-v", type: 7, size: { columns: 4, rows: 2 } }),
    activeKeySlots: [0, 5]
  };
  store.openVoiceOverlay(0, mixed2.deviceId);
  assert.ok(renderOverlayKeySvg(store, 0, 0, mixed2)!.includes("STOP"));
  assert.ok(renderOverlayKeySvg(store, 1, 1, mixed2)!.includes("CANCEL"));
  assert.equal(renderOverlayKeySvg(store, 2, 0, mixed2), null);
});

test("Dial 1 peeking supports immediate returnToCurrentThread and idle auto-return (paused during overlays)", async () => {
  const store = new T3Store();
  store.scrubIdleReturnMs = 30;
  store.setConnection("connected");

  const tLive = makeThread({
    id: "t-live",
    title: "Live Thread",
    opens: { openedAt: 5_000 }
  });
  const tOther = makeThread({
    id: "t-other",
    title: "Other Thread",
    opens: { openedAt: 1_000 }
  });
  store.applyShellSnapshot(
    [{ id: "p-1", title: "lab", workspaceRoot: "/dev/lab" }],
    [tLive, tOther],
    false
  );

  assert.equal(store.getFocusedThread()?.id, "t-live");
  assert.equal(store.isPeekingAway(), false);

  // Scrub Dial 1 to peek at the other thread
  store.stepFocus(1);
  assert.equal(store.getFocusedThread()?.id, "t-other");
  assert.equal(store.isPeekingAway(), true);

  // Dial 1 canvas reflects PEEKING + HOLD: LIVE hint
  const peekingSvg = renderThreadDialCanvas(tOther, "lab", "active", 1, 2, true, undefined, true);
  assert.ok(peekingSvg.includes("PEEKING"));
  assert.ok(peekingSvg.includes("HOLD: LIVE"));

  // Press & hold Dial 1 snaps back immediately
  store.returnToCurrentThread();
  assert.equal(store.getFocusedThread()?.id, "t-live");
  assert.equal(store.isPeekingAway(), false);

  // Scrub again with an overlay open -> idle timer must NOT yank focus away
  store.stepFocus(1);
  assert.equal(store.getFocusedThread()?.id, "t-other");
  store.openPromptsOverlay(5);
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(store.getFocusedThread()?.id, "t-other");

  // Close overlay -> idle timer returns to current thread cleanly
  store.closeOverlay();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(store.getFocusedThread()?.id, "t-live");
  assert.equal(store.isPeekingAway(), false);

  // Opening a peeked thread promotes it to current (no snap-back)
  store.stepFocus(1);
  store.markCurrentAppThread("t-other");
  assert.equal(store.isPeekingAway(), false);
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(store.getFocusedThread()?.id, "t-other");
});

test("approval displays the exact matching command and retains its justification", () => {
  const store = new T3Store();
  store.applyShellSnapshot([], [makeThread({ id: "cmd-thread" })], false);
  const approval = {
    id: "approval", type: "approval_request", requestId: "req", providerTurnId: "turn",
    nativeItemRef: { driver: "codex", nativeId: "tool" }, prompt: "Clean build outputs"
  };
  const command = "rm -rf dist && printf '%s\\n' 'done'";
  const request = {
    id: "req", nodeId: "approval-node", kind: "command" as const, status: "pending" as const,
    responseCapability: { type: "live" as const }, createdAt: "2026-12-01T00:00:00Z"
  };
  const matching = { id: "cmd", type: "command_execution", providerTurnId: "turn",
    nativeItemRef: { driver: "codex", nativeId: "tool" }, input: command };
  store.applyThreadProjection("cmd-thread", { runtimeRequests: [request], turnItems: [matching, approval] });
  const item = store.getPendingApprovalQueue()[0]!;
  assert.equal(item.prompt, command);
  assert.equal(item.reason, approval.prompt);
  assert.equal(item.dangerous, true);
  const longItem = { ...item, prompt: command + "\n" + "echo middle\n".repeat(12) + "echo FINAL_COMMAND_LINE" };
  assert.ok(!renderApprovalPanoramicFrame(longItem, 0, 1).inner.includes("FINAL_COMMAND_LINE"));
  assert.ok(renderApprovalPanoramicFrame(longItem, 0, 1, 999).inner.includes("FINAL_COMMAND_LINE"));
  for (const mismatch of [
    { ...matching, providerTurnId: "older-turn" },
    { ...matching, nativeItemRef: { driver: "codex", nativeId: "other-tool" } },
    { ...matching, nativeItemRef: { driver: "claude", nativeId: "tool" } }
  ]) {
    store.applyThreadProjection("cmd-thread", { runtimeRequests: [request], turnItems: [mismatch, approval] });
    assert.equal(store.getPendingApprovalQueue()[0]!.prompt, approval.prompt);
  }
});

test("edit approvals list all matching files and renames without borrowing other edits", () => {
  const store = new T3Store();
  store.applyShellSnapshot([], [makeThread({ id: "edit-thread" })], false);
  const approval = { id: "approval", type: "approval_request", requestId: "edit-req",
    providerTurnId: "turn", nativeItemRef: { driver: "codex", nativeId: "patch" },
    prompt: "Apply requested edits" };
  const request = { id: "edit-req", nodeId: "approval-node", kind: "file-change" as const,
    status: "pending" as const, responseCapability: { type: "live" as const },
    createdAt: "2026-12-01T00:00:00Z" };
  const edit = { id: "edit", type: "file_change", providerTurnId: "turn",
    nativeItemRef: { driver: "codex", nativeId: "patch" }, fileName: "src/new.ts",
    changes: [
      { operation: "add", path: "src/new.ts" },
      { operation: "update", path: "src/renamed.ts", oldPath: "src/old.ts" },
      { operation: "delete", path: "src/unused.ts" },
      ...Array.from({ length: 25 }, (_, i) => ({ operation: "update", path: `src/file-${i}.ts` }))
    ] };
  store.applyThreadProjection("edit-thread", { runtimeRequests: [request], turnItems: [edit, approval] });
  const item = store.getPendingApprovalQueue()[0]!;
  assert.equal(item.reason, approval.prompt);
  assert.equal(item.prompt?.split("\n").length, 28);
  assert.ok(item.prompt?.includes("update src/old.ts -> src/renamed.ts"));
  assert.ok(item.prompt?.includes("delete src/unused.ts"));
  assert.ok(renderApprovalPanoramicFrame(item, 0, 1, 999).inner.includes("src/file-24.ts"));
  store.applyThreadProjection("edit-thread", { runtimeRequests: [request], turnItems: [{ ...edit, changes: [] }, approval] });
  assert.equal(store.getPendingApprovalQueue()[0]!.prompt, "src/new.ts");
  store.applyThreadProjection("edit-thread", { runtimeRequests: [request], turnItems: [{ ...edit, providerTurnId: "other" }, approval] });
  assert.equal(store.getPendingApprovalQueue()[0]!.prompt, approval.prompt);
});

test("store hydrates withheld file-change diffs via getTurnItem, filters boilerplate reasons, clamps scroll, and renders keypad FILES cards", () => {
  const store = new T3Store();
  store.setConnection("connected");
  const thread = makeThread({
    id: "t-hydrate",
    projectId: "p-app",
    title: "Update bridge config",
    branch: "feat/bridge",
    pendingRuntimeRequest: {
      id: "req-fc",
      kind: "file-change",
      createdAt: "2026-12-01T10:00:00Z"
    }
  });
  store.applyShellSnapshot(
    [{ id: "p-app", title: "app", workspaceRoot: "/Users/dev/projects/app" }],
    [thread],
    false
  );

  store.applyThreadProjection("t-hydrate", {
    runtimeRequests: [
      {
        id: "req-fc",
        nodeId: "n-fc",
        kind: "file-change",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-12-01T10:00:00Z"
      }
    ],
    turnItems: [
      {
        id: "fc-item-1",
        type: "file_change",
        providerTurnId: "turn-1",
        nativeItemRef: { driver: "claude", nativeId: "tool-1" },
        fileName: "/Users/dev/projects/app/src/bridge.py",
        changes: [{ operation: "edit", path: "/Users/dev/projects/app/src/bridge.py" }]
      },
      {
        id: "appr-1",
        type: "approval_request",
        requestId: "req-fc",
        requestKind: "file-change",
        providerTurnId: "turn-1",
        nativeItemRef: { driver: "claude", nativeId: "tool-1" },
        prompt: "Changed files"
      }
    ]
  });

  // Boilerplate "Changed files" reason is filtered out and detail fetch is queued
  const before = store.getPendingApprovalQueue()[0]!;
  assert.equal(before.reason, undefined);
  assert.equal(before.detailItemId, "fc-item-1");
  assert.equal(before.workspaceRoot, "/Users/dev/projects/app");
  assert.deepEqual(store.getTurnItemsNeedingDetailFetch(), [
    { threadId: "t-hydrate", itemId: "fc-item-1" }
  ]);

  // Hydrate full diff payload via applyTurnItemDetail
  store.applyTurnItemDetail("t-hydrate", {
    id: "fc-item-1",
    type: "file_change",
    fileName: "/Users/dev/projects/app/src/bridge.py",
    oldStr: "timeout = 5\nretries = 1\n",
    newStr: "timeout = 15\nretries = 3\nbackoff = 0.5\nmax_wait = 30\nlog_level = 'info'\n"
  });

  const after = store.getPendingApprovalQueue()[0]!;
  assert.equal(after.diffAdditions, 5);
  assert.equal(after.diffDeletions, 2);
  assert.ok((after.diffPreviewLines?.length ?? 0) >= 6);
  assert.deepEqual(store.getTurnItemsNeedingDetailFetch(), []);

  // scrollOverlay clamps cleanly to max scroll (diffPreviewLines.length - 3)
  store.openApprovalOverlay("t-hydrate", 1);
  store.scrollOverlay(100);
  const ov = store.getOverlay();
  assert.equal(ov.kind, "approval");
  if (ov.kind === "approval") {
    assert.equal(ov.scrollLine, (after.diffPreviewLines?.length ?? 3) - 3);
  }
  store.scrollOverlay(-100);
  const ovZero = store.getOverlay();
  if (ovZero.kind === "approval") {
    assert.equal(ovZero.scrollLine, 0);
  }

  // Keypad info cards on MK.2 & Mini show FILES + compacted op markers instead of "$ /Users/..."
  const mk2 = geometryFromDevice({ id: "dev-mk2-fc", type: 0, size: { columns: 5, rows: 3 } });
  const mini = geometryFromDevice({ id: "dev-mini-fc", type: 1, size: { columns: 3, rows: 2 } });
  store.openApprovalOverlay("t-hydrate", 1, mk2.deviceId);
  store.openApprovalOverlay("t-hydrate", 1, mini.deviceId);

  const mk2Deck = renderCompleteDeckSvgs(store, undefined, undefined, mk2);
  assert.ok(mk2Deck.keys[2]!.includes("FILES"));
  assert.ok(mk2Deck.keys[2]!.includes("M src/bridge.py"));
  assert.ok(mk2Deck.keys[2]!.includes("+5 -2"));
  assert.ok(!mk2Deck.keys[2]!.includes("$ /Users/"));

  const miniDeck = renderCompleteDeckSvgs(store, undefined, undefined, mini);
  assert.ok(miniDeck.keys[3]!.includes("FILES 1/1"));
  assert.ok(miniDeck.keys[3]!.includes("M src/bridge.py"));
});

test("approvals update UI optimistically before RPC resolves and fire immediately on keyDown on full decks", async () => {
  const store = new T3Store();
  store.setConnection("connected");
  const t = makeThread({
    id: "t-fast",
    projectId: "p-1",
    title: "Fast Approval",
    pendingRuntimeRequest: { id: "req-fast", kind: "command", createdAt: "2026-12-02T10:00:00Z" }
  });
  store.applyShellSnapshot([{ id: "p-1", title: "deck", workspaceRoot: "/tmp/deck" }], [t], false);
  store.applyThreadProjection("t-fast", {
    runtimeRequests: [
      {
        id: "req-fast",
        nodeId: "n1",
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: "2026-12-02T10:00:00Z"
      }
    ],
    turnItems: [
      {
        id: "ti-1",
        type: "approval_request",
        requestId: "req-fast",
        requestKind: "command",
        prompt: "echo hi\n" + "echo line\n".repeat(8)
      }
    ]
  });

  store.openApprovalOverlay("t-fast", 1);

  // Full 4x2 Stream Deck+ has a dedicated Key 7 ALLOW ALL button, so ALL 8 approval buttons fire immediately on keyDown!
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      assert.equal(overlayKeyNeedsLongPress(store, col, row), false);
    }
  }
  // Compact 3x2 Mini (6 keys, no slot 6) keeps hold-for-session on CONFIRM (slot 1)
  const mini = geometryFromDevice({ id: "dev-mini-lp", type: 1, size: { columns: 3, rows: 2 } });
  store.openApprovalOverlay("t-fast", 1, mini.deviceId);
  assert.equal(overlayKeyNeedsLongPress(store, 1, 0, mini), true);
  assert.equal(overlayKeyNeedsLongPress(store, 2, 0, mini), false);

  // Dial 0 SVG stays byte-identical when scrolling Dial 2 (so SVG dedup cache skips Dial 0!)
  const dial0Before = renderOverlayDialSvg(store, 0);
  const dial1Before = renderOverlayDialSvg(store, 1);
  store.scrollOverlay(2);
  const dial0After = renderOverlayDialSvg(store, 0);
  const dial1After = renderOverlayDialSvg(store, 1);
  assert.equal(dial0Before, dial0After, "Dial 0 left identity panel stays unchanged across scroll");
  assert.notEqual(dial1Before, dial1After, "Dial 1 right detail panel updates on scroll");

  // Optimistic thread metadata patches reflect immediately
  store.applyOptimisticThreadPatch("t-fast", { runtimeMode: "full-access", interactionMode: "plan" });
  assert.equal(store.getThreadById("t-fast")?.runtimeMode, "full-access");
  assert.equal(store.getThreadById("t-fast")?.interactionMode, "plan");

  // Optimistic approval: overlay closes & toast appears BEFORE approveRequest promise resolves!
  let resolveRpc!: () => void;
  const rpcDone = new Promise<void>((r) => {
    resolveRpc = r;
  });
  const cb: SurfaceDispatchCallbacks = {
    approveRequest: async () => rpcDone,
    respondToUserInput: async () => {},
    dismissUserInput: async () => {},
    sendPrompt: async () => {},
    snoozeThreadUntil: async () => {},
    unsnoozeThread: async () => {},
    settleToggle: async () => {},
    pinToggle: async () => {},
    markThreadUnread: async () => {},
    interruptOrStop: async () => {},
    createAndOpenThread: async () => {},
    openThread: () => {},
    openUrl: () => {},
    resync: async () => {}
  };

  const pendingPress = handleOverlayKeyPress(store, 1, 0, false, cb);
  assert.equal(store.getOverlay().kind, "none", "overlay closes immediately before RPC ack");
  assert.equal(store.getToast("approve")?.label, "APPROVED");
  assert.equal(store.getPendingApprovalQueue().length, 0);

  resolveRpc();
  await pendingPress;
});

test("secret_request projection hydrates without hanging, places BACK on originSlot, and opens T3 on key or strip tap", async () => {
  const store = new T3Store();
  store.applyShellSnapshot(
    [{ id: "p-infra", title: "infra", workspaceRoot: "/tmp/infra" }],
    [
      makeThread({
        id: "t-sec",
        projectId: "p-infra",
        title: "Nightly Backup Sync & Storage Audit",
        status: "waiting_input",
        pendingRuntimeRequest: {
          id: "turn-item:secret-request:sr-1",
          kind: "user_input",
          createdAt: "2026-12-02T16:51:04.400Z"
        }
      })
    ],
    false
  );

  // Before projection loads, secret request is already detected by requestId and marked detailsLoaded=false
  const beforeLoad = store.getPendingQuestionQueue();
  assert.equal(beforeLoad.length, 1);
  assert.equal(beforeLoad[0]!.inputKind, "secret");
  assert.equal(beforeLoad[0]!.detailsLoaded, false);

  // T3 Code returns runtimeRequests: [] (or earlier resolved requests) + secret_request in turnItems
  store.applyThreadProjection("t-sec", {
    runtimeRequests: [
      {
        id: "old-cmd-req",
        nodeId: "n0",
        kind: "command",
        status: "resolved",
        responseCapability: { type: "live" },
        createdAt: "2026-12-02T16:40:00.000Z"
      }
    ],
    turnItems: [
      {
        id: "turn-item:secret-request:sr-1",
        type: "secret_request",
        title: "Remote host sudo password",
        label: "Remote host sudo password",
        reason: "Read backup task status on remote host; the earlier one-use secret file has expired.",
        delivery: "file",
        secretStatus: "pending"
      }
    ]
  });

  const hydrated = store.getPendingQuestionQueue();
  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0]!.inputKind, "secret");
  assert.equal(hydrated[0]!.detailsLoaded, true);
  assert.equal(hydrated[0]!.secretLabel, "Remote host sudo password");
  assert.equal(hydrated[0]!.secretDelivery, "file");
  assert.ok(hydrated[0]!.secretReason?.includes("backup task status"));

  const opened: string[] = [];
  const cb: SurfaceDispatchCallbacks = {
    approveRequest: async () => {},
    respondToUserInput: async () => {},
    dismissUserInput: async () => {},
    sendPrompt: async () => {},
    snoozeThreadUntil: async () => {},
    unsnoozeThread: async () => {},
    settleToggle: async () => {},
    pinToggle: async () => {},
    markThreadUnread: async () => {},
    interruptOrStop: async () => {},
    createAndOpenThread: async () => {},
    openThread: (id) => opened.push(id),
    openUrl: () => {},
    resync: async () => {}
  };

  // Opened from Key 2 (ANSWER / SECRET REQ, originSlot = 1):
  // BACK sits right on Key 2 (col 1, row 0), OPEN IN T3 sits on Key 1 (col 0, row 0), no OPT 1..4 clutter!
  assert.equal(store.openQuestionOverlay("t-sec", 1), true);
  const k0 = renderOverlayKeySvg(store, 0, 0) ?? "";
  const k1 = renderOverlayKeySvg(store, 1, 0) ?? "";
  const k4 = renderOverlayKeySvg(store, 0, 1) ?? "";
  assert.ok(k0.includes("OPEN IN T3") && k0.includes("ENTER SECRET"));
  assert.ok(k1.includes("BACK") && k1.includes("SECRET"));
  assert.ok(!k4.includes("OPT 1"), "no empty OPT 1..4 tiles on secret prompt");

  // Panoramic touch strip shows SECRET INPUT + label + reason (never "Loading question…")
  const d0 = renderOverlayDialSvg(store, 0) ?? "";
  const d1 = renderOverlayDialSvg(store, 1) ?? "";
  assert.ok(d0.includes("SECRET INPUT"));
  assert.ok(d1.includes("Remote host sudo password"));
  assert.ok(d1.includes("SECRET · FILE"));
  assert.ok(!d0.includes("Loading question"));
  assert.ok(!d1.includes("Loading question"));

  // Key 1 (OPEN IN T3) and touch-strip tap both jump to thread in T3 Code
  await handleOverlayKeyPress(store, 0, 0, false, cb);
  await handleOverlayDialTapOrPress(store, 2, cb);
  assert.deepEqual(opened, ["t-sec", "t-sec"]);

  // Key 2 (BACK, right on originSlot = 1) closes the overlay
  await handleOverlayKeyPress(store, 1, 0, false, cb);
  assert.equal(store.getOverlay().kind, "none");

  // Opened from Key 1 (FLEET PULSE, originSlot = 0): BACK moves to Key 1, OPEN IN T3 to Key 2!
  assert.equal(store.openQuestionOverlay("t-sec", 0), true);
  assert.ok((renderOverlayKeySvg(store, 0, 0) ?? "").includes("BACK"));
  assert.ok((renderOverlayKeySvg(store, 1, 0) ?? "").includes("OPEN IN T3"));
  await handleOverlayKeyPress(store, 0, 0, false, cb);
  assert.equal(store.getOverlay().kind, "none");

  // MK.2 virtual top info row renders SECRET & REASON cards cleanly
  const mk2 = geometryFromDevice({ id: "dev-mk2-sec", type: 0, size: { columns: 5, rows: 3 } });
  assert.equal(store.openQuestionOverlay("t-sec", 1, mk2.deviceId), true);
  assert.ok((renderOverlayKeySvg(store, 0, 0, mk2) ?? "").includes("SECRET 1/1"));
  assert.ok((renderOverlayKeySvg(store, 2, 0, mk2) ?? "").includes("REASON"));
});

test("fast-path getTurnItem hydrates approvals, questions, and secrets before full projection loads", () => {
  const store = new T3Store();
  store.applyShellSnapshot(
    [{ id: "p-1", title: "app", workspaceRoot: "/tmp/app" }],
    [
      makeThread({
        id: "t-cmd",
        projectId: "p-1",
        title: "Deploy Checks",
        pendingRuntimeRequest: {
          id: "runtime-request:req-cmd-1",
          kind: "command",
          createdAt: "2026-12-03T18:00:00Z"
        }
      }),
      makeThread({
        id: "t-ag",
        projectId: "p-1",
        title: "Antigravity Build",
        pendingRuntimeRequest: {
          id: "runtime-request:req-ag-1",
          kind: "command",
          createdAt: "2026-12-03T18:00:01Z"
        }
      }),
      makeThread({
        id: "t-sec-fast",
        projectId: "p-1",
        title: "Secret Prompt",
        pendingRuntimeRequest: {
          id: "turn-item:secret-request:sr-fast",
          kind: "user_input",
          createdAt: "2026-12-03T18:00:02Z"
        }
      })
    ],
    false
  );

  // Secret request waits for 5ms getTurnItem first (does not eagerly fire 436KB getThreadProjection)
  const quickTargets = store.getQuickRequestTargets();
  assert.equal(quickTargets.length, 3);
  const cmdTarget = quickTargets.find((t) => t.threadId === "t-cmd");
  const secTarget = quickTargets.find((t) => t.threadId === "t-sec-fast");
  assert.equal(cmdTarget?.itemId, "turn-item:runtime-request:runtime-request%3Areq-cmd-1");
  assert.equal(secTarget?.itemId, "turn-item:secret-request:sr-fast");
  assert.deepEqual(
    store
      .getProjectionFetchTargets()
      .map((t) => t.threadId)
      .sort(),
    ["t-ag", "t-cmd"]
  );

  // 1. Command approval with real prompt hydrates immediately via quick item
  store.applyQuickRequestItem("t-cmd", "runtime-request:req-cmd-1", {
    id: cmdTarget!.itemId,
    type: "approval_request",
    requestId: "runtime-request:req-cmd-1",
    requestKind: "command",
    prompt: "git push --force origin main",
    reason: "Push rebased branch",
    options: [
      { decision: "accept", label: "Allow" },
      { decision: "acceptAlways", label: "Always" }
    ]
  });
  const cmdApproval = store.getPendingApprovalQueue().find((a) => a.threadId === "t-cmd");
  assert.equal(cmdApproval?.detailsLoaded, true);
  assert.equal(cmdApproval?.prompt, "git push --force origin main");
  assert.equal(cmdApproval?.dangerous, true);
  assert.equal(cmdApproval?.dangerReason, "FORCE PUSH");
  assert.equal(cmdApproval?.options?.length, 2);

  // 2. Generic provider placeholder ("Ran command" with nativeItemRef) waits for full projection
  //    for the command string while still exposing options
  store.applyQuickRequestItem("t-ag", "runtime-request:req-ag-1", {
    id: "turn-item:runtime-request:runtime-request%3Areq-ag-1",
    type: "approval_request",
    requestId: "runtime-request:req-ag-1",
    requestKind: "command",
    prompt: "Ran command",
    nativeItemRef: { driver: "antigravity", nativeId: "call_123" },
    options: [{ decision: "accept", label: "Allow once" }]
  });
  const agApproval = store.getPendingApprovalQueue().find((a) => a.threadId === "t-ag");
  assert.equal(agApproval?.detailsLoaded, false);
  assert.equal(agApproval?.prompt, undefined);
  assert.equal(agApproval?.options?.length, 1);

  // 3. Secret request hydrates completely from 5ms getTurnItem and skips full projection
  store.applyQuickRequestItem("t-sec-fast", "turn-item:secret-request:sr-fast", {
    id: "turn-item:secret-request:sr-fast",
    type: "secret_request",
    label: "NPM_TOKEN",
    reason: "Publish release package",
    delivery: "env",
    secretStatus: "pending"
  });
  const secItem = store.getPendingQuestionQueue().find((q) => q.threadId === "t-sec-fast");
  assert.equal(secItem?.inputKind, "secret");
  assert.equal(secItem?.detailsLoaded, true);
  assert.equal(secItem?.secretLabel, "NPM_TOKEN");
  assert.equal(secItem?.secretDelivery, "env");
  assert.ok(!store.getProjectionFetchTargets().some((t) => t.threadId === "t-sec-fast"));

  // 4. If getTurnItem returns null for a secret_request, fallback enables full projection fetch
  store.applyThreadUpdated(
    makeThread({
      id: "t-sec-fallback",
      projectId: "p-1",
      title: "Secret Fallback",
      pendingRuntimeRequest: {
        id: "turn-item:secret-request:sr-miss",
        kind: "user_input",
        createdAt: "2026-12-03T18:00:03Z"
      }
    }),
    "active"
  );
  assert.ok(!store.getProjectionFetchTargets().some((t) => t.threadId === "t-sec-fallback"));
  store.applyQuickRequestItem("t-sec-fallback", "turn-item:secret-request:sr-miss", null);
  assert.ok(store.getProjectionFetchTargets().some((t) => t.threadId === "t-sec-fallback"));
});

test("stale in-flight projection and external request resolution never leave resolved requests in queue", () => {
  const store = new T3Store();
  const baseThread = makeThread({
    id: "t-chain",
    projectId: "p-1",
    title: "Chained Approvals",
    pendingRuntimeRequest: {
      id: "req-1",
      kind: "command",
      createdAt: "2026-12-03T18:10:00Z"
    }
  });
  store.applyShellSnapshot([{ id: "p-1", title: "app", workspaceRoot: "/tmp/app" }], [baseThread], false);
  assert.deepEqual(store.getProjectionFetchTargets(), [{ threadId: "t-chain", requestId: "req-1" }]);

  // Before req-1's projection returns, req-2 arrives on the same thread
  store.applyThreadUpdated(
    {
      ...baseThread,
      pendingRuntimeRequest: {
        id: "req-2",
        kind: "command",
        createdAt: "2026-12-03T18:10:05Z"
      }
    },
    "active"
  );

  // Stale projection for req-1 (captured while req-1 was STILL pending!) arrives late with fetchedRequestKey="req-1"
  store.applyThreadProjection(
    "t-chain",
    {
      runtimeRequests: [
        {
          id: "req-1",
          nodeId: "n1",
          kind: "command",
          status: "pending",
          responseCapability: { type: "live" },
          createdAt: "2026-12-03T18:10:00Z"
        }
      ],
      turnItems: [
        {
          id: "ti-1",
          type: "approval_request",
          requestId: "req-1",
          requestKind: "command",
          prompt: "stale command"
        }
      ]
    },
    "req-1"
  );

  // Stale req-1 MUST be discarded (no duplicate req-1!) and req-2 MUST remain queued & scheduled for fetch
  const queueAfterStale = store.getPendingApprovalQueue();
  assert.equal(queueAfterStale.length, 1);
  assert.equal(queueAfterStale[0]?.requestId, "req-2");
  assert.deepEqual(store.getProjectionFetchTargets(), [{ threadId: "t-chain", requestId: "req-2" }]);

  // Fresh projection for req-2 + a simultaneous req-3 lands
  store.applyThreadProjection(
    "t-chain",
    {
      runtimeRequests: [
        {
          id: "req-2",
          nodeId: "n2",
          kind: "command",
          status: "pending",
          responseCapability: { type: "live" },
          createdAt: "2026-12-03T18:10:05Z"
        },
        {
          id: "req-3",
          nodeId: "n3",
          kind: "command",
          status: "pending",
          responseCapability: { type: "live" },
          createdAt: "2026-12-03T18:10:06Z"
        }
      ],
      turnItems: [
        {
          id: "ti-2",
          type: "approval_request",
          requestId: "req-2",
          requestKind: "command",
          prompt: "npm run build"
        },
        {
          id: "ti-3",
          type: "approval_request",
          requestId: "req-3",
          requestKind: "command",
          prompt: "npm test"
        }
      ]
    },
    "req-2"
  );
  assert.deepEqual(
    store.getPendingApprovalQueue().map((a) => a.requestId),
    ["req-2", "req-3"]
  );
  assert.deepEqual(store.getProjectionFetchTargets(), []);

  // If req-2 is resolved externally in T3 Code app (so thread now points at req-3),
  // the cached projection MUST be invalidated so resolved req-2 never lingers at the head of the queue!
  store.applyThreadUpdated(
    {
      ...baseThread,
      pendingRuntimeRequest: {
        id: "req-3",
        kind: "command",
        createdAt: "2026-12-03T18:10:06Z"
      }
    },
    "active"
  );
  assert.deepEqual(
    store.getPendingApprovalQueue().map((a) => a.requestId),
    ["req-3"]
  );
  assert.deepEqual(store.getProjectionFetchTargets(), [{ threadId: "t-chain", requestId: "req-3" }]);

  // And if req-3 resolves externally (pendingRuntimeRequest=null), a late in-flight projection
  // for req-3 still marked "pending" MUST also be discarded!
  store.applyThreadUpdated({ ...baseThread, pendingRuntimeRequest: null }, "active");
  store.applyThreadProjection(
    "t-chain",
    {
      runtimeRequests: [
        {
          id: "req-3",
          nodeId: "n3",
          kind: "command",
          status: "pending",
          responseCapability: { type: "live" },
          createdAt: "2026-12-03T18:10:06Z"
        }
      ],
      turnItems: []
    },
    "req-3"
  );
  assert.equal(store.getPendingApprovalQueue().length, 0);
});

test("optimistic approval suppresses zombie thread.updated echoes and restores on RPC failure", async () => {
  const store = new T3Store();
  const threadWithReq = makeThread({
    id: "t-zombie",
    projectId: "p-1",
    title: "Zombie Guard",
    pendingRuntimeRequest: {
      id: "req-z1",
      kind: "command",
      createdAt: "2026-12-03T18:20:00Z"
    }
  });
  store.applyShellSnapshot([{ id: "p-1", title: "app", workspaceRoot: "/tmp/app" }], [threadWithReq], false);
  store.applyThreadProjection(
    "t-zombie",
    {
      runtimeRequests: [
        {
          id: "req-z1",
          nodeId: "n1",
          kind: "command",
          status: "pending",
          responseCapability: { type: "live" },
          createdAt: "2026-12-03T18:20:00Z"
        }
      ],
      turnItems: [
        {
          id: "ti-z1",
          type: "approval_request",
          requestId: "req-z1",
          requestKind: "command",
          prompt: "echo ok"
        }
      ]
    },
    "req-z1"
  );

  assert.equal(store.openApprovalOverlay("t-zombie", 1), true);
  let rejectRpc!: (err: Error) => void;
  const cb: SurfaceDispatchCallbacks = {
    approveRequest: () =>
      new Promise<void>((_res, rej) => {
        rejectRpc = rej;
      }),
    respondToUserInput: async () => {},
    dismissUserInput: async () => {},
    sendPrompt: async () => {},
    snoozeThreadUntil: async () => {},
    unsnoozeThread: async () => {},
    settleToggle: async () => {},
    pinToggle: async () => {},
    markThreadUnread: async () => {},
    interruptOrStop: async () => {},
    createAndOpenThread: async () => {},
    openThread: () => {},
    openUrl: () => {},
    resync: async () => {}
  };

  // Press APPROVE (col 1, row 0) — immediately resolved locally
  const pendingPress = handleOverlayKeyPress(store, 1, 0, false, cb);
  assert.equal(store.getOverlay().kind, "none");
  assert.equal(store.getPendingApprovalQueue().length, 0);

  // Stale thread.updated arrives while RPC is still in flight — MUST NOT resurrect req-z1 or trigger refetch
  store.applyThreadUpdated(
    { ...threadWithReq, updatedAt: "2026-12-03T18:20:01Z" },
    "active"
  );
  assert.equal(store.getPendingApprovalQueue().length, 0);
  assert.equal(store.getThreadById("t-zombie")?.pendingRuntimeRequest, null);
  assert.deepEqual(store.getProjectionFetchTargets(), []);

  // If the RPC rejects, unmarkRequestResolvedLocally immediately restores req-z1
  rejectRpc(new Error("RPC timeout"));
  await assert.rejects(pendingPress, /RPC timeout/);
  assert.equal(store.getToast("approve")?.label, "FAILED");
  assert.equal(store.getPendingApprovalQueue().length, 1);
  assert.equal(store.getPendingApprovalQueue()[0]?.requestId, "req-z1");
  assert.deepEqual(store.getProjectionFetchTargets(), [{ threadId: "t-zombie", requestId: "req-z1" }]);
});

test("large 700-thread fleet caches filtered views and avoids busting approval queue on unrelated updates", () => {
  const store = new T3Store();
  const threads: ThreadShell[] = [];
  for (let i = 0; i < 700; i += 1) {
    threads.push(
      makeThread({
        id: `t-bg-${i}`,
        projectId: "p-1",
        title: `Background Thread ${i}`,
        status: i < 5 ? "running" : "completed",
        activeRunId: i < 5 ? `run-${i}` : null,
        updatedAt: new Date(Date.parse("2026-12-03T12:00:00Z") + i * 1000).toISOString()
      })
    );
  }
  threads.push(
    makeThread({
      id: "t-pending-1",
      projectId: "p-1",
      title: "Approval Needed",
      pendingRuntimeRequest: {
        id: "req-big-1",
        kind: "command",
        createdAt: "2026-12-03T18:30:00Z"
      }
    })
  );
  store.applyShellSnapshot([{ id: "p-1", title: "fleet", workspaceRoot: "/tmp/fleet" }], threads, false);

  const initialQueue = store.getPendingApprovalQueue();
  assert.equal(initialQueue.length, 1);
  const initialFiltered = store.getFilteredThreads("active");
  const initialStats = store.getFleetStats();
  assert.strictEqual(store.getFilteredThreads("active"), initialFiltered, "filtered threads cached");
  assert.strictEqual(store.getFleetStats(), initialStats, "fleet stats cached");

  // Unrelated background thread update invalidates thread list cache, keeps approval queue cache intact,
  // and emits with "background" priority (while approval arrivals emit "immediate")
  const priorities: string[] = [];
  const unsub = store.subscribe((p) => priorities.push(p));
  store.applyThreadUpdated(
    { ...threads[0]!, updatedAt: "2026-12-03T18:35:00Z" },
    "active"
  );
  assert.strictEqual(
    store.getPendingApprovalQueue(),
    initialQueue,
    "unrelated thread update preserves approvalQueueCache"
  );
  assert.notStrictEqual(
    store.getFilteredThreads("active"),
    initialFiltered,
    "thread update invalidates filtered threads cache"
  );
  assert.deepEqual(priorities, ["background"]);

  store.applyThreadUpdated(
    {
      ...threads[1]!,
      pendingRuntimeRequest: {
        id: "req-big-2",
        kind: "command",
        createdAt: "2026-12-03T18:36:00Z"
      }
    },
    "active"
  );
  assert.deepEqual(priorities, ["background", "immediate"]);
  unsub();
});
