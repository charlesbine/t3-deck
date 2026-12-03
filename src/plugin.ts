import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import streamDeck, {
  action,
  type DialAction,
  type DialDownEvent,
  type DialRotateEvent,
  type DialUpEvent,
  type DidReceiveSettingsEvent,
  type KeyAction,
  type KeyDownEvent,
  type KeyUpEvent,
  SingletonAction,
  type TouchTapEvent,
  type WillAppearEvent,
  type WillDisappearEvent
} from "@elgato/streamdeck";
import {
  renderApproveKey,
  renderFleetAttentionKey,
  renderModeEffortDialCanvas,
  renderModeEffortKey,
  renderModelDialCanvas,
  renderModelKey,
  renderNewThreadKey,
  renderOpenThreadKey,
  renderQuickPromptDialCanvas,
  renderQuickPromptKey,
  renderSettlePinKey,
  renderSnoozeDialCanvas,
  renderSnoozeSyncKey,
  renderStopDenyKey,
  renderThreadDialCanvas,
  renderThreadKey,
  renderThreadSlotKey,
  renderUsageDialCanvas,
  renderUsageKey,
  renderVoiceDialCanvas,
  renderVoiceKey,
  svgDataUri,
  type PanoramicFrame
} from "./render.js";
import {
  isApprovalRequest,
  isQuestionRequest,
  isThreadRunning,
  isThreadSettled,
  isThreadSnoozed,
  normalizeOptionSelections,
  primaryPullRequest,
  QUICK_PROMPT_PRESETS,
  resolveReasoningValue,
  RUNTIME_MODE_ORDER,
  T3Store
} from "./store.js";
import {
  geometryFromDevice,
  getActivePanoramicFrame,
  handleOverlayDialRotate,
  handleOverlayDialTapOrPress,
  handleOverlayKeyPress,
  isFullGridPickerOverlay,
  keySlotForCoords,
  overlayKeyNeedsLongPress,
  renderOverlayDialSvg,
  renderOverlayKeySvg,
  type SurfaceDispatchCallbacks
} from "./surface.js";
import { T3Client, type VoiceStreamHandle } from "./t3-client.js";
import { defaultSpeechOptions, MicRecorder } from "./voice.js";
import type {
  NewThreadSettings,
  QuickPromptSettings,
  RuntimeMode,
  SurfaceGeometry
} from "./types.js";

const PLUGIN_ID = "com.charlesbine.t3-deck";
const LONG_PRESS_MS = 450;

function openUrl(url: string): void {
  const child = spawn("/usr/bin/open", [url], { detached: true, stdio: "ignore" });
  child.unref();
}

function openThreadInApp(envId: string | null, threadId: string): void {
  store.markCurrentAppThread(threadId);
  if (envId) {
    openUrl(`t3code://threads/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}`);
  } else {
    openUrl("t3code://app/");
  }
}

class LongPressTracker {
  private timers = new Map<string, NodeJS.Timeout>();
  private firedLong = new Set<string>();

  down(actionId: string, onLong: () => void | Promise<void>): void {
    this.clear(actionId);
    this.firedLong.delete(actionId);
    const timer = setTimeout(() => {
      this.timers.delete(actionId);
      this.firedLong.add(actionId);
      void onLong();
    }, LONG_PRESS_MS);
    this.timers.set(actionId, timer);
  }

  /** Marks an action that already fired on keyDown so its trailing keyUp is swallowed cleanly. */
  markConsumed(actionId: string): void {
    this.clear(actionId);
    this.firedLong.add(actionId);
  }

  /** Consumes a pending long-press release so releasing a key that opened an overlay won't tap inside it. */
  consumeLongRelease(actionId: string): boolean {
    if (this.firedLong.has(actionId)) {
      this.firedLong.delete(actionId);
      this.clear(actionId);
      return true;
    }
    return false;
  }

  up(actionId: string, onShort: () => void | Promise<void>): void {
    this.clear(actionId);
    if (this.firedLong.has(actionId)) {
      this.firedLong.delete(actionId);
      return;
    }
    void onShort();
  }

  clear(actionId: string): void {
    const timer = this.timers.get(actionId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(actionId);
    }
  }

  cancel(actionId: string): void {
    this.clear(actionId);
    this.firedLong.delete(actionId);
  }
}

const store = new T3Store();
const pressTracker = new LongPressTracker();
const fetchingQuickItems = new Set<string>();
const fetchingProjectionReqByThread = new Map<string, string>();
const projectionRetryTimers = new Map<string, NodeJS.Timeout>();
const fetchingTurnItems = new Set<string>();
const PROJECTION_RETRY_DELAY_MS = 2_000;

function clearProjectionRetries(): void {
  for (const timer of projectionRetryTimers.values()) {
    clearTimeout(timer);
  }
  projectionRetryTimers.clear();
}

const client = new T3Client(
  {
    onConnectionChange: (state, detail) => {
      if (state !== "connected") {
        clearProjectionRetries();
      }
      store.setConnection(state, detail);
    },
    onConfigSnapshot: (cfg) => store.applyConfigSnapshot(cfg),
    onProvidersUpdated: (providers) => store.applyProvidersUpdated(providers),
    onSettingsUpdated: (settings) => store.applySettingsUpdated(settings),
    onPeerLinksUpdated: (links) => store.applyPeerLinksUpdated(links),
    onUsageLimitSourcesUpdated: (sources) => store.applyUsageLimitSourcesUpdated(sources),
    onShellSnapshot: (projects, threads, isEnrichment) => {
      store.applyShellSnapshot(projects, threads, isEnrichment);
      if (!isEnrichment) syncBackgroundData();
    },
    onProjectUpdated: (project) => store.applyProjectUpdated(project),
    onProjectRemoved: (projectId) => store.applyProjectRemoved(projectId),
    onThreadUpdated: (thread, location) => {
      store.applyThreadUpdated(thread, location);
      if (thread.pendingRuntimeRequest) syncBackgroundData();
    },
    onThreadRemoved: (threadId) => store.applyThreadRemoved(threadId)
  },
  {
    logger: (level, msg) => {
      if (level === "error") streamDeck.logger.error(msg);
      else if (level === "warn") streamDeck.logger.warn(msg);
      else streamDeck.logger.info(msg);
    }
  }
);

const surfaceCallbacks: SurfaceDispatchCallbacks = {
  approveRequest: (threadId, requestId, decision) =>
    client.approveRequest(threadId, requestId, decision),
  respondToUserInput: (threadId, requestId, answers) =>
    client.respondToUserInput(threadId, requestId, answers),
  dismissUserInput: (threadId, requestId) => client.dismissUserInput(threadId, requestId),
  sendPrompt: async (threadId, text, mode) => {
    const thread = store.getThreadById(threadId);
    await client.sendQuickMessage(threadId, text, mode, thread?.activeRunId ?? null);
  },
  snoozeThreadUntil: (threadId, iso) => client.snoozeThreadUntil(threadId, iso),
  unsnoozeThread: (threadId) => client.unsnoozeThread(threadId),
  settleToggle: async (threadId) => {
    const thread = store.getThreadById(threadId);
    if (!thread) return;
    if (isThreadSettled(thread)) {
      store.applyOptimisticThreadPatch(threadId, { settledOverride: "active", settledAt: null });
      store.setToast("settle", "UNSETTLED", "#38BDF8");
      await client.unsettleThread(threadId);
    } else {
      store.applyOptimisticThreadPatch(threadId, {
        settledOverride: "settled",
        settledAt: new Date().toISOString()
      });
      store.setToast("settle", "SETTLED", "#10B981");
      await client.settleThread(threadId);
    }
  },
  pinToggle: async (threadId) => {
    const thread = store.getThreadById(threadId);
    if (!thread) return;
    if (thread.pinnedAt) {
      store.applyOptimisticThreadPatch(threadId, { pinnedAt: null });
      store.setToast("settle", "UNPINNED", "#94A3B8");
      await client.unpinThread(threadId);
    } else {
      store.applyOptimisticThreadPatch(threadId, { pinnedAt: new Date().toISOString() });
      store.setToast("settle", "PINNED ★", "#F59E0B");
      await client.pinThread(threadId);
    }
  },
  markThreadUnread: (threadId) => client.markThreadUnread(threadId),
  interruptOrStop: async (threadId) => {
    const thread = store.getThreadById(threadId);
    const runId = thread?.activeRunId ?? thread?.latestRunId;
    if (thread && runId && isThreadRunning(thread)) {
      store.setToast("stop", "STOPPED", "#EF4444");
      await client.interruptRun(thread.id, runId);
    }
  },
  setModelSelection: (threadId, modelSelection) =>
    client.setModelSelection(threadId, modelSelection),
  setRuntimeMode: (threadId, runtimeMode) => client.setRuntimeMode(threadId, runtimeMode),
  setInteractionMode: (threadId, interactionMode) =>
    client.setInteractionMode(threadId, interactionMode),
  createAndOpenThread: async (input) => {
    const threadId = await client.createThread(input);
    store.focusThread(threadId);
    openThreadInApp(store.environmentId, threadId);
  },
  openThread: (threadId) => openThreadInApp(store.environmentId, threadId),
  openUrl: (url) => openUrl(url),
  resync: () => client.reconnectNow(),
  startVoice: (deviceId, originSlot, opts) => voiceSessions.start(deviceId, originSlot, opts),
  stopVoice: (deviceId) => voiceSessions.stop(deviceId),
  cancelVoice: (deviceId) => voiceSessions.cancel(deviceId),
  downloadVoiceModel: (deviceId, modelId) => voiceSessions.downloadModel(deviceId, modelId)
};

interface ActiveVoiceSession {
  recorder: MicRecorder | null;
  stream: VoiceStreamHandle | null;
  cloudProvider?: "openai" | "xai" | "openrouter";
  baseDraft: string;
  lastUiUpdateAt: number;
  downloadPoller: NodeJS.Timeout | null;
}

class VoiceSessionManager {
  private sessions = new Map<string, ActiveVoiceSession>();

  private cleanup(deviceId: string): void {
    const active = this.sessions.get(deviceId);
    if (!active) return;
    if (active.downloadPoller) clearInterval(active.downloadPoller);
    active.recorder?.abort();
    active.stream?.abort();
    this.sessions.delete(deviceId);
  }

  cancel(deviceId: string): void {
    this.cleanup(deviceId);
  }

  async downloadModel(deviceId: string, modelId: string): Promise<void> {
    const ov = store.getOverlay(deviceId);
    if (ov.kind !== "voice") return;
    store.updateVoiceOverlay(deviceId, { phase: "downloading", modelId });
    try {
      await client.downloadVoiceModel(modelId);
    } catch (err) {
      store.updateVoiceOverlay(deviceId, {
        phase: "error",
        errorMessage: `Download failed: ${String(err).slice(0, 100)}`
      });
      return;
    }

    // Poll /api/voice/status until ready, then automatically begin listening!
    const existing = this.sessions.get(deviceId);
    if (existing?.downloadPoller) clearInterval(existing.downloadPoller);
    const poller = setInterval(() => {
      void (async () => {
        const cur = store.getOverlay(deviceId);
        if (cur.kind !== "voice" || cur.phase !== "downloading") {
          clearInterval(poller);
          return;
        }
        try {
          const st = await client.getVoiceStatus();
          if (st.state === "ready" || st.state === "loaded" || st.state === "unloaded") {
            clearInterval(poller);
            await this.start(deviceId, cur.originSlot, {
              autoSend: cur.autoSend,
              sendMode: cur.sendMode,
              usePostProcess: cur.usePostProcess
            });
          } else if (st.state === "missing-model") {
            clearInterval(poller);
            store.updateVoiceOverlay(deviceId, {
              phase: "missing-model",
              modelId: st.modelId,
              modelName: st.model
            });
          }
        } catch {
          // keep polling
        }
      })();
    }, 2_000);
    poller.unref?.();
    this.sessions.set(deviceId, {
      recorder: null,
      stream: null,
      baseDraft: "",
      lastUiUpdateAt: 0,
      downloadPoller: poller
    });
  }

  async start(
    deviceId: string,
    originSlot: number,
    opts: {
      append?: boolean;
      autoSend?: boolean;
      sendMode?: "auto" | "steer" | "queue";
      usePostProcess?: boolean;
    } = {}
  ): Promise<void> {
    const prevOv = store.getOverlay(deviceId);
    const baseDraft =
      opts.append && prevOv.kind === "voice" ? prevOv.draftText.trim() : "";
    this.cleanup(deviceId);

    const thread = store.getFocusedThread();
    if (!thread) return;

    store.openVoiceOverlay(originSlot, deviceId, {
      threadId: thread.id,
      autoSend: opts.autoSend ?? (prevOv.kind === "voice" ? prevOv.autoSend : false),
      sendMode: opts.sendMode ?? (prevOv.kind === "voice" ? prevOv.sendMode : "auto"),
      usePostProcess:
        opts.usePostProcess ?? (prevOv.kind === "voice" ? prevOv.usePostProcess : false),
      existingDraft: baseDraft,
      phase: "listening"
    });

    // 1. Inspect T3 Code's built-in voice status & cloud speech keys
    let cloudProvider: "openai" | "xai" | "openrouter" | undefined;
    let canStreamLocal = false;
    try {
      const [status, cloudKeys] = await Promise.all([
        client.getVoiceStatus(),
        client.getVoiceCloudKeys()
      ]);
      const localReady =
        status.supported &&
        status.state !== "missing-model" &&
        status.state !== "downloading" &&
        status.state !== "unsupported";

      if (localReady) {
        canStreamLocal = status.supportsStreaming !== false;
        if (status.state === "unloaded") {
          void client.prepareVoiceModel().catch(() => {});
        }
      } else if (cloudKeys.openai) {
        cloudProvider = "openai";
      } else if (cloudKeys.xai) {
        cloudProvider = "xai";
      } else if (cloudKeys.openrouter) {
        cloudProvider = "openrouter";
      } else if (status.state === "downloading") {
        store.updateVoiceOverlay(deviceId, {
          phase: "downloading",
          modelId: status.modelId,
          modelName: status.model
        });
        return;
      } else {
        store.updateVoiceOverlay(deviceId, {
          phase: "missing-model",
          modelId: status.modelId,
          modelName: status.model
        });
        return;
      }
    } catch (err) {
      store.updateVoiceOverlay(deviceId, {
        phase: "error",
        errorMessage: `T3 Voice unavailable: ${String(err).slice(0, 100)}`
      });
      return;
    }

    const session: ActiveVoiceSession = {
      recorder: null,
      stream: null,
      cloudProvider,
      baseDraft,
      lastUiUpdateAt: 0,
      downloadPoller: null
    };
    this.sessions.set(deviceId, session);

    const speechOpts = defaultSpeechOptions();

    // 2. Open T3 live streaming WebSocket (/ws/voice) when local streaming is available
    if (canStreamLocal && !cloudProvider) {
      try {
        session.stream = await client.openVoiceStream(speechOpts, {
          onUpdate: (committed, tentative) => {
            if (this.sessions.get(deviceId) !== session) return;
            const joinedCommitted = [session.baseDraft, committed.trim()]
              .filter(Boolean)
              .join(" ");
            store.updateVoiceOverlay(deviceId, {
              committed: joinedCommitted,
              tentative: tentative.trim()
            });
          },
          onError: (message) => {
            streamDeck.logger.warn(`T3 voice stream warning: ${message}`);
          }
        });
      } catch (err) {
        streamDeck.logger.warn(`WS /ws/voice fallback to batch transcribe: ${String(err)}`);
        session.stream = null;
      }
    }

    // Check session wasn't cancelled while opening WS
    if (this.sessions.get(deviceId) !== session) {
      session.stream?.abort();
      return;
    }

    // 3. Start local microphone capture (16kHz mono Float32 LE PCM)
    try {
      const recorder = new MicRecorder({
        onChunk: (pcm, level, durationSec) => {
          if (this.sessions.get(deviceId) !== session) return;
          session.stream?.sendChunk(pcm);
          const now = Date.now();
          if (now - session.lastUiUpdateAt >= 220) {
            session.lastUiUpdateAt = now;
            store.updateVoiceOverlay(deviceId, { level, durationSec });
          }
        },
        onError: (message) => {
          if (this.sessions.get(deviceId) !== session) return;
          this.cleanup(deviceId);
          store.updateVoiceOverlay(deviceId, { phase: "error", errorMessage: message });
        }
      });
      session.recorder = recorder;
      recorder.start();
    } catch (err) {
      this.cleanup(deviceId);
      store.updateVoiceOverlay(deviceId, {
        phase: "error",
        errorMessage: err instanceof Error ? err.message : String(err)
      });
    }
  }

  async stop(deviceId: string): Promise<void> {
    const session = this.sessions.get(deviceId);
    const ov = store.getOverlay(deviceId);
    if (!session || ov.kind !== "voice" || ov.phase !== "listening") return;

    store.updateVoiceOverlay(deviceId, { phase: "transcribing", level: 0 });

    try {
      const captured = session.recorder
        ? await session.recorder.stop()
        : { pcm: new Uint8Array(0), durationSec: ov.durationSec };
      session.recorder = null;

      let rawText = "";
      if (session.stream) {
        try {
          rawText = await session.stream.finish();
        } catch (err) {
          streamDeck.logger.warn(`WS finish failed, falling back to batch transcribe: ${String(err)}`);
          session.stream.abort();
          session.stream = null;
          if (captured.pcm.byteLength > 0) {
            rawText = await client.transcribeVoiceBatch(
              captured.pcm,
              defaultSpeechOptions(),
              session.cloudProvider
            );
          }
        }
      } else if (captured.pcm.byteLength > 0) {
        rawText = await client.transcribeVoiceBatch(
          captured.pcm,
          defaultSpeechOptions(),
          session.cloudProvider
        );
      }

      this.sessions.delete(deviceId);

      // Re-check overlay wasn't closed mid-transcription
      const curOv = store.getOverlay(deviceId);
      if (curOv.kind !== "voice") return;

      let cleaned = rawText.trim();
      if (cleaned && curOv.usePostProcess) {
        try {
          cleaned = await client.postProcessVoiceTranscript(cleaned, session.baseDraft);
        } catch {
          // keep raw transcript on post-process error
        }
      }

      const finalDraft = [session.baseDraft, cleaned].filter(Boolean).join(" ").trim();
      if (curOv.autoSend && finalDraft) {
        const thread = store.getThreadById(curOv.threadId) ?? store.getFocusedThread();
        if (thread) {
          store.updateVoiceOverlay(deviceId, {
            phase: "sending",
            draftText: finalDraft,
            durationSec: captured.durationSec
          });
          await client.sendQuickMessage(thread.id, finalDraft, curOv.sendMode, thread.activeRunId);
          store.setToast("voice", thread.activeRunId ? "STEERED" : "VOICE SENT", "#10B981", 1200);
          store.closeOverlay(deviceId);
          return;
        }
      }

      store.updateVoiceOverlay(deviceId, {
        phase: "draft",
        committed: finalDraft,
        tentative: "",
        draftText: finalDraft,
        durationSec: captured.durationSec,
        scrollLine: 0
      });
    } catch (err) {
      this.cleanup(deviceId);
      store.updateVoiceOverlay(deviceId, {
        phase: "error",
        errorMessage: err instanceof Error ? err.message : String(err)
      });
    }
  }
}

const voiceSessions = new VoiceSessionManager();

let flushGeometryCache: Map<string, SurfaceGeometry> | null = null;
let flushFrameCache: Map<string, PanoramicFrame | null> | null = null;

function geometryForAction(actionObj: {
  device?: { id?: string; type?: number; size?: { columns?: number; rows?: number } };
}): SurfaceGeometry {
  const deviceId = actionObj.device?.id || "default";
  const cached = flushGeometryCache?.get(deviceId);
  if (cached) return cached;

  const base = geometryFromDevice(actionObj.device);
  const ov = store.getOverlay(base.deviceId);
  if (ov.kind === "none") {
    flushGeometryCache?.set(deviceId, base);
    return base;
  }

  // Discover all currently visible T3 Deck keys on this device so mixed pages (e.g. 3 T3 buttons
  // next to Spotify/OBS) AND XL / Plus XL Fleet Walls work seamlessly!
  const visibleSlots = new Set<number>();
  const isLargeFleetDeck = base.cols >= 8 && base.rows >= 4;
  const fullGridPicker = isFullGridPickerOverlay(ov.kind);

  for (const refresher of allRefreshers) {
    const isSlotWall = refresher === threadSlotAction;
    refresher.actions.forEach((a) => {
      if (!a.isKey() || !a.coordinates) return;
      if ((a.device?.id || "default") !== base.deviceId) return;
      // On XL / Plus XL focused overlays, keep right-hand Thread Slot Fleet Wall (col >= 4) live!
      if (isLargeFleetDeck && !fullGridPicker && isSlotWall && a.coordinates.column >= 4) {
        return;
      }
      visibleSlots.add(a.coordinates.row * base.cols + a.coordinates.column);
    });
  }

  const sorted = Array.from(visibleSlots).sort((a, b) => a - b);
  const result =
    sorted.length > 0 && sorted.length < base.cols * base.rows
      ? { ...base, activeKeySlots: sorted }
      : base;
  flushGeometryCache?.set(deviceId, result);
  return result;
}

function keySlot(
  actionObj: {
    isKey(): boolean;
    coordinates?: { column: number; row: number };
    device?: { id?: string; type?: number; size?: { columns?: number; rows?: number } };
  },
  fallback: number
): number {
  const c = actionObj.isKey() ? actionObj.coordinates : undefined;
  return c ? keySlotForCoords(c.column, c.row, geometryForAction(actionObj)) : fallback;
}

const lastSentSvgByAction = new Map<string, string>();

function setKeySvg(key: KeyAction, svg: string): Promise<void> {
  if (lastSentSvgByAction.get(key.id) === svg) return Promise.resolve();
  lastSentSvgByAction.set(key.id, svg);
  return key.setImage(svgDataUri(svg)).catch((err) => {
    lastSentSvgByAction.delete(key.id);
    throw err;
  });
}

function setDialSvg(dial: DialAction, svg: string): Promise<void> {
  if (lastSentSvgByAction.get(dial.id) === svg) return Promise.resolve();
  lastSentSvgByAction.set(dial.id, svg);
  return dial.setFeedback({ canvas: svgDataUri(svg) }).catch((err) => {
    lastSentSvgByAction.delete(dial.id);
    throw err;
  });
}

function renderKeySurface(key: KeyAction, baseSvg: () => string): Promise<void> {
  try {
    const geom = geometryForAction(key);
    if (store.getOverlay(geom.deviceId).kind !== "none" && key.coordinates) {
      const ovSvg = renderOverlayKeySvg(store, key.coordinates.column, key.coordinates.row, geom);
      if (ovSvg) return setKeySvg(key, ovSvg);
    }
    return setKeySvg(key, baseSvg());
  } catch (err) {
    streamDeck.logger.error(`renderKeySurface failed (${key.manifestId}): ${String(err)}`);
    return Promise.resolve();
  }
}

function renderDialSurface(dial: DialAction, baseSvg: () => string): Promise<void> {
  try {
    const geom = geometryForAction(dial);
    if (store.getOverlay(geom.deviceId).kind !== "none") {
      let frame: PanoramicFrame | null;
      if (flushFrameCache?.has(geom.deviceId)) {
        frame = flushFrameCache.get(geom.deviceId) ?? null;
      } else {
        frame = getActivePanoramicFrame(store, geom);
        flushFrameCache?.set(geom.deviceId, frame);
      }
      const ovSvg = renderOverlayDialSvg(store, dial.coordinates.column, geom, frame);
      if (ovSvg) return setDialSvg(dial, ovSvg);
    }
    return setDialSvg(dial, baseSvg());
  } catch (err) {
    streamDeck.logger.error(`renderDialSurface failed (${dial.manifestId}): ${String(err)}`);
    return Promise.resolve();
  }
}

function routeOverlayKeyDown(ev: KeyDownEvent): boolean {
  const geom = geometryForAction(ev.action);
  const ov = store.getOverlay(geom.deviceId);
  if (ov.kind === "none") return false;
  if (!ev.action.isKey() || !ev.action.coordinates) return false;
  const { column, row } = ev.action.coordinates;
  const fullSlot = row * geom.cols + column;
  if (geom.activeKeySlots && !geom.activeKeySlots.includes(fullSlot)) {
    return false; // Key sits outside overlay zone (e.g. Live Fleet Wall on XL/Plus XL)
  }
  if (!overlayKeyNeedsLongPress(store, column, row, geom)) {
    pressTracker.markConsumed(ev.action.id);
    void handleOverlayKeyPress(store, column, row, false, surfaceCallbacks, geom).catch((err) => {
      streamDeck.logger.error(`overlay key failed: ${String(err)}`);
      void ev.action.showAlert();
    });
    return true;
  }
  pressTracker.down(ev.action.id, async () => {
    try {
      await handleOverlayKeyPress(store, column, row, true, surfaceCallbacks, geom);
    } catch (err) {
      streamDeck.logger.error(`overlay long key failed: ${String(err)}`);
      await ev.action.showAlert();
    }
  });
  return true;
}

function routeOverlayKeyUp(ev: KeyUpEvent): boolean {
  if (pressTracker.consumeLongRelease(ev.action.id)) return true;
  const geom = geometryForAction(ev.action);
  const ov = store.getOverlay(geom.deviceId);
  if (ov.kind === "none") return false;
  if (!ev.action.isKey() || !ev.action.coordinates) return false;
  const { column, row } = ev.action.coordinates;
  const fullSlot = row * geom.cols + column;
  if (geom.activeKeySlots && !geom.activeKeySlots.includes(fullSlot)) {
    return false; // Key sits outside overlay zone (e.g. Live Fleet Wall on XL/Plus XL)
  }
  pressTracker.up(ev.action.id, async () => {
    try {
      await handleOverlayKeyPress(store, column, row, false, surfaceCallbacks, geom);
    } catch (err) {
      streamDeck.logger.error(`overlay key failed: ${String(err)}`);
      await ev.action.showAlert();
    }
  });
  return true;
}

function routeOverlayDialRotate(ev: DialRotateEvent): boolean {
  const geom = geometryForAction(ev.action);
  if (store.getOverlay(geom.deviceId).kind === "none") return false;
  return handleOverlayDialRotate(store, ev.action.coordinates.column, ev.payload.ticks, geom);
}

function routeOverlayDialTapOrPress(dial: DialAction): boolean {
  const geom = geometryForAction(dial);
  if (store.getOverlay(geom.deviceId).kind === "none") return false;
  void handleOverlayDialTapOrPress(store, dial.coordinates.column, surfaceCallbacks, geom).catch(
    (err) => {
      streamDeck.logger.error(`overlay dial action failed: ${String(err)}`);
      void dial.showAlert();
    }
  );
  return true;
}

function syncBackgroundData(): void {
  if (!client.isConnected) return;

  // 0. Fast-path (~5ms): fetch the single request turn item directly via `getTurnItem` so
  // command/file-change prompts, questions, and secret prompts render immediately without
  // waiting 1-7s for the full thread projection payload.
  for (const { threadId, requestId, itemId } of store.getQuickRequestTargets()) {
    const key = `${threadId}::${requestId}`;
    if (fetchingQuickItems.has(key)) continue;
    fetchingQuickItems.add(key);
    void client
      .getTurnItem(threadId, itemId)
      .then((item) => {
        store.applyQuickRequestItem(threadId, requestId, item);
        if (!item) syncBackgroundData();
      })
      .catch(() => {
        store.applyQuickRequestItem(threadId, requestId, null);
        syncBackgroundData();
      })
      .finally(() => {
        fetchingQuickItems.delete(key);
      });
  }

  // 1. Fetch full thread projection on demand whenever a pending approval/question arrives
  // (hydrates detailItem inputs/diffs, subagents, and multi-request lists; skips secret_request
  // once already hydrated by step 0).
  for (const { threadId, requestId } of store.getProjectionFetchTargets()) {
    if (fetchingProjectionReqByThread.has(threadId)) continue;
    const retryKey = `${threadId}::${requestId}`;
    if (projectionRetryTimers.has(retryKey)) continue;
    fetchingProjectionReqByThread.set(threadId, requestId);
    const startedAt = performance.now();
    void client
      .getThreadProjection(threadId)
      .then((payload) => {
        const elapsedMs = performance.now() - startedAt;
        if (elapsedMs >= 500) {
          streamDeck.logger.warn(
            `Slow getThreadProjection(${threadId}) took ${Math.round(elapsedMs)}ms`
          );
        }
        store.applyThreadProjection(threadId, payload, requestId);
      })
      .catch((err) => {
        streamDeck.logger.warn(`getThreadProjection(${threadId}) failed: ${String(err)}`);
        if (client.isConnected && !projectionRetryTimers.has(retryKey)) {
          const timer = setTimeout(() => {
            projectionRetryTimers.delete(retryKey);
            syncBackgroundData();
          }, PROJECTION_RETRY_DELAY_MS);
          timer.unref?.();
          projectionRetryTimers.set(retryKey, timer);
        }
      })
      .finally(() => {
        if (fetchingProjectionReqByThread.get(threadId) === requestId) {
          fetchingProjectionReqByThread.delete(threadId);
        }
        // If a newer chained approval arrived on this thread while the older projection was
        // still in flight, kick off its fetch immediately.
        const currentReqId = store.getThreadById(threadId)?.pendingRuntimeRequest?.id;
        if (currentReqId && currentReqId !== requestId) {
          syncBackgroundData();
        }
      });
  }

  // 1b. Fetch full diff payload for pending file-change turn items (withheld on wire projections)
  for (const { threadId, itemId } of store.getTurnItemsNeedingDetailFetch()) {
    const key = `${threadId}::${itemId}`;
    if (fetchingTurnItems.has(key)) continue;
    fetchingTurnItems.add(key);
    void client
      .getTurnItem(threadId, itemId)
      .then((item) => {
        store.applyTurnItemDetail(threadId, item, itemId);
      })
      .catch((err) => {
        store.applyTurnItemDetail(threadId, null, itemId);
        streamDeck.logger.warn(`getTurnItem(${threadId}, ${itemId}) failed: ${String(err)}`);
      })
      .finally(() => {
        fetchingTurnItems.delete(key);
      });
  }

  // 2. Keep live AI prompt suggestion subscribed for the focused thread
  const focusedId = store.getFocusedThread()?.id ?? null;
  client.watchPromptSuggestion(focusedId, (suggestion) => {
    store.setPromptSuggestion(suggestion);
  });
}

// ============================================================
// KEY ACTIONS (4x2 Mission Control + Panoramic Overlays)
// ============================================================

@action({ UUID: `${PLUGIN_ID}.fleet-attention` })
class FleetAttentionAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isKey()) return this.render(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    const slot = keySlot(ev.action, 0);
    const deviceId = geometryForAction(ev.action).deviceId;
    pressTracker.down(ev.action.id, () => {
      store.openFleetOverlay(slot, deviceId);
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    const slot = keySlot(ev.action, 0);
    const deviceId = geometryForAction(ev.action).deviceId;
    pressTracker.up(ev.action.id, async () => {
      if (store.connectionState !== "connected") {
        await client.reconnectNow();
        store.setToast("fleet", "RECONNECTING", "#38BDF8");
        return;
      }
      if (store.openApprovalOverlay(undefined, slot, deviceId)) return;
      if (store.openQuestionOverlay(undefined, slot, deviceId)) return;
      const target = store.getNextAttentionThread();
      if (!target) {
        store.openFleetOverlay(slot, deviceId);
        return;
      }
      store.focusThread(target.id);
      openThreadInApp(store.environmentId, target.id);
      store.setToast("fleet", "FOCUSED", "#38BDF8", 900);
    });
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.render(a);
    });
  }

  private render(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () =>
      renderFleetAttentionKey(
        store.getFleetStats(),
        store.connectionState === "connected",
        store.getToast("fleet")
      )
    );
  }
}

@action({ UUID: `${PLUGIN_ID}.approve` })
class ApproveAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isKey()) return this.render(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    const slot = keySlot(ev.action, 1);
    const deviceId = geometryForAction(ev.action).deviceId;
    // Open Approval/Question Inspector immediately on keyDown (no distinct hold action on base layer)
    // and mark consumed so releasing the key never accidentally fires CONFIRM inside the overlay.
    pressTracker.markConsumed(ev.action.id);
    const target = store.getActionableApprovalThread();
    if (!target || !target.pendingRuntimeRequest) {
      const focused = store.getFocusedThread();
      if (focused) openThreadInApp(store.environmentId, focused.id);
      else void ev.action.showAlert();
      return;
    }
    if (isQuestionRequest(target)) {
      store.openQuestionOverlay(target.id, slot, deviceId);
      return;
    }
    store.openApprovalOverlay(target.id, slot, deviceId);
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.consumeLongRelease(ev.action.id);
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.render(a);
    });
  }

  private render(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () =>
      renderApproveKey(
        store.getActionableApprovalThread(),
        store.getFocusedThread(),
        store.getToast("approve"),
        store.getPendingApprovalQueue().length
      )
    );
  }
}

@action({ UUID: `${PLUGIN_ID}.stop-deny` })
class StopDenyAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isKey()) return this.render(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    const approval = store.getActionableApprovalThread();
    if (approval && isApprovalRequest(approval) && approval.pendingRuntimeRequest) {
      const slot = keySlot(ev.action, 2);
      const deviceId = geometryForAction(ev.action).deviceId;
      pressTracker.markConsumed(ev.action.id);
      store.openApprovalOverlay(approval.id, slot, deviceId);
      return;
    }
    pressTracker.down(ev.action.id, async () => {
      const focused = store.getFocusedThread();
      if (!focused) {
        await ev.action.showAlert();
        return;
      }
      try {
        await client.forceStopThread(focused.id);
        store.setToast("stop", "FORCE KILLED", "#EF4444");
      } catch (err) {
        streamDeck.logger.error(`forceStopThread failed: ${String(err)}`);
        await ev.action.showAlert();
      }
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.up(ev.action.id, async () => {
      const approval = store.getActionableApprovalThread();
      if (approval && isApprovalRequest(approval) && approval.pendingRuntimeRequest) {
        const slot = keySlot(ev.action, 2);
        const deviceId = geometryForAction(ev.action).deviceId;
        // Open Approval Inspector so you can confirm which request you are declining
        store.openApprovalOverlay(approval.id, slot, deviceId);
        return;
      }

      const focused = store.getFocusedThread();
      const runId = focused?.activeRunId ?? focused?.latestRunId;
      if (!focused || !isThreadRunning(focused) || !runId) {
        await ev.action.showAlert();
        return;
      }
      try {
        await client.interruptRun(focused.id, runId);
        store.setToast("stop", "STOPPED", "#EF4444");
      } catch (err) {
        streamDeck.logger.error(`interruptRun failed: ${String(err)}`);
        await ev.action.showAlert();
      }
    });
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.render(a);
    });
  }

  private render(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () =>
      renderStopDenyKey(
        store.getActionableApprovalThread(),
        store.getFocusedThread(),
        store.getToast("stop")
      )
    );
  }
}

@action({ UUID: `${PLUGIN_ID}.settle-pin` })
class SettlePinAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isKey()) return this.render(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    const slot = keySlot(ev.action, 3);
    const deviceId = geometryForAction(ev.action).deviceId;
    pressTracker.down(ev.action.id, () => {
      store.openThreadToolsOverlay(slot, deviceId);
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.up(ev.action.id, async () => {
      const thread = store.getFocusedThread();
      if (!thread) {
        await ev.action.showAlert();
        return;
      }
      try {
        await surfaceCallbacks.settleToggle(thread.id);
      } catch (err) {
        streamDeck.logger.error(`settle toggle failed: ${String(err)}`);
        await ev.action.showAlert();
      }
    });
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.render(a);
    });
  }

  private render(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () =>
      renderSettlePinKey(store.getFocusedThread(), store.getToast("settle"))
    );
  }
}

@action({ UUID: `${PLUGIN_ID}.new-thread` })
class NewThreadAction extends SingletonAction<NewThreadSettings> {
  private settingsByAction = new Map<string, NewThreadSettings>();

  override onWillAppear(ev: WillAppearEvent<NewThreadSettings>): void | Promise<void> {
    this.settingsByAction.set(ev.action.id, ev.payload.settings ?? {});
    if (ev.action.isKey()) return this.render(ev.action);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.settingsByAction.delete(ev.action.id);
  }

  override onDidReceiveSettings(ev: DidReceiveSettingsEvent<NewThreadSettings>): void {
    this.settingsByAction.set(ev.action.id, ev.payload.settings ?? {});
    if (ev.action.isKey()) void this.render(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent<NewThreadSettings>): void {
    this.settingsByAction.set(ev.action.id, ev.payload.settings ?? {});
    if (routeOverlayKeyDown(ev)) return;
    const slot = keySlot(ev.action, 4);
    const deviceId = geometryForAction(ev.action).deviceId;
    const cfg = this.settingsByAction.get(ev.action.id) ?? {};
    const firstPicker = cfg.firstPicker ?? "project";
    const defaultMode = cfg.defaultInteractionMode === "plan" ? "plan" : "default";

    pressTracker.down(ev.action.id, () => {
      store.openNewChatBuilderOverlay(slot, firstPicker, defaultMode, deviceId);
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.up(ev.action.id, async () => {
      const cfg = this.settingsByAction.get(ev.action.id) ?? {};
      const defaultMode = cfg.defaultInteractionMode === "plan" ? "plan" : "default";
      const focused = store.getFocusedThread();
      const targetProj =
        (focused ? store.getProjectById(focused.projectId) : null) ?? store.getLaunchProjects()[0];
      if (!targetProj) {
        await ev.action.showAlert();
        return;
      }
      const modelSelection = store.getDefaultModelSelectionForProject(targetProj);
      if (!modelSelection) {
        await ev.action.showAlert();
        return;
      }
      store.setToast("new", targetProj.title.toUpperCase(), "#38BDF8", 1100);
      try {
        await surfaceCallbacks.createAndOpenThread({
          projectId: targetProj.id,
          modelSelection,
          interactionMode: defaultMode,
          workspaceMode: targetProj.defaultThreadEnvMode === "worktree" ? "worktree" : "local"
        });
      } catch (err) {
        streamDeck.logger.error(`createAndOpenThread failed: ${String(err)}`);
        store.setToast("new", "CREATE ERR", "#FB7185", 1300);
        await ev.action.showAlert();
      }
    });
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.render(a);
    });
  }

  private render(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const focused = store.getFocusedThread();
      const proj = focused ? store.getProjectName(focused.projectId) : undefined;
      const cfg = this.settingsByAction.get(key.id) ?? {};
      const holdHint =
        cfg.firstPicker === "environment"
          ? "HOLD: PICK ENV"
          : cfg.firstPicker === "model"
            ? "HOLD: MODELS"
            : "HOLD: PROJECTS";
      return renderNewThreadKey(proj, store.getToast("new"), holdHint);
    });
  }
}

@action({ UUID: `${PLUGIN_ID}.quick-prompt` })
class QuickPromptAction extends SingletonAction<QuickPromptSettings> {
  private settingsByAction = new Map<string, QuickPromptSettings>();

  override onWillAppear(ev: WillAppearEvent<QuickPromptSettings>): void | Promise<void> {
    this.settingsByAction.set(ev.action.id, ev.payload.settings ?? {});
    if (ev.action.isKey()) return this.renderKey(ev.action);
    if (ev.action.isDial()) return this.renderDial(ev.action);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.settingsByAction.delete(ev.action.id);
  }

  override onDidReceiveSettings(ev: DidReceiveSettingsEvent<QuickPromptSettings>): void {
    this.settingsByAction.set(ev.action.id, ev.payload.settings ?? {});
    if (ev.action.isKey()) void this.renderKey(ev.action);
    if (ev.action.isDial()) void this.renderDial(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent<QuickPromptSettings>): void {
    this.settingsByAction.set(ev.action.id, ev.payload.settings ?? {});
    if (routeOverlayKeyDown(ev)) return;
    const slot = keySlot(ev.action, 5);
    const deviceId = geometryForAction(ev.action).deviceId;
    pressTracker.down(ev.action.id, () => {
      streamDeck.logger.info(`Opening Quick Prompts overlay (slot=${slot}, device=${deviceId})`);
      store.openPromptsOverlay(slot, deviceId);
    });
  }

  override onKeyUp(ev: KeyUpEvent<QuickPromptSettings>): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.up(ev.action.id, async () => {
      const thread = store.getFocusedThread();
      if (!thread) {
        await ev.action.showAlert();
        return;
      }
      const cfg = this.settingsByAction.get(ev.action.id) ?? {};
      const promptText = (cfg.prompt || "Continue").trim();
      const mode = cfg.mode === "steer" || cfg.mode === "queue" ? cfg.mode : "auto";
      store.setToast(
        `prompt:${ev.action.id}`,
        thread.activeRunId ? "STEERED" : "SENT",
        "#22D3EE"
      );
      try {
        await client.sendQuickMessage(thread.id, promptText, mode, thread.activeRunId);
      } catch (err) {
        streamDeck.logger.error(`sendQuickMessage failed: ${String(err)}`);
        store.setToast(`prompt:${ev.action.id}`, "SEND ERR", "#FB7185", 1300);
        await ev.action.showAlert();
      }
    });
  }

  override onDialRotate(ev: DialRotateEvent): void {
    if (routeOverlayDialRotate(ev)) return;
    store.stepPromptDial(ev.payload.ticks);
  }

  override async onDialDown(ev: DialDownEvent): Promise<void> {
    pressTracker.markConsumed(ev.action.id);
    if (routeOverlayDialTapOrPress(ev.action)) return;
    await this.dispatchDialPrompt(ev.action);
  }

  override onDialUp(ev: DialUpEvent): void {
    if (pressTracker.consumeLongRelease(ev.action.id)) return;
    if (routeOverlayDialTapOrPress(ev.action)) return;
  }

  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    if (routeOverlayDialTapOrPress(ev.action)) return;
    await this.dispatchDialPrompt(ev.action);
  }

  private resolveDialPrompt(): { label: string; text: string; isAiNext: boolean } {
    const thread = store.getFocusedThread();
    const idx = store.promptDialIndex;
    if (idx === 0) {
      if (store.promptSuggestion && thread && store.promptSuggestion.threadId === thread.id) {
        return { label: "AI NEXT", text: store.promptSuggestion.text, isAiNext: true };
      }
      return { label: "CONTINUE", text: "Continue", isAiNext: false };
    }
    if (idx === 1) {
      return { label: "IMPLEMENT", text: "Implement the proposed plan.", isAiNext: false };
    }
    const preset = QUICK_PROMPT_PRESETS[idx - 2];
    return preset
      ? { label: preset.label, text: preset.prompt, isAiNext: false }
      : { label: "CONTINUE", text: "Continue", isAiNext: false };
  }

  private async dispatchDialPrompt(dial: DialAction): Promise<void> {
    const thread = store.getFocusedThread();
    if (!thread) {
      await dial.showAlert();
      return;
    }
    const picked = this.resolveDialPrompt();
    store.setToast("prompt-dial", `SENT: ${picked.label}`, "#22D3EE", 1200);
    try {
      await client.sendQuickMessage(thread.id, picked.text, "auto", thread.activeRunId);
    } catch (err) {
      streamDeck.logger.error(`prompt dial dispatch failed: ${String(err)}`);
      store.setToast("prompt-dial", "SEND ERR", "#FB7185", 1300);
      await dial.showAlert();
    }
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.renderKey(a);
      else if (a.isDial()) void this.renderDial(a);
    });
  }

  private renderKey(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const cfg = this.settingsByAction.get(key.id) ?? {};
      const label = (cfg.label || "CONTINUE").trim();
      const mode = cfg.mode === "steer" || cfg.mode === "queue" ? cfg.mode : "auto";
      return renderQuickPromptKey(
        store.getFocusedThread(),
        label,
        mode,
        store.getToast(`prompt:${key.id}`)
      );
    });
  }

  private renderDial(dial: DialAction): Promise<void> {
    return renderDialSurface(dial, () => {
      const picked = this.resolveDialPrompt();
      const total = 2 + QUICK_PROMPT_PRESETS.length;
      return renderQuickPromptDialCanvas(
        store.getFocusedThread(),
        picked.label,
        picked.text,
        store.promptDialIndex,
        total,
        picked.isAiNext,
        store.getToast("prompt-dial")
      );
    });
  }
}

@action({ UUID: `${PLUGIN_ID}.open-thread` })
class OpenThreadAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isKey()) return this.render(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    pressTracker.down(ev.action.id, () => {
      const thread = store.getFocusedThread();
      const pr = thread ? primaryPullRequest(thread) : null;
      if (pr?.url) {
        openUrl(pr.url);
        store.setToast("open", `PR #${pr.number}`, "#10B981", 1000);
      } else if (thread) {
        openThreadInApp(store.environmentId, thread.id);
        store.setToast("open", "OPENED", "#38BDF8", 900);
      }
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.up(ev.action.id, async () => {
      const thread = store.getFocusedThread();
      if (!thread) {
        await ev.action.showAlert();
        return;
      }
      openThreadInApp(store.environmentId, thread.id);
      store.setToast("open", "OPENED", "#38BDF8", 900);
    });
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.render(a);
    });
  }

  private render(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const thread = store.getFocusedThread();
      const projectName = thread ? store.getProjectName(thread.projectId) : "T3";
      return renderOpenThreadKey(thread, projectName, store.getToast("open"));
    });
  }
}

@action({ UUID: `${PLUGIN_ID}.snooze-sync` })
class SnoozeSyncAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isKey()) return this.renderKey(ev.action);
    if (ev.action.isDial()) return this.renderDial(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    const slot = keySlot(ev.action, 7);
    const deviceId = geometryForAction(ev.action).deviceId;
    pressTracker.down(ev.action.id, () => {
      if (store.connectionState !== "connected") {
        store.setToast("snooze", "SYNCING", "#38BDF8", 1200);
        void client.reconnectNow();
        return;
      }
      store.openSnoozeOverlay(slot, deviceId);
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.up(ev.action.id, async () => {
      if (store.connectionState !== "connected") {
        await client.reconnectNow();
        return;
      }
      const thread = store.getFocusedThread();
      if (!thread) {
        await ev.action.showAlert();
        return;
      }
      try {
        if (isThreadSnoozed(thread)) {
          store.applyOptimisticThreadPatch(thread.id, { snoozedUntil: null });
          store.setToast("snooze", "UNSNOOZED", "#38BDF8");
          await client.unsnoozeThread(thread.id);
        } else {
          const def = store.getDefaultSnoozePreset();
          store.applyOptimisticThreadPatch(thread.id, { snoozedUntil: def.snoozedUntilIso });
          store.setToast("snooze", `SNOOZED ${def.shortLabel}`, "#818CF8");
          await client.snoozeThreadUntil(thread.id, def.snoozedUntilIso);
        }
      } catch (err) {
        streamDeck.logger.error(`snooze toggle failed: ${String(err)}`);
        await ev.action.showAlert();
      }
    });
  }

  override onDialRotate(ev: DialRotateEvent): void {
    if (routeOverlayDialRotate(ev)) return;
    store.stepSnoozeDial(ev.payload.ticks);
  }

  override async onDialDown(ev: DialDownEvent): Promise<void> {
    pressTracker.markConsumed(ev.action.id);
    if (routeOverlayDialTapOrPress(ev.action)) return;
    await this.applyDialSnooze(ev.action);
  }

  override onDialUp(ev: DialUpEvent): void {
    if (pressTracker.consumeLongRelease(ev.action.id)) return;
    if (routeOverlayDialTapOrPress(ev.action)) return;
  }

  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    if (routeOverlayDialTapOrPress(ev.action)) return;
    await this.applyDialSnooze(ev.action);
  }

  private async applyDialSnooze(dial: DialAction): Promise<void> {
    if (store.connectionState !== "connected") {
      await client.reconnectNow();
      return;
    }
    const thread = store.getFocusedThread();
    if (!thread) {
      await dial.showAlert();
      return;
    }
    try {
      if (isThreadSnoozed(thread)) {
        store.applyOptimisticThreadPatch(thread.id, { snoozedUntil: null });
        store.setToast("snooze-dial", "UNSNOOZED", "#10B981", 1100);
        await client.unsnoozeThread(thread.id);
        return;
      }
      const presets = store.getResolvedSnoozePresets();
      const preset = presets[store.snoozeDialIndex % Math.max(1, presets.length)] ?? store.getDefaultSnoozePreset();
      store.applyOptimisticThreadPatch(thread.id, { snoozedUntil: preset.snoozedUntilIso });
      store.setToast("snooze-dial", `SNOOZED ${preset.shortLabel}`, "#818CF8", 1200);
      await client.snoozeThreadUntil(thread.id, preset.snoozedUntilIso);
    } catch (err) {
      streamDeck.logger.error(`snooze dial apply failed: ${String(err)}`);
      await dial.showAlert();
    }
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.renderKey(a);
      else if (a.isDial()) void this.renderDial(a);
    });
  }

  private renderKey(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () =>
      renderSnoozeSyncKey(
        store.getFocusedThread(),
        store.connectionState === "connected",
        store.getToast("snooze"),
        store.getDefaultSnoozePreset().shortLabel
      )
    );
  }

  private renderDial(dial: DialAction): Promise<void> {
    return renderDialSurface(dial, () => {
      const presets = store.getResolvedSnoozePresets();
      const idx = store.snoozeDialIndex % Math.max(1, presets.length);
      const preset = presets[idx] ?? store.getDefaultSnoozePreset();
      return renderSnoozeDialCanvas(
        store.getFocusedThread(),
        preset.label,
        preset.sublabel,
        idx,
        presets.length,
        store.connectionState === "connected",
        store.getToast("snooze-dial")
      );
    });
  }
}

@action({ UUID: `${PLUGIN_ID}.thread-slot` })
class ThreadSlotAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isKey()) {
      this.refreshAll();
    }
  }

  override onWillDisappear(): void {
    this.refreshAll();
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    if (!ev.action.isKey()) return;
    const idx = this.slotIndex(ev.action);
    const thread = store.getFilteredThreads()[idx];
    if (!thread) {
      void ev.action.showAlert();
      return;
    }
    const slot = keySlot(ev.action, idx);
    const deviceId = geometryForAction(ev.action).deviceId;
    store.focusThread(thread.id);
    if (store.openApprovalOverlay(thread.id, slot, deviceId)) return;
    if (store.openQuestionOverlay(thread.id, slot, deviceId)) return;
    openThreadInApp(store.environmentId, thread.id);
  }

  override onKeyUp(ev: KeyUpEvent): void {
    routeOverlayKeyUp(ev);
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.render(a);
    });
  }

  /**
   * Auto-numbers all placed Thread Slot keys on the same device in reading order (row, col),
   * so MK.2's 3-slot column, XL's 16-slot Fleet Wall, and Plus XL's 20-slot wall map cleanly to #1..#N.
   */
  private slotIndex(key: KeyAction): number {
    const deviceId = geometryForAction(key).deviceId;
    const peers: KeyAction[] = [];
    this.actions.forEach((a) => {
      if (a.isKey() && geometryForAction(a).deviceId === deviceId) {
        peers.push(a);
      }
    });
    peers.sort((a, b) => {
      const ar = a.coordinates?.row ?? 0;
      const br = b.coordinates?.row ?? 0;
      if (ar !== br) return ar - br;
      return (a.coordinates?.column ?? 0) - (b.coordinates?.column ?? 0);
    });
    const idx = peers.findIndex((p) => p.id === key.id);
    return idx >= 0 ? idx : 0;
  }

  private render(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const idx = this.slotIndex(key);
      const thread = store.getFilteredThreads()[idx] ?? null;
      const projectName = thread ? store.getProjectName(thread.projectId) : "";
      return renderThreadSlotKey(
        idx + 1,
        thread,
        projectName,
        store.connectionState === "connected"
      );
    });
  }
}

// ============================================================
// DUAL-CONTROLLER DIAL & KEYPAD ACTIONS (All Stream Deck Devices)
// ============================================================

@action({ UUID: `${PLUGIN_ID}.thread-dial` })
class ThreadDialAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isDial()) return this.renderDial(ev.action);
    if (ev.action.isKey()) return this.renderKey(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    const slot = keySlot(ev.action, 0);
    const deviceId = geometryForAction(ev.action).deviceId;
    pressTracker.down(ev.action.id, () => {
      store.openFleetOverlay(slot, deviceId);
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.up(ev.action.id, () => {
      store.stepFocus(1);
    });
  }

  override onDialRotate(ev: DialRotateEvent): void {
    if (routeOverlayDialRotate(ev)) return;
    store.stepFocus(ev.payload.ticks);
  }

  override onDialDown(ev: DialDownEvent): void {
    const geom = geometryForAction(ev.action);
    if (store.getOverlay(geom.deviceId).kind !== "none") {
      pressTracker.markConsumed(ev.action.id);
      routeOverlayDialTapOrPress(ev.action);
      return;
    }
    if (!store.isPeekingAway()) {
      pressTracker.markConsumed(ev.action.id);
      const thread = store.getFocusedThread();
      if (!thread) {
        void ev.action.showAlert();
        return;
      }
      openThreadInApp(store.environmentId, thread.id);
      store.setToast("thread-dial", "OPENED IN T3", "#38BDF8", 900);
      return;
    }
    pressTracker.down(ev.action.id, () => {
      const current = store.returnToCurrentThread();
      if (current) {
        store.setToast("thread-dial", "CURRENT THREAD", "#38BDF8", 900);
      } else {
        void ev.action.showAlert();
      }
    });
  }

  override onDialUp(ev: DialUpEvent): void {
    if (pressTracker.consumeLongRelease(ev.action.id)) return;
    if (routeOverlayDialTapOrPress(ev.action)) return;
    pressTracker.up(ev.action.id, () => {
      const thread = store.getFocusedThread();
      if (!thread) {
        void ev.action.showAlert();
        return;
      }
      openThreadInApp(store.environmentId, thread.id);
      store.setToast("thread-dial", "OPENED IN T3", "#38BDF8", 900);
    });
  }

  override onTouchTap(ev: TouchTapEvent): void {
    if (routeOverlayDialTapOrPress(ev.action)) return;
    const next = store.cycleFilterMode();
    store.setToast("thread-dial", `FILTER: ${next.toUpperCase()}`, "#38BDF8", 900);
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isDial()) void this.renderDial(a);
      else if (a.isKey()) void this.renderKey(a);
    });
  }

  private renderKey(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const thread = store.getFocusedThread();
      const { index, total } = store.getFocusedIndex();
      const projectName = thread ? store.getProjectName(thread.projectId) : "";
      return renderThreadKey(
        thread,
        projectName,
        store.filterMode,
        index,
        total,
        store.connectionState === "connected",
        store.getToast("thread-dial")
      );
    });
  }

  private renderDial(dial: DialAction): Promise<void> {
    return renderDialSurface(dial, () => {
      const thread = store.getFocusedThread();
      const { index, total } = store.getFocusedIndex();
      const projectName = thread ? store.getProjectName(thread.projectId) : "";
      return renderThreadDialCanvas(
        thread,
        projectName,
        store.filterMode,
        index,
        total,
        store.connectionState === "connected",
        store.getToast("thread-dial"),
        store.isPeekingAway()
      );
    });
  }
}

@action({ UUID: `${PLUGIN_ID}.model-dial` })
class ModelDialAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isDial()) return this.renderDial(ev.action);
    if (ev.action.isKey()) return this.renderKey(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    pressTracker.down(ev.action.id, () => {
      this.toggleScope();
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    const slot = keySlot(ev.action, 1);
    const deviceId = geometryForAction(ev.action).deviceId;
    pressTracker.up(ev.action.id, () => {
      store.openModelPickerOverlay(slot, deviceId);
    });
  }

  override onDialRotate(ev: DialRotateEvent): void {
    if (routeOverlayDialRotate(ev)) return;
    store.scrubModel(ev.payload.ticks);
  }

  override onDialDown(ev: DialDownEvent): void {
    const geom = geometryForAction(ev.action);
    if (store.getOverlay(geom.deviceId).kind !== "none") {
      pressTracker.markConsumed(ev.action.id);
      routeOverlayDialTapOrPress(ev.action);
      return;
    }
    if (store.pendingModelIndex !== null) {
      pressTracker.markConsumed(ev.action.id);
      void this.commitPending(ev.action);
      return;
    }
    pressTracker.markConsumed(ev.action.id);
    this.toggleScope();
  }

  override onDialUp(ev: DialUpEvent): void {
    if (pressTracker.consumeLongRelease(ev.action.id)) return;
    if (routeOverlayDialTapOrPress(ev.action)) return;
  }

  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    if (routeOverlayDialTapOrPress(ev.action)) return;
    if (store.pendingModelIndex !== null) {
      await this.commitPending(ev.action);
    } else {
      this.toggleScope();
    }
  }

  private toggleScope(): void {
    const next = store.toggleModelScope();
    store.setToast(
      "model-dial",
      next === "favorites" ? "★ FAVORITES ONLY" : "ALL MODELS",
      next === "favorites" ? "#F59E0B" : "#38BDF8",
      1100
    );
  }

  private async commitPending(dial: DialAction): Promise<void> {
    const thread = store.getFocusedThread();
    const { catalog } = store.getActiveModelEntry(thread);
    if (!thread || store.pendingModelIndex === null) {
      return;
    }
    const chosen = catalog[store.pendingModelIndex];
    if (!chosen) return;
    store.clearPendingModel();
    const nextSelection = {
      instanceId: chosen.instanceId,
      model: chosen.slug
    };
    store.applyOptimisticThreadPatch(thread.id, { modelSelection: nextSelection });
    store.setToast("model-dial", `SET: ${chosen.shortName}`, chosen.accentColor, 1300);

    try {
      await client.setModelSelection(thread.id, nextSelection);
    } catch (err) {
      streamDeck.logger.error(`setModelSelection failed: ${String(err)}`);
      store.setToast("model-dial", "MODEL ERR", "#FB7185", 1300);
      await dial.showAlert();
    }
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isDial()) void this.renderDial(a);
      else if (a.isKey()) void this.renderKey(a);
    });
  }

  private renderKey(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const thread = store.getFocusedThread();
      const { entry, scope } = store.getActiveModelEntry(thread);
      return renderModelKey(thread, entry, scope, store.getToast("model-dial"));
    });
  }

  private renderDial(dial: DialAction): Promise<void> {
    return renderDialSurface(dial, () => {
      const thread = store.getFocusedThread();
      const { catalog, activeIndex, entry, scope } = store.getActiveModelEntry(thread);
      return renderModelDialCanvas(
        thread,
        catalog,
        activeIndex,
        store.pendingModelIndex,
        scope,
        entry,
        store.getToast("model-dial")
      );
    });
  }
}

@action({ UUID: `${PLUGIN_ID}.mode-dial` })
class ModeEffortDialAction extends SingletonAction {
  private effortCommitTimers = new Map<string, NodeJS.Timeout>();

  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isDial()) return this.renderDial(ev.action);
    if (ev.action.isKey()) return this.renderKey(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    pressTracker.down(ev.action.id, async () => {
      const thread = store.getFocusedThread();
      if (!thread) {
        await ev.action.showAlert();
        return;
      }
      const next = thread.interactionMode === "plan" ? "default" : "plan";
      store.applyOptimisticThreadPatch(thread.id, { interactionMode: next });
      store.setToast(
        "mode-dial",
        next === "plan" ? "PLAN MODE ON" : "CODE MODE",
        next === "plan" ? "#C084FC" : "#10B981",
        1100
      );
      try {
        await client.setInteractionMode(thread.id, next);
      } catch (err) {
        streamDeck.logger.error(`interaction mode toggle failed: ${String(err)}`);
        await ev.action.showAlert();
      }
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    const slot = keySlot(ev.action, 2);
    const deviceId = geometryForAction(ev.action).deviceId;
    pressTracker.up(ev.action.id, () => {
      store.openModeEffortOverlay(slot, deviceId);
    });
  }

  override async onDialRotate(ev: DialRotateEvent): Promise<void> {
    if (routeOverlayDialRotate(ev)) return;
    const thread = store.getFocusedThread();
    if (!thread) return;
    const entry = store.getThreadModelEntry(thread);
    const desc = entry?.reasoningDescriptor;
    if (desc && desc.type === "select" && desc.options && desc.options.length > 0) {
      const current = resolveReasoningValue(thread.modelSelection, desc);
      const curIdx = desc.options.findIndex((o) => o.id === current);
      const base = curIdx >= 0 ? curIdx : 0;
      const nextIdx = Math.max(0, Math.min(desc.options.length - 1, base + ev.payload.ticks));
      const chosen = desc.options[nextIdx];
      if (!chosen || chosen.id === current) return;

      const existing = normalizeOptionSelections(thread.modelSelection?.options).filter(
        (o) => o.id !== desc.id
      );
      existing.push({ id: desc.id, value: chosen.id });
      const nextSelection = {
        instanceId: thread.modelSelection?.instanceId || thread.providerInstanceId,
        model: thread.modelSelection.model,
        options: existing
      };

      // Update UI immediately on every tick so rapid spins stay 60fps with zero lost notches,
      // and coalesce the outgoing RPC so spinning across 3 notches sends a single clean call.
      store.applyOptimisticThreadPatch(thread.id, { modelSelection: nextSelection });
      store.setToast("mode-dial", `EFFORT: ${chosen.label.toUpperCase()}`, "#38BDF8", 900);

      const prevTimer = this.effortCommitTimers.get(thread.id);
      if (prevTimer) clearTimeout(prevTimer);
      const threadId = thread.id;
      const timer = setTimeout(() => {
        this.effortCommitTimers.delete(threadId);
        void client.setModelSelection(threadId, nextSelection).catch((err) => {
          streamDeck.logger.error(`effort update failed: ${String(err)}`);
          void ev.action.showAlert();
        });
      }, 80);
      this.effortCommitTimers.set(thread.id, timer);
      return;
    }

    await this.cycleRuntimeMode(ev.action, ev.payload.ticks >= 0 ? 1 : -1);
  }

  override async onDialDown(ev: DialDownEvent): Promise<void> {
    pressTracker.markConsumed(ev.action.id);
    if (routeOverlayDialTapOrPress(ev.action)) return;
    await this.cycleRuntimeMode(ev.action, 1);
  }

  override onDialUp(ev: DialUpEvent): void {
    if (pressTracker.consumeLongRelease(ev.action.id)) return;
    if (routeOverlayDialTapOrPress(ev.action)) return;
  }

  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    if (routeOverlayDialTapOrPress(ev.action)) return;
    const thread = store.getFocusedThread();
    if (!thread) return;
    const next = thread.interactionMode === "plan" ? "default" : "plan";
    store.applyOptimisticThreadPatch(thread.id, { interactionMode: next });
    store.setToast(
      "mode-dial",
      next === "plan" ? "PLAN MODE ON" : "CODE MODE",
      next === "plan" ? "#C084FC" : "#10B981",
      1100
    );
    try {
      await client.setInteractionMode(thread.id, next);
    } catch (err) {
      streamDeck.logger.error(`interaction mode toggle failed: ${String(err)}`);
      await ev.action.showAlert();
    }
  }

  private async cycleRuntimeMode(dial: DialAction, step: number): Promise<void> {
    const thread = store.getFocusedThread();
    if (!thread) return;
    const entry = store.getThreadModelEntry(thread);
    const allowed: readonly RuntimeMode[] =
      entry?.supportedRuntimeModes && entry.supportedRuntimeModes.length > 0
        ? entry.supportedRuntimeModes
        : RUNTIME_MODE_ORDER;

    const idx = allowed.indexOf(thread.runtimeMode);
    const nextIdx = ((idx >= 0 ? idx : 0) + step + allowed.length * 4) % allowed.length;
    const nextMode = allowed[nextIdx] ?? "auto";
    store.applyOptimisticThreadPatch(thread.id, { runtimeMode: nextMode });
    store.setToast("mode-dial", `MODE: ${nextMode.toUpperCase()}`, "#10B981", 1100);
    try {
      await client.setRuntimeMode(thread.id, nextMode);
    } catch (err) {
      streamDeck.logger.error(`runtime mode update failed: ${String(err)}`);
      await dial.showAlert();
    }
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isDial()) void this.renderDial(a);
      else if (a.isKey()) void this.renderKey(a);
    });
  }

  private renderKey(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const thread = store.getFocusedThread();
      const entry = store.getThreadModelEntry(thread);
      return renderModeEffortKey(thread, entry, store.getToast("mode-dial"));
    });
  }

  private renderDial(dial: DialAction): Promise<void> {
    return renderDialSurface(dial, () => {
      const thread = store.getFocusedThread();
      const entry = store.getThreadModelEntry(thread);
      return renderModeEffortDialCanvas(thread, entry, store.getToast("mode-dial"));
    });
  }
}

@action({ UUID: `${PLUGIN_ID}.usage-dial` })
class UsageDialAction extends SingletonAction {
  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    if (ev.action.isDial()) return this.renderDial(ev.action);
    if (ev.action.isKey()) return this.renderKey(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    pressTracker.down(ev.action.id, async () => {
      await this.refreshUsage(ev.action);
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    if (routeOverlayKeyUp(ev)) return;
    pressTracker.up(ev.action.id, () => {
      store.stepUsageCard(1);
    });
  }

  override onDialRotate(ev: DialRotateEvent): void {
    if (routeOverlayDialRotate(ev)) return;
    store.stepUsageCard(ev.payload.ticks);
  }

  override async onDialDown(ev: DialDownEvent): Promise<void> {
    pressTracker.markConsumed(ev.action.id);
    if (routeOverlayDialTapOrPress(ev.action)) return;
    await this.refreshUsage(ev.action);
  }

  override onDialUp(ev: DialUpEvent): void {
    if (pressTracker.consumeLongRelease(ev.action.id)) return;
    if (routeOverlayDialTapOrPress(ev.action)) return;
  }

  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    if (routeOverlayDialTapOrPress(ev.action)) return;
    await this.refreshUsage(ev.action);
  }

  private async refreshUsage(target: { showAlert(): Promise<void> }): Promise<void> {
    store.setToast("usage-dial", "REFRESHING...", "#38BDF8", 1200);
    try {
      await client.refreshProviders();
    } catch (err) {
      streamDeck.logger.error(`refreshProviders failed: ${String(err)}`);
      await target.showAlert();
    }
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isDial()) void this.renderDial(a);
      else if (a.isKey()) void this.renderKey(a);
    });
  }

  private renderKey(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const { card, index, total } = store.getCurrentUsageCard();
      return renderUsageKey(
        card,
        index,
        total,
        store.connectionState === "connected",
        store.getToast("usage-dial")
      );
    });
  }

  private renderDial(dial: DialAction): Promise<void> {
    return renderDialSurface(dial, () => {
      const { card, index, total } = store.getCurrentUsageCard();
      return renderUsageDialCanvas(
        card,
        index,
        total,
        store.connectionState === "connected",
        store.getToast("usage-dial")
      );
    });
  }
}

interface VoicePromptSettings {
  triggerMode?: "toggle" | "ptt";
  autoSend?: boolean;
  sendMode?: "auto" | "steer" | "queue";
  usePostProcess?: boolean;
}

@action({ UUID: `${PLUGIN_ID}.voice-prompt` })
class VoicePromptAction extends SingletonAction {
  private settingsByAction = new Map<string, VoicePromptSettings>();
  private activePtt = new Set<string>();

  override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
    this.settingsByAction.set(ev.action.id, (ev.payload.settings ?? {}) as VoicePromptSettings);
    if (ev.action.isKey()) return this.renderKey(ev.action);
    if (ev.action.isDial()) return this.renderDial(ev.action);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.activePtt.delete(ev.action.id);
    this.settingsByAction.delete(ev.action.id);
  }

  override onDidReceiveSettings(ev: DidReceiveSettingsEvent): void {
    this.settingsByAction.set(ev.action.id, (ev.payload.settings ?? {}) as VoicePromptSettings);
    if (ev.action.isKey()) void this.renderKey(ev.action);
    else if (ev.action.isDial()) void this.renderDial(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): void {
    if (routeOverlayKeyDown(ev)) return;
    const cfg = this.settingsByAction.get(ev.action.id) ?? {};
    const slot = keySlot(ev.action, 5);
    const deviceId = geometryForAction(ev.action).deviceId;
    const triggerMode = cfg.triggerMode === "ptt" ? "ptt" : "toggle";

    if (triggerMode === "ptt") {
      this.activePtt.add(ev.action.id);
      void voiceSessions.start(deviceId, slot, {
        autoSend: Boolean(cfg.autoSend),
        sendMode: cfg.sendMode === "queue" || cfg.sendMode === "steer" ? cfg.sendMode : "auto",
        usePostProcess: Boolean(cfg.usePostProcess)
      });
      return;
    }

    // In toggle mode: quick tap opens Voice & starts listening; hold acts as instant Push-to-Talk!
    pressTracker.down(ev.action.id, () => {
      this.activePtt.add(ev.action.id);
      void voiceSessions.start(deviceId, slot, {
        autoSend: Boolean(cfg.autoSend),
        sendMode: cfg.sendMode === "queue" || cfg.sendMode === "steer" ? cfg.sendMode : "auto",
        usePostProcess: Boolean(cfg.usePostProcess)
      });
    });
  }

  override onKeyUp(ev: KeyUpEvent): void {
    const deviceId = geometryForAction(ev.action).deviceId;
    if (this.activePtt.has(ev.action.id)) {
      this.activePtt.delete(ev.action.id);
      pressTracker.consumeLongRelease(ev.action.id);
      pressTracker.clear(ev.action.id);
      void voiceSessions.stop(deviceId);
      return;
    }
    if (routeOverlayKeyUp(ev)) return;
    const cfg = this.settingsByAction.get(ev.action.id) ?? {};
    const slot = keySlot(ev.action, 5);
    pressTracker.up(ev.action.id, () => {
      void voiceSessions.start(deviceId, slot, {
        autoSend: Boolean(cfg.autoSend),
        sendMode: cfg.sendMode === "queue" || cfg.sendMode === "steer" ? cfg.sendMode : "auto",
        usePostProcess: Boolean(cfg.usePostProcess)
      });
    });
  }

  override onDialRotate(ev: DialRotateEvent): void {
    routeOverlayDialRotate(ev);
  }

  override onDialDown(ev: DialDownEvent): void {
    pressTracker.markConsumed(ev.action.id);
    if (routeOverlayDialTapOrPress(ev.action)) return;
    const cfg = this.settingsByAction.get(ev.action.id) ?? {};
    const deviceId = geometryForAction(ev.action).deviceId;
    void voiceSessions.start(deviceId, 5, {
      autoSend: Boolean(cfg.autoSend),
      sendMode: cfg.sendMode === "queue" || cfg.sendMode === "steer" ? cfg.sendMode : "auto",
      usePostProcess: Boolean(cfg.usePostProcess)
    });
  }

  override onDialUp(ev: DialUpEvent): void {
    if (pressTracker.consumeLongRelease(ev.action.id)) return;
    if (routeOverlayDialTapOrPress(ev.action)) return;
  }

  override onTouchTap(ev: TouchTapEvent): void {
    if (routeOverlayDialTapOrPress(ev.action)) return;
    const cfg = this.settingsByAction.get(ev.action.id) ?? {};
    const deviceId = geometryForAction(ev.action).deviceId;
    void voiceSessions.start(deviceId, 5, {
      autoSend: Boolean(cfg.autoSend),
      sendMode: cfg.sendMode === "queue" || cfg.sendMode === "steer" ? cfg.sendMode : "auto",
      usePostProcess: Boolean(cfg.usePostProcess)
    });
  }

  refreshAll(): void {
    this.actions.forEach((a) => {
      if (a.isKey()) void this.renderKey(a);
      else if (a.isDial()) void this.renderDial(a);
    });
  }

  private renderKey(key: KeyAction): Promise<void> {
    return renderKeySurface(key, () => {
      const cfg = this.settingsByAction.get(key.id) ?? {};
      const triggerMode = cfg.triggerMode === "ptt" ? "ptt" : "toggle";
      return renderVoiceKey(
        store.getFocusedThread(),
        store.connectionState === "connected",
        triggerMode,
        store.getToast("voice")
      );
    });
  }

  private renderDial(dial: DialAction): Promise<void> {
    return renderDialSurface(dial, () => {
      const cfg = this.settingsByAction.get(dial.id) ?? {};
      const thread = store.getFocusedThread();
      const proj = thread ? store.getProjectName(thread.projectId) : "T3";
      return renderVoiceDialCanvas(
        thread,
        proj,
        store.connectionState === "connected",
        Boolean(cfg.autoSend),
        store.getToast("voice")
      );
    });
  }
}

// ============================================================
// BOOTSTRAP & COALESCED RE-RENDERING
// ============================================================

const fleetAttention = new FleetAttentionAction();
const approveAction = new ApproveAction();
const stopDenyAction = new StopDenyAction();
const settlePinAction = new SettlePinAction();
const newThreadAction = new NewThreadAction();
const quickPromptAction = new QuickPromptAction();
const openThreadAction = new OpenThreadAction();
const snoozeSyncAction = new SnoozeSyncAction();
const threadSlotAction = new ThreadSlotAction();
const voicePromptAction = new VoicePromptAction();

const threadDialAction = new ThreadDialAction();
const modelDialAction = new ModelDialAction();
const modeDialAction = new ModeEffortDialAction();
const usageDialAction = new UsageDialAction();

// Refresh touch-strip dials FIRST so panoramic overlays (approval details, diffs, questions)
// land on the Stream Deck+ LCD ahead of secondary keycap updates.
const allRefreshers = [
  threadDialAction,
  modelDialAction,
  modeDialAction,
  usageDialAction,
  approveAction,
  stopDenyAction,
  fleetAttention,
  settlePinAction,
  newThreadAction,
  quickPromptAction,
  openThreadAction,
  snoozeSyncAction,
  threadSlotAction,
  voicePromptAction
];

const BACKGROUND_RENDER_COOLDOWN_MS = 120;
let renderMicrotaskQueued = false;
let renderTimer: NodeJS.Timeout | null = null;
let lastRenderAt = 0;

function flushRender(): void {
  renderMicrotaskQueued = false;
  if (renderTimer) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }
  const renderStart = performance.now();
  lastRenderAt = Date.now();
  flushGeometryCache = new Map();
  flushFrameCache = new Map();
  try {
    for (const actionInstance of allRefreshers) {
      actionInstance.refreshAll();
    }
  } finally {
    flushGeometryCache = null;
    flushFrameCache = null;
  }
  const renderMs = performance.now() - renderStart;
  if (renderMs >= 40) {
    streamDeck.logger.warn(`Slow flushRender took ${Math.round(renderMs)}ms`);
  }
  syncBackgroundData();
}

function scheduleRender(priorityOrDefer: "immediate" | "background" | number = "immediate"): void {
  if (typeof priorityOrDefer === "number") {
    if (!renderMicrotaskQueued && !renderTimer) {
      renderTimer = setTimeout(flushRender, priorityOrDefer);
    }
    return;
  }
  if (renderMicrotaskQueued) return;
  if (priorityOrDefer === "immediate") {
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    renderMicrotaskQueued = true;
    queueMicrotask(flushRender);
    return;
  }
  const elapsed = Date.now() - lastRenderAt;
  if (elapsed >= BACKGROUND_RENDER_COOLDOWN_MS) {
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    renderMicrotaskQueued = true;
    queueMicrotask(flushRender);
    return;
  }
  if (!renderTimer) {
    renderTimer = setTimeout(
      flushRender,
      Math.max(1, BACKGROUND_RENDER_COOLDOWN_MS - elapsed)
    );
  }
}

store.subscribe((priority) => scheduleRender(priority));

// Periodic refresh for relative countdowns (snooze expiry, usage reset timers)
const clockTimer = setInterval(() => scheduleRender("background"), 30_000);
clockTimer.unref();

// Dismiss any active overlay on page/profile/folder transitions (e.g. swiping the Stream Deck+
// touch strip) before action-level handlers run, and coalesce a full refresh once the burst of
// willAppear/willDisappear events settles so visibleSlots and mixed pages never render out of sync.
streamDeck.actions.onWillDisappear((ev) => {
  pressTracker.cancel(ev.action.id);
  lastSentSvgByAction.delete(ev.action.id);
  const deviceId = ev.action.device?.id || "default";
  const ov = store.getOverlay(deviceId);
  if (ov.kind !== "none") {
    if (ov.kind === "voice") {
      voiceSessions.cancel(deviceId);
    }
    store.closeOverlay(deviceId);
  }
  scheduleRender(20);
});

streamDeck.actions.onWillAppear((ev) => {
  lastSentSvgByAction.delete(ev.action.id);
  scheduleRender(20);
});

for (const actionInstance of allRefreshers) {
  streamDeck.actions.registerAction(actionInstance);
}

process.once("SIGTERM", () => {
  clearInterval(clockTimer);
  clearProjectionRetries();
  client.stop();
  process.exit(0);
});
process.once("SIGINT", () => {
  clearInterval(clockTimer);
  clearProjectionRetries();
  client.stop();
  process.exit(0);
});

client.start();
await streamDeck.connect();
