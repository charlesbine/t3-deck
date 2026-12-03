import {
  computeOldNewDiff,
  getApprovalMaxScroll,
  isGenericFileChangeSummary,
  normalizeFileChangeOp,
  normalizePosixPath,
  parseCodexFileChangePrompt,
  parseUnifiedDiff
} from "./approval-format.js";
import type {
  ApprovalDiffLine,
  ApprovalFileEntry,
  DeckOverlay,
  FleetStats,
  ModelCatalogEntry,
  ModelCatalogScope,
  ModelFavorite,
  ModelSelection,
  PeerLinkSummary,
  PendingApprovalItem,
  PendingQuestionItem,
  PendingRuntimeRequestSummary,
  ProjectShell,
  ProjectionTurnItem,
  PromptSuggestion,
  ProviderInteractionMode,
  ProviderModelPreference,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  PullRequestLink,
  ResolvedSnoozePreset,
  RuntimeMode,
  ServerConfigPayload,
  ServerProvider,
  ServerSettingsPayload,
  SnoozePresetSetting,
  ThreadCategory,
  ThreadFilterMode,
  ThreadProjectionPayload,
  ThreadShell,
  UsageCard,
  UsageLimitSourceSnapshot,
  UsageWindow
} from "./types.js";

const APPROVAL_KINDS = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission"
]);

const QUESTION_KINDS = new Set(["user_input", "auth_refresh", "dynamic_tool_call"]);

const LIVE_STATUSES = new Set(["running", "starting", "preparing", "queued"]);

export const FILTER_CYCLE: readonly ThreadFilterMode[] = [
  "active",
  "attention",
  "running",
  "pinned",
  "all"
];

export const RUNTIME_MODE_ORDER: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access"
];

const DANGEROUS_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+-[a-z]*[rf][a-z]*\b/i, reason: "RECURSIVE DELETE" },
  { re: /\bsudo\b/i, reason: "ELEVATED SUDO" },
  { re: /\bgit\s+push\b[^\n]*(--force|-f\b|--force-with-lease)/i, reason: "FORCE PUSH" },
  { re: /\bgit\s+reset\s+--hard\b/i, reason: "HARD RESET" },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, reason: "GIT CLEAN" },
  { re: /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i, reason: "DESTRUCTIVE SQL" },
  { re: /\b(migrate\s+reset|db\s+push\s+--force-reset|--force-reset)\b/i, reason: "DB RESET" },
  { re: /\b(mkfs|dd\s+if=|chmod\s+-R\s+777|killall|pkill\s+-9)\b/i, reason: "SYSTEM ACTION" },
  { re: /\bcurl\b[^\n]*\|\s*(sh|bash|zsh)\b/i, reason: "PIPE TO SHELL" }
];

export function classifyApprovalDanger(
  prompt?: string,
  fullAccessOverride?: string
): { dangerous: boolean; reason?: string } {
  if (fullAccessOverride === "unskippable_safety") {
    return { dangerous: true, reason: "SAFETY CHECK" };
  }
  if (prompt) {
    for (const rule of DANGEROUS_PATTERNS) {
      if (rule.re.test(prompt)) {
        return { dangerous: true, reason: rule.reason };
      }
    }
  }
  if (fullAccessOverride === "ask_rule") {
    return { dangerous: true, reason: "ASK RULE" };
  }
  return { dangerous: false };
}

export const DEFAULT_T3_SNOOZE_PRESETS: readonly SnoozePresetSetting[] = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", time: "18:00" },
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" }
];

const WEEKDAY_INDEX: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6
};

function formatClock12h(date: Date): string {
  const h = date.getHours();
  const m = date.getMinutes();
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
}

export function resolveSnoozePresetSettings(
  settings: readonly SnoozePresetSetting[] | null | undefined,
  nowMs = Date.now()
): ResolvedSnoozePreset[] {
  const list = settings && settings.length > 0 ? settings : DEFAULT_T3_SNOOZE_PRESETS;
  const resolved: Array<{ wakeMs: number; preset: ResolvedSnoozePreset }> = [];
  const seenWake = new Set<number>();

  for (const raw of list.slice(0, 8)) {
    if (raw.kind === "after") {
      const mins = Math.max(1, Math.round(raw.minutes));
      const wakeMs = nowMs + mins * 60_000;
      const rounded = Math.round(wakeMs / 60_000) * 60_000;
      if (seenWake.has(rounded)) continue;
      seenWake.add(rounded);

      let label: string;
      let shortLabel: string;
      if (mins < 60) {
        label = `${mins} MIN`;
        shortLabel = `${mins}M`;
      } else if (mins % 1440 === 0) {
        const d = mins / 1440;
        label = d === 1 ? "1 DAY" : `${d} DAYS`;
        shortLabel = `${d}D`;
      } else if (mins % 60 === 0) {
        const h = mins / 60;
        label = h === 1 ? "1 HOUR" : `${h} HOURS`;
        shortLabel = `${h}H`;
      } else {
        const h = Math.floor(mins / 60);
        const rm = mins % 60;
        label = `${h}H ${rm}M`;
        shortLabel = `${h}H${rm}M`;
      }
      const wakeDate = new Date(wakeMs);
      resolved.push({
        wakeMs,
        preset: {
          id: `after:${mins}`,
          label,
          shortLabel,
          sublabel: formatClock12h(wakeDate),
          snoozedUntilIso: wakeDate.toISOString()
        }
      });
      continue;
    }

    // kind === "at"
    const [hhRaw, mmRaw] = raw.time.split(":");
    const hh = Number(hhRaw);
    const mm = Number(mmRaw);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue;

    const target = new Date(nowMs);
    target.setSeconds(0, 0);
    target.setHours(hh, mm, 0, 0);

    const dayKey = raw.day.toLowerCase();
    let label = dayKey.toUpperCase();
    let shortLabel = dayKey.slice(0, 3).toUpperCase();

    if (dayKey === "today") {
      if (target.getTime() <= nowMs + 60_000) {
        target.setDate(target.getDate() + 1);
      }
      label = hh >= 17 ? "TONIGHT" : "TODAY";
      shortLabel = label;
    } else if (dayKey === "tomorrow") {
      target.setDate(target.getDate() + 1);
      label = "TOMORROW";
      shortLabel = "TMRW";
    } else if (dayKey in WEEKDAY_INDEX) {
      const wantedDow = WEEKDAY_INDEX[dayKey]!;
      const curDow = target.getDay();
      let delta = (wantedDow - curDow + 7) % 7;
      if (delta === 0) delta = 7; // T3 Code rule: weekdays mean the next one after today
      target.setDate(target.getDate() + delta);
      label = dayKey.toUpperCase();
      shortLabel = dayKey.slice(0, 3).toUpperCase();
    } else {
      continue;
    }

    const wakeMs = target.getTime();
    const rounded = Math.round(wakeMs / 60_000) * 60_000;
    if (seenWake.has(rounded)) continue;
    seenWake.add(rounded);

    resolved.push({
      wakeMs,
      preset: {
        id: `at:${dayKey}:${raw.time}`,
        label,
        shortLabel,
        sublabel: formatClock12h(target),
        snoozedUntilIso: target.toISOString()
      }
    });
  }

  return resolved.sort((a, b) => a.wakeMs - b.wakeMs).map((r) => r.preset);
}

export interface QuickPromptPreset {
  id: string;
  label: string;
  sublabel: string;
  prompt: string;
  accent: string;
}

export const QUICK_PROMPT_PRESETS: readonly QuickPromptPreset[] = [
  {
    id: "continue",
    label: "CONTINUE",
    sublabel: "KEEP GOING",
    prompt: "Continue",
    accent: "#22D3EE"
  },
  {
    id: "tests",
    label: "RUN TESTS",
    sublabel: "VERIFY & FIX",
    prompt: "Run the test suite and fix any failures.",
    accent: "#10B981"
  },
  {
    id: "commit",
    label: "COMMIT & PR",
    sublabel: "SHIP CHANGES",
    prompt: "Commit our changes cleanly and open or update the pull request.",
    accent: "#818CF8"
  },
  {
    id: "fix-ci",
    label: "FIX CI",
    sublabel: "CHECK LOGS",
    prompt: "Check the failing CI logs on this branch and fix the issues.",
    accent: "#F59E0B"
  },
  {
    id: "review",
    label: "REVIEW DIFF",
    sublabel: "SELF-AUDIT",
    prompt: "Review the current diff for bugs, edge cases, and missing tests.",
    accent: "#C084FC"
  }
];

export function isApprovalRequest(thread: ThreadShell): boolean {
  return Boolean(
    thread.pendingRuntimeRequest && APPROVAL_KINDS.has(thread.pendingRuntimeRequest.kind)
  );
}

export function isQuestionRequest(thread: ThreadShell): boolean {
  return Boolean(
    thread.pendingRuntimeRequest && QUESTION_KINDS.has(thread.pendingRuntimeRequest.kind)
  );
}

export function isThreadSettled(thread: ThreadShell): boolean {
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  return thread.settledAt !== null;
}

interface ThreadSortMeta {
  cat: ThreadCategory;
  catRank: number;
  urgent: number;
  pinRank: number;
  visitTs: number;
  updatedTs: number;
  snoozeTs: number;
  settled: boolean;
}

const threadMetaCache = new WeakMap<ThreadShell, ThreadSortMeta>();

function getThreadSortMeta(thread: ThreadShell): ThreadSortMeta {
  const cached = threadMetaCache.get(thread);
  if (cached) return cached;
  const cat = classifyThread(thread);
  const openedAt = threadOpenedTimestamp(thread);
  const visitedAt = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) || 0 : 0;
  const updatedTs = Date.parse(thread.updatedAt) || 0;
  const snoozeTs = thread.snoozedUntil ? Date.parse(thread.snoozedUntil) || 0 : 0;
  const meta: ThreadSortMeta = {
    cat,
    catRank: CATEGORY_RANK[cat],
    urgent: cat === "approval" ? 0 : cat === "question" ? 1 : 2,
    pinRank: thread.pinnedAt ? 0 : 1,
    visitTs: Math.max(openedAt, visitedAt),
    updatedTs,
    snoozeTs: Number.isFinite(snoozeTs) ? snoozeTs : 0,
    settled: isThreadSettled(thread)
  };
  threadMetaCache.set(thread, meta);
  return meta;
}

export function isThreadSnoozed(thread: ThreadShell, nowMs = Date.now()): boolean {
  if (!thread.snoozedUntil) return false;
  const ts = getThreadSortMeta(thread).snoozeTs;
  return ts > nowMs;
}

export function isThreadRunning(thread: ThreadShell): boolean {
  return (
    LIVE_STATUSES.has(thread.status) ||
    thread.activityRunStatus === "running" ||
    thread.activityRunStatus === "starting" ||
    thread.activityRunStatus === "preparing" ||
    thread.activeRunId !== null
  );
}

export function classifyThread(thread: ThreadShell): ThreadCategory {
  if (isApprovalRequest(thread)) return "approval";
  if (isQuestionRequest(thread)) return "question";
  if (thread.status === "failed") return "failed";
  if (isThreadRunning(thread)) return "running";
  if (
    thread.status === "waiting" ||
    thread.activityRunStatus === "waiting" ||
    thread.blockedOnThreadWait ||
    thread.hasActionableProposedPlan
  ) {
    return "waiting";
  }
  if (thread.status === "completed" && !isThreadSettled(thread)) return "completed";
  return "idle";
}

const CATEGORY_RANK: Record<ThreadCategory, number> = {
  approval: 0,
  question: 1,
  failed: 2,
  running: 3,
  waiting: 4,
  completed: 5,
  idle: 6
};

export function threadOpenedTimestamp(thread: ThreadShell): number {
  return typeof thread.opens?.openedAt === "number" ? thread.opens.openedAt : 0;
}

export function threadVisitTimestamp(thread: ThreadShell): number {
  return getThreadSortMeta(thread).visitTs;
}

export function compareThreads(a: ThreadShell, b: ThreadShell): number {
  const ma = getThreadSortMeta(a);
  const mb = getThreadSortMeta(b);
  // Approvals and questions always bubble to the top so they're never missed
  if (ma.urgent !== mb.urgent) return ma.urgent - mb.urgent;

  // Otherwise order by most recently visited/opened in T3 Code (Cmd+Tab feel), falling back to updatedAt
  if (ma.visitTs !== mb.visitTs) return mb.visitTs - ma.visitTs;

  if (ma.updatedTs !== mb.updatedTs) return mb.updatedTs - ma.updatedTs;

  return a.id.localeCompare(b.id);
}

export function compareThreadsByAttention(a: ThreadShell, b: ThreadShell): number {
  const ma = getThreadSortMeta(a);
  const mb = getThreadSortMeta(b);
  if (ma.catRank !== mb.catRank) return ma.catRank - mb.catRank;

  if (ma.pinRank !== mb.pinRank) return ma.pinRank - mb.pinRank;

  if (ma.visitTs !== mb.visitTs) return mb.visitTs - ma.visitTs;

  if (ma.updatedTs !== mb.updatedTs) return mb.updatedTs - ma.updatedTs;

  return a.id.localeCompare(b.id);
}

export function primaryPullRequest(thread: ThreadShell): PullRequestLink | null {
  const all = thread.pullRequests ?? [];
  const open = all.find((pr) => pr.state === "open");
  if (open) return open;
  if (all.length > 0) return all[0] ?? null;
  if (thread.linkedPullRequest) return thread.linkedPullRequest;
  if (thread.branchPullRequest) return thread.branchPullRequest;
  return null;
}

export function providerBrandInfo(
  provider: Pick<ServerProvider, "instanceId" | "driver" | "displayName" | "accentColor" | "badgeLabel">
): { label: string; color: string } {
  const driver = provider.driver.toLowerCase();
  const id = provider.instanceId.toLowerCase();
  if (provider.accentColor) {
    return {
      label: provider.displayName || provider.badgeLabel || prettyDriverName(driver, id),
      color: provider.accentColor
    };
  }
  if (driver.includes("claude")) return { label: provider.displayName || "Claude", color: "#E07A5F" };
  if (driver.includes("codex")) return { label: provider.displayName || "Codex", color: "#10B981" };
  if (driver.includes("antigravity") || id.includes("antigravity")) {
    return { label: provider.displayName || "Antigravity", color: "#38BDF8" };
  }
  if (driver.includes("opencode")) return { label: provider.displayName || "OpenCode", color: "#A78BFA" };
  if (driver.includes("cursor")) return { label: provider.displayName || "Cursor", color: "#60A5FA" };
  if (driver.includes("grok")) return { label: provider.displayName || "Grok", color: "#F59E0B" };
  return {
    label: provider.displayName || provider.badgeLabel || prettyDriverName(driver, id),
    color: "#94A3B8"
  };
}

function prettyDriverName(driver: string, id: string): string {
  if (id.includes("antigravity")) return "Antigravity";
  if (driver === "claudeagent") return "Claude";
  if (driver === "codex") return "Codex";
  if (driver === "opencode") return "OpenCode";
  return driver.slice(0, 1).toUpperCase() + driver.slice(1);
}

export function normalizeOptionSelections(
  options: ModelSelection["options"]
): ProviderOptionSelection[] {
  if (!options) return [];
  if (Array.isArray(options)) {
    return options.filter(
      (entry): entry is ProviderOptionSelection =>
        typeof entry?.id === "string" &&
        (typeof entry.value === "string" || typeof entry.value === "boolean")
    );
  }
  const out: ProviderOptionSelection[] = [];
  for (const [id, value] of Object.entries(options)) {
    if (typeof value === "string" || typeof value === "boolean") {
      out.push({ id, value });
    }
  }
  return out;
}

export function findReasoningDescriptor(
  descriptors?: ProviderOptionDescriptor[]
): ProviderOptionDescriptor | undefined {
  if (!descriptors || descriptors.length === 0) return undefined;
  const byRole = descriptors.find(
    (d) => d.type === "select" && d.role === "reasoning" && (d.options?.length ?? 0) > 0
  );
  if (byRole) return byRole;
  return descriptors.find(
    (d) =>
      d.type === "select" &&
      (d.options?.length ?? 0) > 0 &&
      /effort|reason|thought|think/i.test(`${d.id} ${d.label}`)
  );
}

export function resolveReasoningValue(
  selection: ModelSelection | undefined,
  descriptor: ProviderOptionDescriptor | undefined
): string | null {
  if (!descriptor || descriptor.type !== "select" || !descriptor.options?.length) return null;
  const opts = normalizeOptionSelections(selection?.options);
  const matched = opts.find((o) => o.id === descriptor.id);
  if (matched && typeof matched.value === "string") return matched.value;
  if (typeof descriptor.currentValue === "string") return descriptor.currentValue;
  const def = descriptor.options.find((o) => o.isDefault);
  return def?.id ?? descriptor.options[0]?.id ?? null;
}

export function formatResetCountdown(iso?: string, nowMs = Date.now()): string {
  if (!iso) return "";
  const diffMs = Date.parse(iso) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "now";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function shortModelLabel(slug: string, name?: string, shortName?: string): string {
  if (shortName && shortName.trim().length > 0) return shortName.trim();
  if (name && name.trim().length > 0) return name.trim();
  return slug
    .replace(/^claude-/, "")
    .replace(/^openai\//, "")
    .replace(/-/g, " ");
}

export type StoreChangePriority = "immediate" | "background";

export interface ToastNotice {
  target: string;
  label: string;
  accent: string;
  expiresAt: number;
}

export class T3Store {
  connectionState: "connecting" | "connected" | "offline" = "connecting";
  connectionDetail = "";
  environmentId: string | null = null;

  private projects = new Map<string, ProjectShell>();
  private threads = new Map<string, ThreadShell>();
  private projections = new Map<string, { requestKey: string; payload: ThreadProjectionPayload }>();
  private quickRequestItems = new Map<string, { requestId: string; item: ProjectionTurnItem }>();
  private quickRequestAttempted = new Set<string>();
  private locallyResolvedRequests = new Map<
    string,
    { expiresAt: number; pendingRequest?: PendingRuntimeRequestSummary }
  >();
  private static readonly LOCAL_RESOLVE_TTL_MS = 15_000;
  private turnItemDetailFetched = new Set<string>();
  private threadsVersion = 0;
  private allThreadsCache: { version: number; items: ThreadShell[] } | null = null;
  private fleetStatsCache: { version: number; nowBucket: number; stats: FleetStats } | null = null;
  private filteredThreadsCache = new Map<
    ThreadFilterMode,
    { version: number; nowBucket: number; items: ThreadShell[] }
  >();
  private approvalQueueVersion = 0;
  private approvalQueueCache: { version: number; items: PendingApprovalItem[] } | null = null;
  private questionQueueCache: { version: number; items: PendingQuestionItem[] } | null = null;
  private catalogVersion = 0;
  private fullModelCatalogCache: { version: number; entries: ModelCatalogEntry[] } | null = null;
  private favoriteModelCatalogCache: { version: number; entries: ModelCatalogEntry[] } | null = null;
  private usageVersion = 0;
  private usageCardsCache: { version: number; cards: UsageCard[] } | null = null;
  private snoozeVersion = 0;
  private snoozePresetsCache: {
    version: number;
    bucket: number;
    presets: ResolvedSnoozePreset[];
  } | null = null;
  private providers: ServerProvider[] = [];
  private favorites: ModelFavorite[] = [];
  private providerModelPreferences: Record<string, ProviderModelPreference> = {};
  private snoozePresetSettings: SnoozePresetSetting[] | null = null;
  private peerLinks: PeerLinkSummary[] = [];
  private usageLimitSources: UsageLimitSourceSnapshot[] = [];

  filterMode: ThreadFilterMode = "active";
  modelScope: ModelCatalogScope = "favorites";
  focusedThreadId: string | null = null;
  private lastAppOpenedThreadId: string | null = null;
  private lastManualScrubAt = 0;
  scrubIdleReturnMs = 20_000;
  private scrubReturnTimer: NodeJS.Timeout | null = null;
  usageIndex = 0;
  promptDialIndex = 0;
  snoozeDialIndex = 0;
  promptSuggestion: PromptSuggestion | null = null;
  private overlays = new Map<string, DeckOverlay>();

  get overlay(): DeckOverlay {
    return this.getOverlay("default");
  }

  set overlay(next: DeckOverlay) {
    if (next.kind === "none") {
      this.overlays.delete("default");
    } else {
      this.overlays.set("default", next);
    }
  }

  getOverlay(deviceId = "default"): DeckOverlay {
    return this.overlays.get(deviceId) ?? { kind: "none" };
  }

  private setOverlayFor(deviceId: string, next: DeckOverlay): void {
    if (next.kind === "none") {
      this.overlays.delete(deviceId);
    } else {
      this.overlays.set(deviceId, next);
    }
    if (this.isPeekingAway()) {
      this.scheduleScrubReturnTimer();
    }
  }

  stepPromptDial(ticks: number): number {
    const total = 2 + QUICK_PROMPT_PRESETS.length;
    this.promptDialIndex = (((this.promptDialIndex + ticks) % total) + total) % total;
    this.emit();
    return this.promptDialIndex;
  }

  stepSnoozeDial(ticks: number): number {
    const presets = this.getResolvedSnoozePresets();
    const total = Math.max(1, presets.length);
    this.snoozeDialIndex = (((this.snoozeDialIndex + ticks) % total) + total) % total;
    this.emit();
    return this.snoozeDialIndex;
  }

  /** While user is spinning the Model dial, holds the preview index before press-to-apply. */
  pendingModelIndex: number | null = null;
  private pendingModelTimer: NodeJS.Timeout | null = null;

  private toasts = new Map<string, ToastNotice>();
  private toastTimers = new Map<string, NodeJS.Timeout>();
  private listeners = new Set<(priority: StoreChangePriority) => void>();

  subscribe(listener: (priority: StoreChangePriority) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(priority: StoreChangePriority = "immediate"): void {
    for (const listener of this.listeners) {
      listener(priority);
    }
  }

  setConnection(state: "connecting" | "connected" | "offline", detail = ""): void {
    this.connectionState = state;
    this.connectionDetail = detail;
    this.emit();
  }

  applyConfigSnapshot(config: ServerConfigPayload): void {
    if (config.environment?.environmentId) {
      this.environmentId = config.environment.environmentId;
    }
    if (Array.isArray(config.providers)) {
      this.providers = config.providers;
      this.catalogVersion += 1;
      this.usageVersion += 1;
    }
    if (config.settings) {
      this.applySettingsUpdated(config.settings, false);
    }
    this.emit();
  }

  applySettingsUpdated(settings: ServerSettingsPayload, shouldEmit = true): void {
    if (Array.isArray(settings.favorites)) {
      this.favorites = settings.favorites;
      this.catalogVersion += 1;
    } else if (settings.favorites === null) {
      this.favorites = [];
      this.catalogVersion += 1;
    }
    if (settings.providerModelPreferences && typeof settings.providerModelPreferences === "object") {
      this.providerModelPreferences = settings.providerModelPreferences;
      this.catalogVersion += 1;
    } else if (settings.providerModelPreferences === null) {
      this.providerModelPreferences = {};
      this.catalogVersion += 1;
    }
    if (Array.isArray(settings.snoozePresets)) {
      this.snoozePresetSettings = settings.snoozePresets;
      this.snoozeVersion += 1;
    } else if (settings.snoozePresets === null) {
      this.snoozePresetSettings = null;
      this.snoozeVersion += 1;
    }
    if (shouldEmit) this.emit();
  }

  applyProvidersUpdated(providers: ServerProvider[]): void {
    this.providers = providers;
    this.catalogVersion += 1;
    this.usageVersion += 1;
    this.emit("background");
  }

  applyUsageLimitSourcesUpdated(sources: UsageLimitSourceSnapshot[]): void {
    this.usageLimitSources = sources;
    this.usageVersion += 1;
    this.emit("background");
  }

  applyPeerLinksUpdated(links: PeerLinkSummary[]): void {
    this.peerLinks = links;
    this.emit();
  }

  getPeerLinks(): PeerLinkSummary[] {
    return this.peerLinks;
  }

  private isRequestLocallyResolved(
    threadId: string,
    requestId: string,
    nowMs = Date.now()
  ): boolean {
    const key = `${threadId}::${requestId}`;
    const entry = this.locallyResolvedRequests.get(key);
    if (!entry) return false;
    if (entry.expiresAt <= nowMs) {
      this.locallyResolvedRequests.delete(key);
      return false;
    }
    return true;
  }

  private sanitizeThreadForLocalResolutions(thread: ThreadShell): ThreadShell {
    const req = thread.pendingRuntimeRequest;
    if (req && this.isRequestLocallyResolved(thread.id, req.id)) {
      return { ...thread, pendingRuntimeRequest: null };
    }
    return thread;
  }

  applyShellSnapshot(
    projects: ProjectShell[],
    threads: ThreadShell[],
    isEnrichmentOnly: boolean
  ): void {
    if (isEnrichmentOnly) {
      for (const project of projects) {
        this.projects.set(project.id, project);
      }
      this.approvalQueueVersion += 1;
      this.emit();
      return;
    }

    this.projects.clear();
    for (const project of projects) {
      if (!project.deletedAt) this.projects.set(project.id, project);
    }

    this.threads.clear();
    this.projections.clear();
    this.quickRequestItems.clear();
    this.quickRequestAttempted.clear();
    this.turnItemDetailFetched.clear();
    for (const thread of threads) {
      if (!thread.deletedAt && !thread.archivedAt) {
        this.threads.set(thread.id, this.sanitizeThreadForLocalResolutions(thread));
      }
    }
    this.threadsVersion += 1;
    this.approvalQueueVersion += 1;

    // Snap initial focus to the thread currently open / most recently visited in T3 Code
    const mostRecent = this.findMostRecentlyVisitedThread();
    if (mostRecent) {
      this.focusedThreadId = mostRecent.id;
      this.lastAppOpenedThreadId = mostRecent.id;
    } else {
      this.ensureValidFocus();
    }
    this.emit();
  }

  applyProjectUpdated(project: ProjectShell): void {
    if (project.deletedAt) {
      this.projects.delete(project.id);
    } else {
      this.projects.set(project.id, project);
    }
    this.approvalQueueVersion += 1;
    this.emit();
  }

  applyProjectRemoved(projectId: string): void {
    this.projects.delete(projectId);
    this.approvalQueueVersion += 1;
    this.emit();
  }

  applyThreadUpdated(thread: ThreadShell, location: "active" | "archive"): void {
    const prev = this.threads.get(thread.id);
    const sanitized = this.sanitizeThreadForLocalResolutions(thread);
    const hadProjection = this.projections.has(sanitized.id);
    const hadQuick = this.quickRequestItems.has(sanitized.id);
    let affectsApprovalQueue =
      Boolean(prev?.pendingRuntimeRequest) ||
      Boolean(sanitized.pendingRuntimeRequest) ||
      hadProjection ||
      hadQuick ||
      prev?.title !== sanitized.title;

    let switchedAppThread = false;
    if (location === "archive" || sanitized.deletedAt || sanitized.archivedAt) {
      this.threads.delete(sanitized.id);
      this.projections.delete(sanitized.id);
      this.quickRequestItems.delete(sanitized.id);
    } else {
      this.threads.set(sanitized.id, sanitized);
      const prevReqId = prev?.pendingRuntimeRequest?.id ?? null;
      const nextReqId = sanitized.pendingRuntimeRequest?.id ?? null;
      if (prevReqId !== nextReqId) {
        affectsApprovalQueue = true;
        const existingQuick = this.quickRequestItems.get(sanitized.id);
        if (existingQuick && existingQuick.requestId !== nextReqId) {
          this.quickRequestItems.delete(sanitized.id);
        }
        this.projections.delete(sanitized.id);
      }

      // Auto-follow only when the user actually switches/opens a thread in T3 Code
      // (`opens.openedAt` advances), NOT on background `lastVisitedAt` read-watermark ticks
      // while streaming in an already-open thread (which would fight Dial 1 scrubbing).
      if (!sanitized.lineage?.parentThreadId) {
        const prevOpened = prev ? threadOpenedTimestamp(prev) : 0;
        const nextOpened = threadOpenedTimestamp(sanitized);
        const prevVisited = prev?.lastVisitedAt ? Date.parse(prev.lastVisitedAt) || 0 : 0;
        const nextVisited = sanitized.lastVisitedAt ? Date.parse(sanitized.lastVisitedAt) || 0 : 0;

        const switchedByOpen = nextOpened > prevOpened;
        const switchedByVisitOnDifferentThread =
          nextVisited > prevVisited &&
          sanitized.id !== this.lastAppOpenedThreadId &&
          Date.now() - this.lastManualScrubAt > 8_000;

        if (switchedByOpen || switchedByVisitOnDifferentThread) {
          switchedAppThread = true;
          this.lastAppOpenedThreadId = sanitized.id;
          this.clearScrubReturnTimer();
          if (this.focusedThreadId !== sanitized.id) {
            this.focusedThreadId = sanitized.id;
            this.clearPendingModel();
          }
        }
      }
    }
    this.threadsVersion += 1;
    if (affectsApprovalQueue) {
      this.approvalQueueVersion += 1;
    }
    this.ensureValidFocus();
    if (affectsApprovalQueue && this.overlays.size > 0) {
      this.reconcileOverlayAfterUpdate();
    }
    const urgent = affectsApprovalQueue || switchedAppThread;
    this.emit(urgent ? "immediate" : "background");
  }

  private findMostRecentlyVisitedThread(): ThreadShell | null {
    let best: ThreadShell | null = null;
    let bestTs = 0;
    for (const t of this.threads.values()) {
      if (t.deletedAt || t.archivedAt || t.lineage?.parentThreadId) continue;
      const ts = threadVisitTimestamp(t);
      if (ts > bestTs) {
        bestTs = ts;
        best = t;
      }
    }
    return best;
  }

  applyThreadRemoved(threadId: string): void {
    this.threads.delete(threadId);
    this.projections.delete(threadId);
    this.quickRequestItems.delete(threadId);
    this.threadsVersion += 1;
    this.approvalQueueVersion += 1;
    this.ensureValidFocus();
    this.reconcileOverlayAfterUpdate();
    this.emit();
  }

  setToast(target: string, label: string, accent = "#10B981", durationMs = 1500): void {
    const prev = this.toastTimers.get(target);
    if (prev) clearTimeout(prev);

    this.toasts.set(target, { target, label, accent, expiresAt: Date.now() + durationMs });
    this.toastTimers.set(
      target,
      setTimeout(() => {
        this.toasts.delete(target);
        this.toastTimers.delete(target);
        this.emit();
      }, durationMs)
    );
    this.emit();
  }

  getToast(target: string): ToastNotice | undefined {
    const toast = this.toasts.get(target);
    if (!toast) return undefined;
    if (toast.expiresAt <= Date.now()) {
      this.toasts.delete(target);
      return undefined;
    }
    return toast;
  }

  getProjectName(projectId: string): string {
    return this.projects.get(projectId)?.title ?? "T3";
  }

  getProjectById(projectId: string): ProjectShell | null {
    return this.projects.get(projectId) ?? null;
  }

  /** Projects ordered for the New Chat picker: pinned first, then most recently active thread, then title. */
  getLaunchProjects(): ProjectShell[] {
    const latestActivityByProject = new Map<string, number>();
    for (const t of this.getAllThreads()) {
      const ts = Math.max(threadVisitTimestamp(t), Date.parse(t.updatedAt) || 0);
      const prev = latestActivityByProject.get(t.projectId) ?? 0;
      if (ts > prev) latestActivityByProject.set(t.projectId, ts);
    }

    return [...this.projects.values()]
      .filter((p) => !p.deletedAt && !p.archivedAt)
      .sort((a, b) => {
        const pinA = a.pinnedAt ? 0 : 1;
        const pinB = b.pinnedAt ? 0 : 1;
        if (pinA !== pinB) return pinA - pinB;
        const actA = latestActivityByProject.get(a.id) ?? 0;
        const actB = latestActivityByProject.get(b.id) ?? 0;
        if (actA !== actB) return actB - actA;
        return a.title.localeCompare(b.title);
      });
  }

  getDefaultModelSelectionForProject(project: ProjectShell): ModelSelection | null {
    if (project.defaultModelSelection?.model) {
      return project.defaultModelSelection;
    }
    const focused = this.getFocusedThread();
    if (focused?.modelSelection?.model) {
      return focused.modelSelection;
    }
    const firstFav = this.getFavoriteModelCatalog()[0] ?? this.getFullModelCatalog()[0];
    if (firstFav) {
      return {
        instanceId: firstFav.instanceId,
        provider: firstFav.driver,
        model: firstFav.slug
      };
    }
    return null;
  }

  getResolvedSnoozePresets(nowMs?: number): ResolvedSnoozePreset[] {
    if (nowMs !== undefined) {
      return resolveSnoozePresetSettings(this.snoozePresetSettings, nowMs);
    }
    const now = Date.now();
    const bucket = Math.floor(now / 30_000);
    if (
      this.snoozePresetsCache &&
      this.snoozePresetsCache.version === this.snoozeVersion &&
      this.snoozePresetsCache.bucket === bucket
    ) {
      return this.snoozePresetsCache.presets;
    }
    const presets = resolveSnoozePresetSettings(this.snoozePresetSettings, now);
    this.snoozePresetsCache = { version: this.snoozeVersion, bucket, presets };
    return presets;
  }

  /** Preset #0 (soonest in T3 Code settings) — triggered by short tap on Snooze key. */
  getDefaultSnoozePreset(nowMs?: number): ResolvedSnoozePreset {
    const all = this.getResolvedSnoozePresets(nowMs);
    const baseMs = nowMs ?? Date.now();
    return (
      all[0] ?? {
        id: "after:60",
        label: "1 HOUR",
        shortLabel: "1H",
        sublabel: formatClock12h(new Date(baseMs + 3_600_000)),
        snoozedUntilIso: new Date(baseMs + 3_600_000).toISOString()
      }
    );
  }

  /** Presets #1..#7 (up to 7 remaining T3 Code presets) — placed in Hold Snooze overlay alongside BACK. */
  getSecondarySnoozePresets(nowMs?: number): ResolvedSnoozePreset[] {
    return this.getResolvedSnoozePresets(nowMs).slice(1, 8);
  }

  getAllThreads(): ThreadShell[] {
    if (this.allThreadsCache && this.allThreadsCache.version === this.threadsVersion) {
      return this.allThreadsCache.items;
    }
    const items: ThreadShell[] = [];
    for (const t of this.threads.values()) {
      if (!t.deletedAt && !t.archivedAt) items.push(t);
    }
    this.allThreadsCache = { version: this.threadsVersion, items };
    return items;
  }

  getFleetStats(): FleetStats {
    const nowMs = Date.now();
    const nowBucket = Math.floor(nowMs / 10_000);
    if (
      this.fleetStatsCache &&
      this.fleetStatsCache.version === this.threadsVersion &&
      this.fleetStatsCache.nowBucket === nowBucket
    ) {
      return this.fleetStatsCache.stats;
    }
    let approvals = 0;
    let questions = 0;
    let failed = 0;
    let running = 0;
    let waiting = 0;
    let active = 0;

    const all = this.getAllThreads();
    for (const thread of all) {
      const meta = getThreadSortMeta(thread);
      const cat = meta.cat;
      const isTopLevel = !thread.lineage?.parentThreadId;
      if (cat === "approval") approvals++;
      else if (cat === "question") questions++;
      else if (cat === "failed" && isTopLevel && !meta.settled) failed++;
      else if (cat === "running") running++;
      else if (cat === "waiting" && isTopLevel) waiting++;

      if (isTopLevel && !meta.settled && !(meta.snoozeTs > nowMs)) {
        active++;
      }
    }

    const stats: FleetStats = { approvals, questions, failed, running, waiting, active, total: all.length };
    this.fleetStatsCache = { version: this.threadsVersion, nowBucket, stats };
    return stats;
  }

  getFilteredThreads(mode: ThreadFilterMode = this.filterMode): ThreadShell[] {
    const nowMs = Date.now();
    const nowBucket = Math.floor(nowMs / 10_000);
    const cached = this.filteredThreadsCache.get(mode);
    if (cached && cached.version === this.threadsVersion && cached.nowBucket === nowBucket) {
      return cached.items;
    }

    const all = this.getAllThreads();
    const filtered = all.filter((thread) => {
      const meta = getThreadSortMeta(thread);
      const cat = meta.cat;
      const isSubagent = Boolean(thread.lineage?.parentThreadId);
      const needsHuman = cat === "approval" || cat === "question";

      // Subagents only surface when they actively need approval/input or are live under "running"
      if (isSubagent && !needsHuman && !(mode === "running" && cat === "running")) {
        return false;
      }

      switch (mode) {
        case "attention":
          return (
            cat === "approval" ||
            cat === "question" ||
            (cat === "failed" && !meta.settled) ||
            Boolean(thread.hasActionableProposedPlan)
          );
        case "running":
          return cat === "running" || cat === "waiting" || needsHuman;
        case "pinned":
          return Boolean(thread.pinnedAt);
        case "active":
          return needsHuman || (!meta.settled && !(meta.snoozeTs > nowMs));
        case "all":
          return true;
      }
    });

    const sorted =
      mode === "attention"
        ? filtered.sort(compareThreadsByAttention)
        : filtered.sort(compareThreads);
    this.filteredThreadsCache.set(mode, { version: this.threadsVersion, nowBucket, items: sorted });
    return sorted;
  }

  getFocusedThread(): ThreadShell | null {
    if (this.focusedThreadId) {
      const found = this.threads.get(this.focusedThreadId);
      if (found && !found.deletedAt && !found.archivedAt) return found;
    }
    const list = this.getFilteredThreads();
    return list[0] ?? this.getFilteredThreads("all")[0] ?? null;
  }

  getFocusedIndex(): { index: number; total: number } {
    const list = this.getFilteredThreads();
    if (list.length === 0) return { index: -1, total: 0 };
    const focused = this.getFocusedThread();
    const idx = focused ? list.findIndex((t) => t.id === focused.id) : 0;
    return { index: idx >= 0 ? idx : 0, total: list.length };
  }

  /** Highest-priority thread needing approval, question, failure triage, or currently running. */
  getNextAttentionThread(): ThreadShell | null {
    const attention = this.getFilteredThreads("attention");
    if (attention.length > 0) return attention[0] ?? null;
    const running = this.getFilteredThreads("running");
    if (running.length > 0) return running[0] ?? null;
    return this.getFilteredThreads("active")[0] ?? null;
  }

  /** Returns the focused thread if it has an approval/question, otherwise the first pending thread globally. */
  getActionableApprovalThread(): ThreadShell | null {
    const focused = this.getFocusedThread();
    if (focused && (isApprovalRequest(focused) || isQuestionRequest(focused))) {
      return focused;
    }
    const attention = this.getFilteredThreads("attention");
    return attention.find((t) => isApprovalRequest(t) || isQuestionRequest(t)) ?? null;
  }

  getCurrentAppThread(): ThreadShell | null {
    if (this.lastAppOpenedThreadId) {
      const current = this.threads.get(this.lastAppOpenedThreadId);
      if (current && !current.deletedAt && !current.archivedAt) {
        return current;
      }
    }
    return this.findMostRecentlyVisitedThread();
  }

  isPeekingAway(): boolean {
    const current = this.getCurrentAppThread();
    const focused = this.getFocusedThread();
    return Boolean(current && focused && current.id !== focused.id);
  }

  clearScrubReturnTimer(): void {
    if (this.scrubReturnTimer) {
      clearTimeout(this.scrubReturnTimer);
      this.scrubReturnTimer = null;
    }
  }

  scheduleScrubReturnTimer(): void {
    this.clearScrubReturnTimer();
    if (this.scrubIdleReturnMs <= 0 || !this.isPeekingAway()) return;
    this.scrubReturnTimer = setTimeout(() => {
      this.scrubReturnTimer = null;
      // Never yank focus away while the user has an interactive overlay open.
      if (this.overlays.size > 0) {
        this.scheduleScrubReturnTimer();
        return;
      }
      this.returnToCurrentThread();
    }, this.scrubIdleReturnMs);
    this.scrubReturnTimer.unref?.();
  }

  markCurrentAppThread(threadId: string): void {
    if (this.threads.has(threadId)) {
      this.lastAppOpenedThreadId = threadId;
      this.focusedThreadId = threadId;
      this.clearScrubReturnTimer();
      this.clearPendingModel();
      this.emit();
    }
  }

  returnToCurrentThread(): ThreadShell | null {
    this.clearScrubReturnTimer();
    const current = this.getCurrentAppThread();
    if (!current) return null;
    if (this.focusedThreadId !== current.id) {
      this.focusedThreadId = current.id;
      this.clearPendingModel();
      this.emit();
    }
    return current;
  }

  focusThread(threadId: string): void {
    this.focusedThreadId = threadId;
    this.clearPendingModel();
    if (this.isPeekingAway()) {
      this.scheduleScrubReturnTimer();
    } else {
      this.clearScrubReturnTimer();
    }
    this.emit();
  }

  stepFocus(ticks: number): ThreadShell | null {
    const list = this.getFilteredThreads();
    if (list.length === 0) return null;
    const { index } = this.getFocusedIndex();
    const base = index >= 0 ? index : 0;
    const nextIdx = ((base + ticks) % list.length + list.length) % list.length;
    const next = list[nextIdx] ?? null;
    if (next) {
      this.focusedThreadId = next.id;
      this.lastManualScrubAt = Date.now();
      this.clearPendingModel();
      if (this.isPeekingAway()) {
        this.scheduleScrubReturnTimer();
      } else {
        this.clearScrubReturnTimer();
      }
      this.emit();
    }
    return next;
  }

  cycleFilterMode(): ThreadFilterMode {
    const idx = FILTER_CYCLE.indexOf(this.filterMode);
    this.filterMode = FILTER_CYCLE[(idx + 1) % FILTER_CYCLE.length] ?? "active";
    this.ensureValidFocus(true);
    this.emit();
    return this.filterMode;
  }

  private ensureValidFocus(preferFilteredFirst = false): void {
    if (!preferFilteredFirst && this.focusedThreadId && this.threads.has(this.focusedThreadId)) {
      return;
    }
    const list = this.getFilteredThreads();
    if (preferFilteredFirst && list.length > 0) {
      if (!this.focusedThreadId || !list.some((t) => t.id === this.focusedThreadId)) {
        this.focusedThreadId = list[0]!.id;
      }
      return;
    }
    this.focusedThreadId = list[0]?.id ?? this.getFilteredThreads("all")[0]?.id ?? null;
  }

  // ---- Model & Provider Catalog ----

  getFullModelCatalog(): ModelCatalogEntry[] {
    if (
      this.fullModelCatalogCache &&
      this.fullModelCatalogCache.version === this.catalogVersion
    ) {
      return this.fullModelCatalogCache.entries;
    }
    const favKeys = new Set(this.favorites.map((f) => `${f.provider}::${f.model}`));
    const entries: ModelCatalogEntry[] = [];

    for (const provider of this.providers) {
      if (!provider.enabled || provider.status !== "ready") continue;
      if (!provider.models || provider.models.length === 0) continue;
      const brand = providerBrandInfo(provider);
      const supportedModes =
        provider.supportedRuntimeModes && provider.supportedRuntimeModes.length > 0
          ? provider.supportedRuntimeModes
          : [...RUNTIME_MODE_ORDER];
      const supportsPlanMode = provider.showInteractionModeToggle !== false;

      const pref = this.providerModelPreferences[provider.instanceId];
      const hidden = new Set(pref?.hiddenModels ?? []);
      const orderIndex = new Map((pref?.modelOrder ?? []).map((slug, idx) => [slug, idx]));

      // Preserve T3 Code's exact native order (honoring explicit providerModelPreferences.modelOrder)
      const visibleModels = provider.models
        .map((m, idx) => ({ m, idx }))
        .filter(({ m }) => !m.isLegacy && !hidden.has(m.slug))
        .sort((a, b) => {
          const ordA = orderIndex.get(a.m.slug);
          const ordB = orderIndex.get(b.m.slug);
          if (ordA !== undefined && ordB !== undefined) return ordA - ordB;
          if (ordA !== undefined) return -1;
          if (ordB !== undefined) return 1;
          return a.idx - b.idx;
        })
        .map(({ m }) => m);

      for (const m of visibleModels) {
        const isFav =
          favKeys.has(`${provider.instanceId}::${m.slug}`) ||
          favKeys.has(`${provider.driver}::${m.slug}`);
        entries.push({
          instanceId: provider.instanceId,
          driver: provider.driver,
          providerLabel: brand.label,
          accentColor: brand.color,
          slug: m.slug,
          name: m.name,
          shortName: shortModelLabel(m.slug, m.name, m.shortName),
          isLegacy: Boolean(m.isLegacy),
          isDefault: Boolean(m.isDefault),
          isFavorite: isFav,
          reasoningDescriptor: findReasoningDescriptor(m.capabilities?.optionDescriptors),
          supportedRuntimeModes: supportedModes,
          supportsPlanMode
        });
      }
    }
    this.fullModelCatalogCache = { version: this.catalogVersion, entries };
    return entries;
  }

  getFavoriteModelCatalog(): ModelCatalogEntry[] {
    if (
      this.favoriteModelCatalogCache &&
      this.favoriteModelCatalogCache.version === this.catalogVersion
    ) {
      return this.favoriteModelCatalogCache.entries;
    }
    if (this.favorites.length === 0) {
      this.favoriteModelCatalogCache = { version: this.catalogVersion, entries: [] };
      return [];
    }
    const full = this.getFullModelCatalog();
    const byExact = new Map<string, ModelCatalogEntry>();
    for (const entry of full) {
      byExact.set(`${entry.instanceId}::${entry.slug}`, entry);
    }

    const ordered: ModelCatalogEntry[] = [];
    const seen = new Set<string>();
    for (const fav of this.favorites) {
      const exactKey = `${fav.provider}::${fav.model}`;
      const matched =
        byExact.get(exactKey) ??
        full.find((entry) => entry.driver === fav.provider && entry.slug === fav.model);
      if (!matched) continue;
      const dedupeKey = `${matched.instanceId}::${matched.slug}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      ordered.push({ ...matched, isFavorite: true });
    }
    this.favoriteModelCatalogCache = { version: this.catalogVersion, entries: ordered };
    return ordered;
  }

  getEffectiveModelScope(): ModelCatalogScope {
    if (this.modelScope === "favorites" && this.getFavoriteModelCatalog().length > 0) {
      return "favorites";
    }
    return "all";
  }

  toggleModelScope(): ModelCatalogScope {
    const hasFavs = this.getFavoriteModelCatalog().length > 0;
    if (!hasFavs) {
      this.modelScope = "all";
    } else {
      this.modelScope = this.modelScope === "favorites" ? "all" : "favorites";
    }
    this.clearPendingModel();
    this.emit();
    return this.getEffectiveModelScope();
  }

  getModelCatalog(scope: ModelCatalogScope = this.modelScope): ModelCatalogEntry[] {
    if (scope === "favorites") {
      const favs = this.getFavoriteModelCatalog();
      if (favs.length > 0) return favs;
    }
    return this.getFullModelCatalog();
  }

  /** Looks up the thread's actual model in the full catalog (even when picker is in favorites mode). */
  getThreadModelEntry(thread: ThreadShell | null): ModelCatalogEntry | null {
    if (!thread) return null;
    const full = this.getFullModelCatalog();
    const inst = thread.modelSelection?.instanceId || thread.providerInstanceId;
    const slug = thread.modelSelection?.model;
    return (
      full.find((c) => c.instanceId === inst && c.slug === slug) ??
      full.find((c) => c.slug === slug) ??
      null
    );
  }

  getActiveModelEntry(thread: ThreadShell | null): {
    catalog: ModelCatalogEntry[];
    activeIndex: number;
    entry: ModelCatalogEntry | null;
    scope: ModelCatalogScope;
    hasFavorites: boolean;
  } {
    const hasFavorites = this.getFavoriteModelCatalog().length > 0;
    const scope = this.getEffectiveModelScope();
    const catalog = this.getModelCatalog(scope);
    const threadEntry = this.getThreadModelEntry(thread);

    if (!thread || catalog.length === 0) {
      return { catalog, activeIndex: -1, entry: threadEntry, scope, hasFavorites };
    }
    const inst = thread.modelSelection?.instanceId || thread.providerInstanceId;
    const slug = thread.modelSelection?.model;
    let idx = catalog.findIndex((c) => c.instanceId === inst && c.slug === slug);
    if (idx < 0) {
      idx = catalog.findIndex((c) => c.slug === slug);
    }
    return {
      catalog,
      activeIndex: idx,
      entry: idx >= 0 ? (catalog[idx] ?? null) : threadEntry,
      scope,
      hasFavorites
    };
  }

  scrubModel(ticks: number): ModelCatalogEntry | null {
    const thread = this.getFocusedThread();
    const { catalog, activeIndex } = this.getActiveModelEntry(thread);
    if (catalog.length === 0) return null;

    let nextIdx: number;
    if (this.pendingModelIndex !== null) {
      nextIdx = (this.pendingModelIndex + ticks + catalog.length * 10) % catalog.length;
    } else if (activeIndex >= 0) {
      nextIdx = (activeIndex + ticks + catalog.length * 10) % catalog.length;
    } else {
      // Current thread model is not in favorites yet: first tick enters start/end of favorites cleanly
      nextIdx = ticks >= 0 ? 0 : catalog.length - 1;
    }
    this.pendingModelIndex = nextIdx;

    if (this.pendingModelTimer) clearTimeout(this.pendingModelTimer);
    this.pendingModelTimer = setTimeout(() => {
      this.pendingModelIndex = null;
      this.pendingModelTimer = null;
      this.emit();
    }, 6000);

    this.emit();
    return catalog[nextIdx] ?? null;
  }

  clearPendingModel(): void {
    if (this.pendingModelTimer) {
      clearTimeout(this.pendingModelTimer);
      this.pendingModelTimer = null;
    }
    this.pendingModelIndex = null;
  }

  // ---- Usage Cards ----

  getUsageCards(): UsageCard[] {
    if (this.usageCardsCache && this.usageCardsCache.version === this.usageVersion) {
      return this.usageCardsCache.cards;
    }
    const cards: UsageCard[] = [];
    const seen = new Set<string>();

    const makeCard = (
      id: string,
      label: string,
      driver: string,
      accentColor: string,
      windows: UsageWindow[],
      checkedAt?: string,
      unavailable?: { reason: string; message?: string }
    ): UsageCard | null => {
      if (windows.length === 0) {
        if (!unavailable || unavailable.reason === "unsupported") return null;
        return {
          id,
          label,
          driver,
          accentColor,
          checkedAt,
          unavailable
        };
      }
      const pickHighest = (kind: UsageWindow["kind"]): UsageWindow | undefined => {
        const matches = windows.filter((w) => w.kind === kind);
        if (matches.length === 0) return undefined;
        return matches.reduce((best, cur) => (cur.usedPercent > best.usedPercent ? cur : best));
      };
      const sessionWindow = pickHighest("session");
      const weeklyWindow = pickHighest("weekly");
      const extraWindow =
        pickHighest("monthly") ??
        windows.find((w) => w !== sessionWindow && w !== weeklyWindow);
      return {
        id,
        label,
        driver,
        accentColor,
        sessionWindow,
        weeklyWindow,
        extraWindow,
        checkedAt
      };
    };

    for (const provider of this.providers) {
      const windows = provider.usageLimits?.windows ?? [];
      const unavailable = provider.usageLimits?.unavailable;
      if (windows.length === 0 && (!unavailable || unavailable.reason === "unsupported")) continue;
      const brand = providerBrandInfo(provider);
      const card = makeCard(
        provider.instanceId,
        brand.label,
        provider.driver,
        brand.color,
        windows,
        provider.usageLimits?.checkedAt,
        unavailable
      );
      if (card) {
        seen.add(card.id);
        cards.push(card);
      }
    }

    for (const src of this.usageLimitSources) {
      for (const acct of src.accounts) {
        const key = `${src.id}:${acct.id}`;
        if (seen.has(key)) continue;
        const windows = acct.usageLimits?.windows ?? [];
        const unavailable = acct.usageLimits?.unavailable;
        if (windows.length === 0 && (!unavailable || unavailable.reason === "unsupported")) continue;
        const brand = providerBrandInfo({
          instanceId: acct.id,
          driver: acct.driver,
          displayName: acct.plan ? `${prettyDriverName(acct.driver, acct.id)} (${acct.plan})` : undefined
        });
        const card = makeCard(
          key,
          brand.label,
          acct.driver,
          brand.color,
          windows,
          acct.usageLimits?.checkedAt,
          unavailable
        );
        if (card) {
          seen.add(key);
          cards.push(card);
        }
      }
    }

    this.usageCardsCache = { version: this.usageVersion, cards };
    return cards;
  }

  stepUsageCard(ticks: number): UsageCard | null {
    const cards = this.getUsageCards();
    if (cards.length === 0) return null;
    this.usageIndex = (this.usageIndex + ticks + cards.length * 10) % cards.length;
    this.emit();
    return cards[this.usageIndex] ?? null;
  }

  getCurrentUsageCard(): { card: UsageCard | null; index: number; total: number } {
    const cards = this.getUsageCards();
    if (cards.length === 0) return { card: null, index: -1, total: 0 };
    const idx = ((this.usageIndex % cards.length) + cards.length) % cards.length;
    return { card: cards[idx] ?? null, index: idx, total: cards.length };
  }

  // ---- On-demand Thread Projections, Prompt Suggestions & Approval/Question Queues ----

  setPromptSuggestion(suggestion: PromptSuggestion | null): void {
    const prev = this.promptSuggestion;
    if (
      prev?.threadId === suggestion?.threadId &&
      prev?.runId === suggestion?.runId &&
      prev?.text === suggestion?.text
    ) {
      return;
    }
    this.promptSuggestion = suggestion;
    this.emit();
  }

  applyThreadProjection(
    threadId: string,
    payload: ThreadProjectionPayload,
    fetchedRequestKey?: string
  ): void {
    const thread = this.threads.get(threadId);
    const currentReqId = thread?.pendingRuntimeRequest?.id ?? null;
    const prev = this.projections.get(threadId);

    const payloadHasCurrentReq = Boolean(
      currentReqId &&
        (payload.runtimeRequests?.some((r) => r.id === currentReqId) ||
          payload.turnItems?.some(
            (it) => it.id === currentReqId || it.requestId === currentReqId
          ))
    );

    if (fetchedRequestKey && fetchedRequestKey !== currentReqId && !payloadHasCurrentReq) {
      // Stale in-flight projection from an earlier request that has since resolved or been
      // superseded — discard so its outdated "pending" runtimeRequests never reappear.
      return;
    }
    const requestKey = currentReqId ?? fetchedRequestKey ?? "none";

    // Preserve any already-hydrated diff fields from previous getTurnItem calls for identical item IDs.
    if (prev?.payload.turnItems && payload.turnItems) {
      const prevById = new Map(prev.payload.turnItems.map((it) => [it.id, it]));
      payload = {
        ...payload,
        turnItems: payload.turnItems.map((it) => {
          if (it.type !== "file_change") return it;
          const old = prevById.get(it.id);
          if (!old) return it;
          return {
            ...it,
            diffStr: it.diffStr ?? old.diffStr,
            oldStr: it.oldStr ?? old.oldStr,
            newStr: it.newStr ?? old.newStr,
            additions: it.additions ?? old.additions,
            deletions: it.deletions ?? old.deletions
          };
        })
      };
    }
    this.projections.set(threadId, { requestKey, payload });
    if (currentReqId && requestKey === currentReqId) {
      const quick = this.quickRequestItems.get(threadId);
      if (quick && quick.requestId === currentReqId) {
        this.quickRequestItems.delete(threadId);
      }
    }
    this.approvalQueueVersion += 1;
    this.reconcileOverlayAfterUpdate();
    this.emit();
  }

  /**
   * Fast-path (~5ms) turn-item hydration for a newly-arrived pending runtime request via
   * `orchestration.getTurnItem`, avoiding the multi-second `getThreadProjection` wait.
   */
  applyQuickRequestItem(
    threadId: string,
    requestId: string,
    item: ProjectionTurnItem | null
  ): void {
    const attemptKey = `${threadId}::${requestId}`;
    if (this.quickRequestAttempted.size >= 300) {
      this.quickRequestAttempted.clear();
    }
    this.quickRequestAttempted.add(attemptKey);
    if (!item) return;
    if (this.isRequestLocallyResolved(threadId, requestId)) return;

    const thread = this.threads.get(threadId);
    if (!thread || thread.pendingRuntimeRequest?.id !== requestId) return;
    if (this.projections.get(threadId)?.requestKey === requestId) return;

    this.quickRequestItems.set(threadId, { requestId, item });
    this.approvalQueueVersion += 1;
    this.reconcileOverlayAfterUpdate();
    this.emit();
  }

  /**
   * Returns pending runtime requests that can be fast-path hydrated via a single lightweight
   * `orchestration.getTurnItem` RPC (~5ms) before the full thread projection arrives.
   */
  getQuickRequestTargets(): Array<{ threadId: string; requestId: string; itemId: string }> {
    const out: Array<{ threadId: string; requestId: string; itemId: string }> = [];
    for (const thread of this.threads.values()) {
      if (thread.deletedAt || thread.archivedAt) continue;
      const req = thread.pendingRuntimeRequest;
      if (!req) continue;
      if (this.isRequestLocallyResolved(thread.id, req.id)) continue;
      if (this.projections.get(thread.id)?.requestKey === req.id) continue;
      if (this.quickRequestItems.get(thread.id)?.requestId === req.id) continue;
      if (this.quickRequestAttempted.has(`${thread.id}::${req.id}`)) continue;
      const itemId = req.id.startsWith("turn-item:")
        ? req.id
        : `turn-item:runtime-request:${encodeURIComponent(req.id)}`;
      out.push({ threadId: thread.id, requestId: req.id, itemId });
    }
    return out;
  }

  /** Returns pending file-change turn items whose full diff has not yet been fetched via getTurnItem. */
  getTurnItemsNeedingDetailFetch(): Array<{ threadId: string; itemId: string }> {
    const out: Array<{ threadId: string; itemId: string }> = [];
    for (const item of this.getPendingApprovalQueue()) {
      if (item.requestKind !== "file-change" || !item.detailItemId) continue;
      if (item.diffPreviewLines && item.diffPreviewLines.length > 0) continue;
      const key = `${item.threadId}::${item.detailItemId}`;
      if (this.turnItemDetailFetched.has(key)) continue;
      out.push({ threadId: item.threadId, itemId: item.detailItemId });
    }
    return out;
  }

  applyTurnItemDetail(
    threadId: string,
    item: ProjectionTurnItem | null,
    requestedItemId?: string
  ): void {
    const id = item?.id ?? requestedItemId;
    if (id) {
      this.turnItemDetailFetched.add(`${threadId}::${id}`);
    }
    if (!item) return;
    const cached = this.projections.get(threadId);
    if (!cached?.payload.turnItems) return;
    let changed = false;
    const nextItems = cached.payload.turnItems.map((existing) => {
      if (existing.id !== item.id) return existing;
      changed = true;
      return {
        ...existing,
        ...item
      };
    });
    if (!changed) return;
    this.projections.set(threadId, {
      ...cached,
      payload: {
        ...cached.payload,
        turnItems: nextItems
      }
    });
    this.approvalQueueVersion += 1;
    this.emit();
  }

  /** Returns `(threadId, requestId)` targets needing a full thread projection fetch. */
  getProjectionFetchTargets(): Array<{ threadId: string; requestId: string }> {
    const out: Array<{ threadId: string; requestId: string }> = [];
    for (const thread of this.threads.values()) {
      if (thread.deletedAt || thread.archivedAt) continue;
      const req = thread.pendingRuntimeRequest;
      if (!req) continue;
      if (this.isRequestLocallyResolved(thread.id, req.id)) continue;
      const quick = this.quickRequestItems.get(thread.id);
      // `secret_request` items carry 100% of their metadata via the 5ms `getTurnItem` call;
      // only fall back to a full projection if `getTurnItem` returned null / failed.
      if (req.id.startsWith("turn-item:secret-request:")) {
        if (quick?.requestId === req.id && quick.item.type === "secret_request") {
          continue;
        }
        if (!this.quickRequestAttempted.has(`${thread.id}::${req.id}`)) {
          continue;
        }
      } else if (quick?.requestId === req.id && quick.item.type === "secret_request") {
        continue;
      }
      const cached = this.projections.get(thread.id);
      if (!cached || cached.requestKey !== req.id) {
        out.push({ threadId: thread.id, requestId: req.id });
      }
    }
    return out;
  }

  getThreadById(threadId: string): ThreadShell | null {
    return this.threads.get(threadId) ?? null;
  }

  private resolveParentTitle(thread: ThreadShell): string | undefined {
    const parentId = thread.lineage?.parentThreadId;
    if (!parentId) return undefined;
    return this.threads.get(parentId)?.title;
  }

  /**
   * Flattened queue of every pending approval across all threads & subagents
   * (including multiple simultaneous pending requests within one parent thread).
   */
  getPendingApprovalQueue(): PendingApprovalItem[] {
    if (this.approvalQueueCache && this.approvalQueueCache.version === this.approvalQueueVersion) {
      return this.approvalQueueCache.items;
    }
    const items: PendingApprovalItem[] = [];
    const seen = new Set<string>();

    for (const thread of this.threads.values()) {
      if (thread.deletedAt || thread.archivedAt) continue;
      const cachedEntry = this.projections.get(thread.id);
      const quickEntry = this.quickRequestItems.get(thread.id);
      if (!thread.pendingRuntimeRequest && !cachedEntry && !quickEntry) continue;

      const cached = cachedEntry?.payload;
      const project = this.projects.get(thread.projectId);
      const projectName = this.getProjectName(thread.projectId);
      const workspaceRoot = project?.workspaceRoot;
      const worktreePath = thread.worktreePath ?? undefined;
      const branch = thread.branch ?? undefined;
      const parentTitle = this.resolveParentTitle(thread);
      const isAppSubagent = Boolean(thread.lineage?.parentThreadId);

      if (cached?.runtimeRequests && cached.runtimeRequests.length > 0) {
        const subagentByNode = new Map(
          (cached.subagents ?? []).map((s) => [s.id, s])
        );
        for (const req of cached.runtimeRequests) {
          if (req.status !== "pending") continue;
          if (!APPROVAL_KINDS.has(req.kind)) continue;
          if (this.isRequestLocallyResolved(thread.id, req.id)) continue;
          const key = `${thread.id}::${req.id}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const turnItem = [...(cached.turnItems ?? [])]
            .reverse()
            .find((it) => it.type === "approval_request" && it.requestId === req.id);
          // Match the exact provider item and turn; never borrow nearby commands or edits.
          const detailItem = turnItem?.nativeItemRef && turnItem.providerTurnId
            ? cached.turnItems?.find((it) =>
                ((req.kind === "command" && it.type === "command_execution" && Boolean(it.input)) ||
                 (req.kind === "file-change" && it.type === "file_change" &&
                  Boolean(it.changes?.length || it.fileName))) &&
                it.providerTurnId === turnItem.providerTurnId &&
                it.nativeItemRef?.driver === turnItem.nativeItemRef?.driver &&
                it.nativeItemRef?.nativeId === turnItem.nativeItemRef?.nativeId)
            : undefined;

          let files: ApprovalFileEntry[] | undefined;
          let filesOverflowCount: number | undefined;
          let diffAdditions: number | undefined;
          let diffDeletions: number | undefined;
          let diffPreviewLines: ApprovalDiffLine[] | undefined;
          let detail: string | undefined;

          if (req.kind === "file-change") {
            if (detailItem?.type === "file_change") {
              if (detailItem.changes && detailItem.changes.length > 0) {
                files = detailItem.changes.map((change) => ({
                  op: normalizeFileChangeOp(change.operation, Boolean(change.oldPath)),
                  path: change.path,
                  oldPath: change.oldPath
                }));
                detail = detailItem.changes
                  .map((change) =>
                    `${change.operation} ${change.oldPath ? `${change.oldPath} -> ` : ""}${change.path}`
                  )
                  .join("\n");
              } else if (detailItem.fileName) {
                const inferredOp =
                  detailItem.title && /\b(create|created|write|wrote|new|add|added)\b/i.test(detailItem.title)
                    ? "add"
                    : detailItem.title && /\b(delete|deleted|remove|removed)\b/i.test(detailItem.title)
                      ? "delete"
                      : detailItem.oldStr === "" && Boolean(detailItem.newStr)
                        ? "add"
                        : "edit";
                files = [{ op: inferredOp, path: detailItem.fileName }];
                detail = detailItem.fileName;
              }

              // Extract diff stats & preview lines from diffStr / oldStr+newStr / additions+deletions
              if (detailItem.diffStr && detailItem.diffStr.trim().length > 0) {
                const parsedDiff = parseUnifiedDiff(detailItem.diffStr);
                if (parsedDiff.additions > 0 || parsedDiff.deletions > 0 || parsedDiff.previewLines.length > 0) {
                  diffAdditions = detailItem.additions ?? parsedDiff.additions;
                  diffDeletions = detailItem.deletions ?? parsedDiff.deletions;
                  if (parsedDiff.previewLines.length > 0) {
                    diffPreviewLines = parsedDiff.previewLines;
                  }
                  if (files && files.length === 1) {
                    files[0] = {
                      ...files[0]!,
                      additions: diffAdditions,
                      deletions: diffDeletions
                    };
                  } else if (files && parsedDiff.perFile.size > 0) {
                    files = files.map((entry) => {
                      const normEntry = normalizePosixPath(entry.path);
                      const direct = parsedDiff.perFile.get(normEntry);
                      if (direct) return { ...entry, ...direct };
                      for (const [diffPath, stats] of parsedDiff.perFile) {
                        if (normEntry.endsWith(`/${diffPath}`) || diffPath.endsWith(`/${normEntry}`)) {
                          return { ...entry, ...stats };
                        }
                      }
                      return entry;
                    });
                  }
                }
              } else if (detailItem.oldStr !== undefined || detailItem.newStr !== undefined) {
                const computed = computeOldNewDiff(detailItem.oldStr, detailItem.newStr);
                if (computed) {
                  diffAdditions = detailItem.additions ?? computed.additions;
                  diffDeletions = detailItem.deletions ?? computed.deletions;
                  if (computed.previewLines.length > 0) {
                    diffPreviewLines = computed.previewLines;
                  }
                  if (files && files.length === 1) {
                    files[0] = {
                      ...files[0]!,
                      additions: diffAdditions,
                      deletions: diffDeletions
                    };
                  }
                }
              }

              if (diffAdditions === undefined && detailItem.additions !== undefined) {
                diffAdditions = detailItem.additions;
              }
              if (diffDeletions === undefined && detailItem.deletions !== undefined) {
                diffDeletions = detailItem.deletions;
              }
              if (
                files &&
                files.length === 1 &&
                files[0]!.additions === undefined &&
                files[0]!.deletions === undefined &&
                (diffAdditions !== undefined || diffDeletions !== undefined)
              ) {
                files[0] = {
                  ...files[0]!,
                  additions: diffAdditions,
                  deletions: diffDeletions
                };
              }
            } else {
              // Live Codex file-change approvals carry the file list directly in approval_request.prompt
              const parsedPrompt = parseCodexFileChangePrompt(turnItem?.prompt);
              if (parsedPrompt) {
                files = parsedPrompt.files;
                if (parsedPrompt.overflowCount > 0) {
                  filesOverflowCount = parsedPrompt.overflowCount;
                }
              }
            }
          } else {
            detail = detailItem?.input;
          }

          const prompt = detail ?? turnItem?.prompt;
          const fallbackPromptReason =
            detail && turnItem?.prompt !== prompt
              ? req.kind === "file-change" && files?.length && isGenericFileChangeSummary(turnItem?.prompt)
                ? undefined
                : turnItem?.prompt
              : undefined;
          const reason = turnItem?.reason ?? fallbackPromptReason;
          const nativeSub = subagentByNode.get(req.nodeId);
          const subagentTitle =
            nativeSub?.title || (isAppSubagent ? thread.title : undefined);
          const danger = classifyApprovalDanger(
            prompt,
            turnItem?.fullAccessOverride
          );

          items.push({
            threadId: thread.id,
            requestId: req.id,
            nodeId: req.nodeId,
            requestKind: req.kind,
            createdAt: req.createdAt,
            threadTitle: thread.title || "Untitled",
            projectName,
            workspaceRoot,
            worktreePath,
            branch,
            subagentTitle,
            parentThreadTitle: nativeSub
              ? thread.title
              : parentTitle,
            prompt,
            reason,
            files,
            filesOverflowCount,
            diffAdditions,
            diffDeletions,
            diffPreviewLines,
            detailItemId: detailItem?.type === "file_change" ? detailItem.id : undefined,
            appName: turnItem?.appName,
            fullAccessOverride: turnItem?.fullAccessOverride,
            options: turnItem?.options,
            responseCapability:
              req.responseCapability?.type === "live" ? "live" : "not_resumable",
            dangerous: danger.dangerous,
            dangerReason: danger.reason,
            detailsLoaded: true
          });
        }
      }

      // Fallback before full projection loads (or when a newer chained request arrived while an older
      // projection was still cached): hydrate immediately from 5ms quickRequestItems if available.
      if (isApprovalRequest(thread) && thread.pendingRuntimeRequest) {
        const req = thread.pendingRuntimeRequest;
        const key = `${thread.id}::${req.id}`;
        if (seen.has(key)) continue;
        if (this.isRequestLocallyResolved(thread.id, req.id)) continue;
        if (cached?.runtimeRequests?.some((r) => r.id === req.id && r.status !== "pending")) {
          continue;
        }
        seen.add(key);

        const quickItem =
          quickEntry?.requestId === req.id && quickEntry.item.type === "approval_request"
            ? quickEntry.item
            : undefined;
        let files: ApprovalFileEntry[] | undefined;
        let filesOverflowCount: number | undefined;
        let prompt: string | undefined;
        let reason: string | undefined;
        let detailsLoaded = false;

        if (quickItem) {
          const isGenericCommandPlaceholder =
            req.kind === "command" &&
            Boolean(quickItem.nativeItemRef) &&
            (!quickItem.prompt || /^(ran|run)\s+command$/i.test(quickItem.prompt.trim()));
          if (req.kind === "file-change") {
            const parsedPrompt = parseCodexFileChangePrompt(quickItem.prompt);
            if (parsedPrompt) {
              files = parsedPrompt.files;
              if (parsedPrompt.overflowCount > 0) {
                filesOverflowCount = parsedPrompt.overflowCount;
              }
            }
          }
          prompt = isGenericCommandPlaceholder ? undefined : quickItem.prompt;
          reason = quickItem.reason;
          detailsLoaded = !isGenericCommandPlaceholder;
        }

        const danger = classifyApprovalDanger(prompt, quickItem?.fullAccessOverride);
        items.push({
          threadId: thread.id,
          requestId: req.id,
          requestKind: req.kind,
          createdAt: req.createdAt,
          threadTitle: thread.title || "Untitled",
          projectName,
          workspaceRoot,
          worktreePath,
          branch,
          subagentTitle: isAppSubagent ? thread.title : undefined,
          parentThreadTitle: parentTitle,
          prompt,
          reason,
          files,
          filesOverflowCount,
          appName: quickItem?.appName,
          fullAccessOverride: quickItem?.fullAccessOverride,
          options: quickItem?.options,
          responseCapability: "live",
          dangerous: danger.dangerous,
          dangerReason: danger.reason,
          detailsLoaded
        });
      }
    }

    // Oldest waiting request first (FIFO triage), tie-break by id
    items.sort((a, b) => {
      const ta = Date.parse(a.createdAt) || 0;
      const tb = Date.parse(b.createdAt) || 0;
      if (ta !== tb) return ta - tb;
      return a.requestId.localeCompare(b.requestId);
    });
    this.approvalQueueCache = { version: this.approvalQueueVersion, items };
    return items;
  }

  /**
   * Flattened queue of every pending multiple-choice user_input question across all threads.
   */
  getPendingQuestionQueue(): PendingQuestionItem[] {
    if (this.questionQueueCache && this.questionQueueCache.version === this.approvalQueueVersion) {
      return this.questionQueueCache.items;
    }
    const items: PendingQuestionItem[] = [];
    const seen = new Set<string>();

    for (const thread of this.threads.values()) {
      if (thread.deletedAt || thread.archivedAt) continue;
      const cachedEntry = this.projections.get(thread.id);
      const quickEntry = this.quickRequestItems.get(thread.id);
      if (!thread.pendingRuntimeRequest && !cachedEntry && !quickEntry) continue;

      const cached = cachedEntry?.payload;
      const projectName = this.getProjectName(thread.projectId);
      const parentTitle = this.resolveParentTitle(thread);
      const isAppSubagent = Boolean(thread.lineage?.parentThreadId);

      if (cached?.runtimeRequests && cached.runtimeRequests.length > 0) {
        const subagentByNode = new Map(
          (cached.subagents ?? []).map((s) => [s.id, s])
        );
        for (const req of cached.runtimeRequests) {
          if (req.status !== "pending") continue;
          if (req.kind !== "user_input") continue;
          if (this.isRequestLocallyResolved(thread.id, req.id)) continue;
          const key = `${thread.id}::${req.id}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const turnItem = [...(cached.turnItems ?? [])]
            .reverse()
            .find(
              (it) =>
                (it.type === "user_input_request" && it.requestId === req.id) ||
                (it.type === "secret_request" && (it.id === req.id || it.requestId === req.id))
            );
          const nativeSub = subagentByNode.get(req.nodeId);
          const isSecret =
            turnItem?.type === "secret_request" || req.id.includes("secret-request");

          items.push({
            threadId: thread.id,
            requestId: req.id,
            createdAt: req.createdAt,
            threadTitle: thread.title || "Untitled",
            projectName,
            subagentTitle: nativeSub?.title || (isAppSubagent ? thread.title : undefined),
            parentThreadTitle: nativeSub ? thread.title : parentTitle,
            inputKind: isSecret ? "secret" : "question",
            secretLabel: isSecret ? (turnItem?.label || turnItem?.title || undefined) : undefined,
            secretReason: isSecret ? (turnItem?.reason || undefined) : undefined,
            secretDelivery: isSecret ? (turnItem?.delivery || undefined) : undefined,
            questions: turnItem?.questions ?? [],
            dismissible:
              !isSecret &&
              (turnItem?.responseMode === "message" || req.responseCapability?.type === "message"),
            detailsLoaded: true
          });
        }
      }

      if (isQuestionRequest(thread) && thread.pendingRuntimeRequest) {
        const req = thread.pendingRuntimeRequest;
        const key = `${thread.id}::${req.id}`;
        if (seen.has(key)) continue;
        if (this.isRequestLocallyResolved(thread.id, req.id)) continue;
        // Skip if projection explicitly marks this exact runtime request as already resolved
        if (cached?.runtimeRequests?.some((r) => r.id === req.id && r.status !== "pending")) {
          continue;
        }
        seen.add(key);

        // T3 Code represents `request_secret` as `pendingRuntimeRequest.kind = "user_input"` with
        // a matching `secret_request` turnItem (and `runtimeRequests: []`) in the thread projection.
        const matchingFromCached = cached?.turnItems
          ? [...cached.turnItems]
              .reverse()
              .find(
                (it) =>
                  it.id === req.id ||
                  it.requestId === req.id ||
                  (it.type === "secret_request" && it.secretStatus === "pending")
              )
          : undefined;
        const matchingItem =
          matchingFromCached ??
          (quickEntry?.requestId === req.id ? quickEntry.item : undefined);
        const isSecret =
          matchingItem?.type === "secret_request" || req.id.includes("secret-request");

        items.push({
          threadId: thread.id,
          requestId: req.id,
          createdAt: req.createdAt,
          threadTitle: thread.title || "Untitled",
          projectName,
          subagentTitle: isAppSubagent ? thread.title : undefined,
          parentThreadTitle: parentTitle,
          inputKind: isSecret ? "secret" : "question",
          secretLabel: isSecret
            ? (matchingItem?.label || matchingItem?.title || undefined)
            : undefined,
          secretReason: isSecret ? (matchingItem?.reason || undefined) : undefined,
          secretDelivery: isSecret ? (matchingItem?.delivery || undefined) : undefined,
          questions: matchingItem?.questions ?? [],
          dismissible: !isSecret && matchingItem?.responseMode === "message",
          detailsLoaded: Boolean((cachedEntry && cachedEntry.requestKey === req.id) || matchingItem)
        });
      }
    }

    items.sort((a, b) => {
      const ta = Date.parse(a.createdAt) || 0;
      const tb = Date.parse(b.createdAt) || 0;
      if (ta !== tb) return ta - tb;
      return a.requestId.localeCompare(b.requestId);
    });
    this.questionQueueCache = { version: this.approvalQueueVersion, items };
    return items;
  }

  /**
   * Optimistically patches mutable metadata on a local ThreadShell so dial turns and button
   * presses reflect on the Stream Deck immediately before the server WebSocket event arrives.
   */
  applyOptimisticThreadPatch(
    threadId: string,
    patch: Partial<
      Pick<
        ThreadShell,
        | "runtimeMode"
        | "interactionMode"
        | "modelSelection"
        | "snoozedUntil"
        | "settledOverride"
        | "settledAt"
        | "pinnedAt"
      >
    >
  ): void {
    const existing = this.threads.get(threadId);
    if (!existing) return;
    this.threads.set(threadId, { ...existing, ...patch });
    this.threadsVersion += 1;
    this.approvalQueueVersion += 1;
    this.emit();
  }

  // ---- Panoramic Overlay / Submenu State Machine (Per-Device) ----

  getActiveOverlayApproval(deviceId = "default"): {
    item: PendingApprovalItem | null;
    index: number;
    total: number;
  } {
    const queue = this.getPendingApprovalQueue();
    if (queue.length === 0) return { item: null, index: -1, total: 0 };
    const ov = this.getOverlay(deviceId);
    if (ov.kind === "approval" && ov.requestId) {
      const targetId = ov.requestId;
      const idx = queue.findIndex((q) => q.requestId === targetId);
      if (idx >= 0) return { item: queue[idx]!, index: idx, total: queue.length };
    }
    return { item: queue[0]!, index: 0, total: queue.length };
  }

  getActiveOverlayQuestion(deviceId = "default"): {
    item: PendingQuestionItem | null;
    index: number;
    total: number;
  } {
    const queue = this.getPendingQuestionQueue();
    if (queue.length === 0) return { item: null, index: -1, total: 0 };
    const ov = this.getOverlay(deviceId);
    if (ov.kind === "question" && ov.requestId) {
      const targetId = ov.requestId;
      const idx = queue.findIndex((q) => q.requestId === targetId);
      if (idx >= 0) return { item: queue[idx]!, index: idx, total: queue.length };
    }
    return { item: queue[0]!, index: 0, total: queue.length };
  }

  openApprovalOverlay(preferredThreadId?: string, originSlot = 1, deviceId = "default"): boolean {
    const queue = this.getPendingApprovalQueue();
    if (queue.length === 0) return false;
    const focusedId = preferredThreadId ?? this.getFocusedThread()?.id;
    const match = focusedId ? queue.find((q) => q.threadId === focusedId) : undefined;
    const target = match ?? queue[0]!;
    this.setOverlayFor(deviceId, {
      kind: "approval",
      requestId: target.requestId,
      scrollLine: 0,
      originSlot
    });
    this.focusedThreadId = target.threadId;
    this.emit();
    return true;
  }

  openQuestionOverlay(preferredThreadId?: string, originSlot = 1, deviceId = "default"): boolean {
    const queue = this.getPendingQuestionQueue();
    if (queue.length === 0) return false;
    const focusedId = preferredThreadId ?? this.getFocusedThread()?.id;
    const match = focusedId ? queue.find((q) => q.threadId === focusedId) : undefined;
    const target = match ?? queue[0]!;
    this.setOverlayFor(deviceId, {
      kind: "question",
      requestId: target.requestId,
      questionIndex: 0,
      optionPage: 0,
      selectedByQuestionId: {},
      originSlot
    });
    this.focusedThreadId = target.threadId;
    this.emit();
    return true;
  }

  openPromptsOverlay(originSlot = 5, deviceId = "default"): void {
    this.setOverlayFor(deviceId, { kind: "prompts", originSlot, selectedIndex: 0 });
    this.emit();
  }

  openSnoozeOverlay(originSlot = 7, deviceId = "default"): void {
    this.setOverlayFor(deviceId, { kind: "snooze", originSlot, customMinutes: null });
    this.emit();
  }

  openModelPickerOverlay(originSlot = 1, deviceId = "default"): void {
    this.setOverlayFor(deviceId, {
      kind: "model-picker",
      originSlot,
      page: 0,
      scope: this.getEffectiveModelScope()
    });
    this.emit();
  }

  toggleModelPickerScope(deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "model-picker") return;
    const nextScope: ModelCatalogScope = ov.scope === "favorites" ? "all" : "favorites";
    this.setOverlayFor(deviceId, { ...ov, scope: nextScope, page: 0 });
    this.emit();
  }

  getModelPickerCatalog(deviceId = "default"): ModelCatalogEntry[] {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "model-picker") return this.getModelCatalog();
    if (ov.scope === "favorites") {
      const favs = this.getFavoriteModelCatalog();
      return favs.length > 0 ? favs : this.getFullModelCatalog();
    }
    return this.getFullModelCatalog();
  }

  openModeEffortOverlay(originSlot = 2, deviceId = "default"): void {
    this.setOverlayFor(deviceId, { kind: "mode-effort", originSlot });
    this.emit();
  }

  openNewChatBuilderOverlay(
    originSlot = 4,
    keyMode: "project" | "environment" | "model" = "project",
    interactionMode: ProviderInteractionMode = "default",
    deviceId = "default"
  ): void {
    const projects = this.getLaunchProjects();
    const focused = this.getFocusedThread();
    const projIdx = focused
      ? Math.max(0, projects.findIndex((p) => p.id === focused.projectId))
      : 0;
    const scope = this.getEffectiveModelScope();
    const catalog =
      scope === "favorites"
        ? this.getFavoriteModelCatalog().length > 0
          ? this.getFavoriteModelCatalog()
          : this.getFullModelCatalog()
        : this.getFullModelCatalog();
    const defaultSel = projects[projIdx]
      ? this.getDefaultModelSelectionForProject(projects[projIdx]!)
      : focused?.modelSelection ?? null;
    const modelIdx = defaultSel?.model
      ? Math.max(0, catalog.findIndex((m) => m.slug === defaultSel.model))
      : 0;
    const wsMode = projects[projIdx]?.defaultThreadEnvMode === "worktree" ? "worktree" : "local";

    this.setOverlayFor(deviceId, {
      kind: "new-chat-builder",
      originSlot,
      projectIndex: projIdx,
      modelIndex: modelIdx,
      modelScope: scope,
      workspaceMode: wsMode,
      interactionMode,
      keyMode
    });
    this.emit();
  }

  getNewChatBuilderCatalog(deviceId = "default"): ModelCatalogEntry[] {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-builder") return this.getModelCatalog();
    if (ov.modelScope === "favorites") {
      const favs = this.getFavoriteModelCatalog();
      return favs.length > 0 ? favs : this.getFullModelCatalog();
    }
    return this.getFullModelCatalog();
  }

  stepNewChatBuilderDial(col: number, ticks: number, deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-builder") return;
    if (col === 0) {
      const projects = this.getLaunchProjects();
      if (projects.length === 0) return;
      const next = (((ov.projectIndex + ticks) % projects.length) + projects.length) % projects.length;
      const proj = projects[next]!;
      const wsMode = proj.defaultThreadEnvMode === "worktree" ? "worktree" : ov.workspaceMode;
      this.setOverlayFor(deviceId, { ...ov, projectIndex: next, workspaceMode: wsMode });
      this.emit();
      return;
    }
    if (col === 1) {
      const catalog = this.getNewChatBuilderCatalog(deviceId);
      if (catalog.length === 0) return;
      const next = (((ov.modelIndex + ticks) % catalog.length) + catalog.length) % catalog.length;
      this.setOverlayFor(deviceId, { ...ov, modelIndex: next });
      this.emit();
      return;
    }
    if (col === 2) {
      const modes: Array<"local" | "worktree" | "scratch"> = ["local", "worktree", "scratch"];
      const cur = modes.indexOf(ov.workspaceMode);
      const next = modes[(((cur + ticks) % modes.length) + modes.length) % modes.length] ?? "local";
      this.setOverlayFor(deviceId, { ...ov, workspaceMode: next });
      this.emit();
      return;
    }
    if (col === 3) {
      const nextMode: ProviderInteractionMode = ov.interactionMode === "plan" ? "default" : "plan";
      this.setOverlayFor(deviceId, { ...ov, interactionMode: nextMode });
      this.emit();
    }
  }

  toggleNewChatBuilderDial(col: number, deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-builder") return;
    if (col === 1) {
      const nextScope: ModelCatalogScope = ov.modelScope === "favorites" ? "all" : "favorites";
      this.setOverlayFor(deviceId, { ...ov, modelScope: nextScope, modelIndex: 0 });
      this.emit();
      return;
    }
    if (col === 2) {
      const nextMode: ProviderInteractionMode = ov.interactionMode === "plan" ? "default" : "plan";
      this.setOverlayFor(deviceId, { ...ov, interactionMode: nextMode });
      this.emit();
    }
  }

  setNewChatBuilderProject(projectIndex: number, deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-builder") return;
    this.setOverlayFor(deviceId, { ...ov, projectIndex });
    this.emit();
  }

  setNewChatBuilderModel(modelIndex: number, deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-builder") return;
    this.setOverlayFor(deviceId, { ...ov, modelIndex });
    this.emit();
  }

  setNewChatBuilderWorkspace(
    workspaceMode: "local" | "worktree" | "scratch",
    deviceId = "default"
  ): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-builder") return;
    this.setOverlayFor(deviceId, { ...ov, workspaceMode });
    this.emit();
  }

  stepSnoozeCustom(ticks: number, deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "snooze") return;
    const steps = [15, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440];
    const cur = ov.customMinutes;
    let idx = cur === null ? (ticks >= 0 ? 0 : steps.length - 1) : steps.indexOf(cur);
    if (idx < 0) idx = 0;
    else if (cur !== null) idx = (((idx + ticks) % steps.length) + steps.length) % steps.length;
    this.setOverlayFor(deviceId, { ...ov, customMinutes: steps[idx] ?? 60 });
    this.emit();
  }

  stepPromptSelection(ticks: number, deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "prompts") return;
    const total = 2 + QUICK_PROMPT_PRESETS.length;
    const next = (((ov.selectedIndex + ticks) % total) + total) % total;
    this.setOverlayFor(deviceId, { ...ov, selectedIndex: next });
    this.emit();
  }

  openFleetOverlay(originSlot = 0, deviceId = "default"): void {
    this.setOverlayFor(deviceId, { kind: "fleet", page: 0, originSlot });
    this.emit();
  }

  openThreadToolsOverlay(originSlot = 3, deviceId = "default"): void {
    this.setOverlayFor(deviceId, { kind: "thread-tools", originSlot });
    this.emit();
  }

  openNewChatProjectOverlay(
    originSlot = 4,
    interactionMode: ProviderInteractionMode = "default",
    deviceId = "default"
  ): void {
    this.setOverlayFor(deviceId, { kind: "new-chat-project", page: 0, originSlot, interactionMode });
    this.emit();
  }

  openNewChatEnvOverlay(
    originSlot = 4,
    interactionMode: ProviderInteractionMode = "default",
    deviceId = "default"
  ): void {
    this.setOverlayFor(deviceId, { kind: "new-chat-env", page: 0, originSlot, interactionMode });
    this.emit();
  }

  openNewChatModelOverlay(
    projectId: string,
    opts: {
      originSlot?: number;
      parentKind?: "none" | "new-chat-project" | "new-chat-env";
      parentOriginSlot?: number;
      workspaceMode?: "local" | "worktree" | "scratch";
      interactionMode?: ProviderInteractionMode;
      deviceId?: string;
    } = {}
  ): void {
    const deviceId = opts.deviceId ?? "default";
    this.setOverlayFor(deviceId, {
      kind: "new-chat-model",
      projectId,
      workspaceMode: opts.workspaceMode ?? "local",
      page: 0,
      scope: this.getEffectiveModelScope(),
      interactionMode: opts.interactionMode ?? "default",
      originSlot: opts.originSlot ?? 4,
      parentKind: opts.parentKind ?? "new-chat-project",
      parentOriginSlot: opts.parentOriginSlot ?? 4
    });
    this.emit();
  }

  toggleNewChatModelScope(deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-model") return;
    const nextScope: ModelCatalogScope = ov.scope === "favorites" ? "all" : "favorites";
    this.setOverlayFor(deviceId, { ...ov, scope: nextScope, page: 0 });
    this.emit();
  }

  toggleNewChatInteractionMode(deviceId = "default"): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-model") return;
    const nextMode = ov.interactionMode === "plan" ? "default" : "plan";
    this.setOverlayFor(deviceId, { ...ov, interactionMode: nextMode });
    this.emit();
  }

  getNewChatModelCatalog(deviceId = "default"): ModelCatalogEntry[] {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "new-chat-model") return this.getModelCatalog();
    if (ov.scope === "favorites") {
      const favs = this.getFavoriteModelCatalog();
      return favs.length > 0 ? favs : this.getFullModelCatalog();
    }
    return this.getFullModelCatalog();
  }

  openVoiceOverlay(
    originSlot = 5,
    deviceId = "default",
    opts: {
      threadId?: string;
      sendMode?: "auto" | "steer" | "queue";
      autoSend?: boolean;
      usePostProcess?: boolean;
      existingDraft?: string;
      phase?: Extract<DeckOverlay, { kind: "voice" }>["phase"];
    } = {}
  ): boolean {
    const thread = opts.threadId
      ? (this.threads.get(opts.threadId) ?? this.getFocusedThread())
      : this.getFocusedThread();
    if (!thread) return false;
    this.focusedThreadId = thread.id;
    const baseDraft = (opts.existingDraft ?? "").trim();
    this.setOverlayFor(deviceId, {
      kind: "voice",
      originSlot,
      threadId: thread.id,
      phase: opts.phase ?? "listening",
      startedAt: Date.now(),
      durationSec: 0,
      level: 0,
      committed: baseDraft,
      tentative: "",
      draftText: baseDraft,
      sendMode: opts.sendMode ?? "auto",
      autoSend: opts.autoSend ?? false,
      usePostProcess: opts.usePostProcess ?? false,
      scrollLine: 0
    });
    this.emit();
    return true;
  }

  updateVoiceOverlay(
    deviceId: string,
    patch: Partial<Omit<Extract<DeckOverlay, { kind: "voice" }>, "kind">>
  ): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "voice") return;
    this.setOverlayFor(deviceId, { ...ov, ...patch });
    this.emit();
  }

  closeOverlay(deviceId = "default"): void {
    if (this.getOverlay(deviceId).kind === "none") return;
    this.setOverlayFor(deviceId, { kind: "none" });
    this.emit();
  }

  stepOverlayQueue(ticks: number, deviceId = "default", pageSize = 7): void {
    const ov = this.getOverlay(deviceId);
    const safePage = Math.max(1, pageSize);

    if (ov.kind === "approval") {
      const queue = this.getPendingApprovalQueue();
      if (queue.length === 0) {
        this.closeOverlay(deviceId);
        return;
      }
      const { index } = this.getActiveOverlayApproval(deviceId);
      const base = index >= 0 ? index : 0;
      const nextIdx = (((base + ticks) % queue.length) + queue.length) % queue.length;
      const next = queue[nextIdx]!;
      this.setOverlayFor(deviceId, { ...ov, requestId: next.requestId, scrollLine: 0 });
      this.focusedThreadId = next.threadId;
      this.emit();
      return;
    }

    if (ov.kind === "voice") {
      const nextScroll = Math.max(0, ov.scrollLine + ticks);
      this.setOverlayFor(deviceId, { ...ov, scrollLine: nextScroll });
      this.emit();
      return;
    }

    if (ov.kind === "question") {
      const queue = this.getPendingQuestionQueue();
      if (queue.length === 0) {
        this.closeOverlay(deviceId);
        return;
      }
      const { index } = this.getActiveOverlayQuestion(deviceId);
      const base = index >= 0 ? index : 0;
      const nextIdx = (((base + ticks) % queue.length) + queue.length) % queue.length;
      const next = queue[nextIdx]!;
      this.setOverlayFor(deviceId, {
        ...ov,
        requestId: next.requestId,
        questionIndex: 0,
        optionPage: 0,
        selectedByQuestionId: {}
      });
      this.focusedThreadId = next.threadId;
      this.emit();
      return;
    }

    if (ov.kind === "fleet") {
      const list = this.getFilteredThreads("active");
      const totalPages = Math.max(1, Math.ceil(list.length / safePage));
      const nextPage = (((ov.page + ticks) % totalPages) + totalPages) % totalPages;
      this.setOverlayFor(deviceId, { ...ov, page: nextPage });
      this.emit();
      return;
    }

    if (ov.kind === "model-picker") {
      const list = this.getModelPickerCatalog(deviceId);
      const itemsPerPage = Math.max(1, safePage - 1); // leaves 1 slot for FAVS/ALL toggle
      const totalPages = Math.max(1, Math.ceil(list.length / itemsPerPage));
      const nextPage = (((ov.page + ticks) % totalPages) + totalPages) % totalPages;
      this.setOverlayFor(deviceId, { ...ov, page: nextPage });
      this.emit();
      return;
    }

    if (ov.kind === "new-chat-project") {
      const list = this.getLaunchProjects();
      const totalPages = Math.max(1, Math.ceil(list.length / safePage));
      const nextPage = (((ov.page + ticks) % totalPages) + totalPages) % totalPages;
      this.setOverlayFor(deviceId, { ...ov, page: nextPage });
      this.emit();
      return;
    }

    if (ov.kind === "new-chat-env") {
      const totalItems = 4 + this.peerLinks.length;
      const totalPages = Math.max(1, Math.ceil(totalItems / safePage));
      const nextPage = (((ov.page + ticks) % totalPages) + totalPages) % totalPages;
      this.setOverlayFor(deviceId, { ...ov, page: nextPage });
      this.emit();
      return;
    }

    if (ov.kind === "new-chat-model") {
      const list = this.getNewChatModelCatalog(deviceId);
      const totalPages = Math.max(1, Math.ceil(list.length / safePage));
      const nextPage = (((ov.page + ticks) % totalPages) + totalPages) % totalPages;
      this.setOverlayFor(deviceId, { ...ov, page: nextPage });
      this.emit();
    }
  }

  scrollOverlay(ticks: number, deviceId = "default", optionsPerPage = 4): void {
    const ov = this.getOverlay(deviceId);
    if (ov.kind === "approval") {
      const { item } = this.getActiveOverlayApproval(deviceId);
      const maxScroll = getApprovalMaxScroll(item);
      const nextScroll = Math.min(maxScroll, Math.max(0, ov.scrollLine + ticks));
      if (nextScroll === ov.scrollLine) return;
      this.setOverlayFor(deviceId, { ...ov, scrollLine: nextScroll });
      this.emit();
      return;
    }

    if (ov.kind === "voice") {
      const nextScroll = Math.max(0, ov.scrollLine + ticks);
      this.setOverlayFor(deviceId, { ...ov, scrollLine: nextScroll });
      this.emit();
      return;
    }

    if (ov.kind === "question") {
      const { item } = this.getActiveOverlayQuestion(deviceId);
      const q = item?.questions[ov.questionIndex];
      const perPage = Math.max(1, optionsPerPage);
      const totalPages = Math.max(1, Math.ceil((q?.options.length ?? 0) / perPage));
      const nextPage = (((ov.optionPage + ticks) % totalPages) + totalPages) % totalPages;
      this.setOverlayFor(deviceId, { ...ov, optionPage: nextPage });
      this.emit();
    }
  }

  /**
   * Selects an option on the active question overlay.
   * For single-select: advances to the next question or returns complete `answers` ready to submit.
   * For multi-select: toggles the option in-place (submit button finalizes).
   */
  selectQuestionOption(
    optionIndexInPage: number,
    deviceId = "default",
    optionsPerPage = 4
  ): {
    readyToSubmit: boolean;
    threadId?: string;
    requestId?: string;
    answers?: Record<string, string | string[]>;
  } {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "question") return { readyToSubmit: false };
    const { item } = this.getActiveOverlayQuestion(deviceId);
    if (!item) return { readyToSubmit: false };
    const question = item.questions[ov.questionIndex];
    if (!question) return { readyToSubmit: false };

    const absIdx = ov.optionPage * Math.max(1, optionsPerPage) + optionIndexInPage;
    const opt = question.options[absIdx];
    if (!opt) return { readyToSubmit: false };

    const prevSelected = ov.selectedByQuestionId[question.id] ?? [];
    if (question.multiSelect) {
      const exists = prevSelected.includes(opt.label);
      const nextSelected = exists
        ? prevSelected.filter((l) => l !== opt.label)
        : [...prevSelected, opt.label];
      this.setOverlayFor(deviceId, {
        ...ov,
        selectedByQuestionId: {
          ...ov.selectedByQuestionId,
          [question.id]: nextSelected
        }
      });
      this.emit();
      return { readyToSubmit: false };
    }

    // Single-select: record answer & advance or submit
    const updatedMap: Record<string, string[]> = {
      ...ov.selectedByQuestionId,
      [question.id]: [opt.label]
    };

    if (ov.questionIndex + 1 < item.questions.length) {
      this.setOverlayFor(deviceId, {
        ...ov,
        questionIndex: ov.questionIndex + 1,
        optionPage: 0,
        selectedByQuestionId: updatedMap
      });
      this.emit();
      return { readyToSubmit: false };
    }

    const answers = this.buildAnswersPayload(item, updatedMap);
    return {
      readyToSubmit: true,
      threadId: item.threadId,
      requestId: item.requestId,
      answers
    };
  }

  submitCurrentMultiSelectQuestion(deviceId = "default"): {
    readyToSubmit: boolean;
    threadId?: string;
    requestId?: string;
    answers?: Record<string, string | string[]>;
  } {
    const ov = this.getOverlay(deviceId);
    if (ov.kind !== "question") return { readyToSubmit: false };
    const { item } = this.getActiveOverlayQuestion(deviceId);
    if (!item) return { readyToSubmit: false };
    const question = item.questions[ov.questionIndex];
    if (!question) return { readyToSubmit: false };

    if (ov.questionIndex + 1 < item.questions.length) {
      this.setOverlayFor(deviceId, {
        ...ov,
        questionIndex: ov.questionIndex + 1,
        optionPage: 0
      });
      this.emit();
      return { readyToSubmit: false };
    }

    return {
      readyToSubmit: true,
      threadId: item.threadId,
      requestId: item.requestId,
      answers: this.buildAnswersPayload(item, ov.selectedByQuestionId)
    };
  }

  private buildAnswersPayload(
    item: PendingQuestionItem,
    selectedMap: Record<string, string[]>
  ): Record<string, string | string[]> {
    const answers: Record<string, string | string[]> = {};
    for (const q of item.questions) {
      const picks = selectedMap[q.id] ?? [];
      if (q.multiSelect) {
        answers[q.id] = picks;
      } else if (picks[0]) {
        answers[q.id] = picks[0];
      }
    }
    return answers;
  }

  /**
   * Optimistically removes a just-answered request from local cache and advances
   * to the next waiting approval (or question), closing the overlay if empty.
   */
  markRequestResolvedLocally(threadId: string, requestId: string): void {
    const thread = this.threads.get(threadId);
    const savedPending =
      thread && thread.pendingRuntimeRequest?.id === requestId
        ? thread.pendingRuntimeRequest
        : undefined;
    this.locallyResolvedRequests.set(`${threadId}::${requestId}`, {
      expiresAt: Date.now() + T3Store.LOCAL_RESOLVE_TTL_MS,
      pendingRequest: savedPending
    });
    if (thread && savedPending) {
      this.threads.set(threadId, { ...thread, pendingRuntimeRequest: null });
    }
    const quick = this.quickRequestItems.get(threadId);
    if (quick && quick.requestId === requestId) {
      this.quickRequestItems.delete(threadId);
    }
    const cached = this.projections.get(threadId);
    if (cached?.payload.runtimeRequests) {
      const updatedReqs = cached.payload.runtimeRequests.map((r) =>
        r.id === requestId ? { ...r, status: "resolved" as const } : r
      );
      this.projections.set(threadId, {
        ...cached,
        payload: { ...cached.payload, runtimeRequests: updatedReqs }
      });
    }
    this.threadsVersion += 1;
    this.approvalQueueVersion += 1;
    this.reconcileOverlayAfterUpdate();
    this.emit();
  }

  /**
   * Reverts an optimistic local resolution when the server RPC fails so the request
   * immediately becomes actionable again instead of disappearing for the TTL window.
   */
  unmarkRequestResolvedLocally(threadId: string, requestId: string): void {
    const key = `${threadId}::${requestId}`;
    const entry = this.locallyResolvedRequests.get(key);
    this.locallyResolvedRequests.delete(key);
    this.quickRequestAttempted.delete(key);
    const thread = this.threads.get(threadId);
    if (thread && !thread.pendingRuntimeRequest && entry?.pendingRequest) {
      this.threads.set(threadId, { ...thread, pendingRuntimeRequest: entry.pendingRequest });
    }
    // Drop the locally-mutated projection so background sync reloads fresh server state.
    this.projections.delete(threadId);
    this.threadsVersion += 1;
    this.approvalQueueVersion += 1;
    this.reconcileOverlayAfterUpdate();
    this.emit();
  }

  private reconcileOverlayAfterUpdate(): void {
    if (this.overlays.size === 0) return;
    for (const [deviceId, ov] of Array.from(this.overlays.entries())) {
      if (ov.kind === "approval") {
        const targetId = ov.requestId;
        const originSlot = ov.originSlot;
        const approvals = this.getPendingApprovalQueue();
        if (approvals.length > 0) {
          const stillThere = approvals.find((a) => a.requestId === targetId);
          if (!stillThere) {
            const next = approvals[0]!;
            this.setOverlayFor(deviceId, {
              kind: "approval",
              requestId: next.requestId,
              scrollLine: 0,
              originSlot
            });
            this.focusedThreadId = next.threadId;
          }
          continue;
        }
        const questions = this.getPendingQuestionQueue();
        if (questions.length > 0) {
          const nextQ = questions[0]!;
          this.setOverlayFor(deviceId, {
            kind: "question",
            requestId: nextQ.requestId,
            questionIndex: 0,
            optionPage: 0,
            selectedByQuestionId: {},
            originSlot
          });
          this.focusedThreadId = nextQ.threadId;
          continue;
        }
        this.setOverlayFor(deviceId, { kind: "none" });
        continue;
      }

      if (ov.kind === "question") {
        const targetId = ov.requestId;
        const originSlot = ov.originSlot;
        const questions = this.getPendingQuestionQueue();
        if (questions.length > 0) {
          const stillThere = questions.find((q) => q.requestId === targetId);
          if (!stillThere) {
            const nextQ = questions[0]!;
            this.setOverlayFor(deviceId, {
              kind: "question",
              requestId: nextQ.requestId,
              questionIndex: 0,
              optionPage: 0,
              selectedByQuestionId: {},
              originSlot
            });
            this.focusedThreadId = nextQ.threadId;
          }
          continue;
        }
        const approvals = this.getPendingApprovalQueue();
        if (approvals.length > 0) {
          const next = approvals[0]!;
          this.setOverlayFor(deviceId, {
            kind: "approval",
            requestId: next.requestId,
            scrollLine: 0,
            originSlot
          });
          this.focusedThreadId = next.threadId;
          continue;
        }
        this.setOverlayFor(deviceId, { kind: "none" });
      }
    }
  }
}
