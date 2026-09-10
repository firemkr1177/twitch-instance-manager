// Compiled with `module: none`, so this file must stay import-free: the
// output is a classic script, which is the only kind Chromium will load from
// a file:// page.

interface AccountSlot {
  slot: number;
  label: string;
  login: string | null;
  signedIn: boolean;
  configured: boolean;
}

interface ClaudeUsage {
  requests: number;
  failures: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  lastUsedAt: number | null;
  limitState: string | null;
  limitRemaining: number | null;
  limitResetsAt: number | null;
}

interface ClaudeStatus {
  loggedIn: boolean;
  checking: boolean;
  account: string | null;
  organizationName: string | null;
  error: string | null;
  verifiedAt: number | null;
  usage: ClaudeUsage;
}

interface BotStatus {
  running: boolean;
  activeChatters: number;
  activeChatterNames: string[];
  chatLines: number;
  configuredSlots: number;
  sendableSlots: number;
  sent: number;
  blocked: number;
  dropped: number;
  integrityErrors: number;
  modelCalls: number;
  generation: {
    calls: number;
    failures: number;
    candidatesGenerated: number;
    candidatesValid: number;
    candidatesSent: number;
    candidatesInvalidated: number;
    invalidatedBy: Record<string, number>;
    queueDepth: number;
    queueValid: number;
    refillDepth: number;
    refillInFlight: boolean;
    refills: number;
    refillsBy: Record<string, number>;
    refillHold: string | null;
    callsPerMinute: number | null;
    starvation: number;
    starvationMs: number;
    starvationMaxMs: number;
    starvingForMs: number | null;
    lastBatchAt: number | null;
    lastBatchPlans: number;
    lastBatchCandidates: number;
    lastLatencyMs: number | null;
    latencyP50Ms: number | null;
    latencyP95Ms: number | null;
    candidateAgeAtSendMs: number | null;
    epoch: { turns: number; contextTokens: number; resets: number; persistent: boolean };
    tokens: { input: number; cacheWrite: number; cacheRead: number; output: number; costUsd: number | null; exact: boolean };
    callsPerSent: number | null;
    costPerSent: number | null;
    tokensPerSent: number | null;
  } | null;
  cadence: {
    mode: "adaptive" | "strict";
    minMs: number;
    maxMs: number;
    nextSendAt: number | null;
    sendTargetAt: number | null;
    dispatchLeadMs: number;
    attempts: number;
    lastGapMs: number | null;
    meanGapMs: number | null;
    gapP50Ms: number | null;
    gapP90Ms: number | null;
    gapsInBand: number | null;
    lastHold: string | null;
    lastHoldKind: "config" | "platform" | "account" | "starved" | "semantic" | null;
    holds: Record<string, number>;
    blockedBy: Record<string, number>;
    semanticHolds: number;
    semanticHoldsBy: Record<string, number>;
    strictReroutes: number;
  } | null;
  room: {
    energy: string;
    phase: string;
    note: string;
    action: string | null;
    active: boolean;
    beatSaturated: boolean;
    topicSaturated: boolean;
    weDominate: boolean;
    leadingTopic: string | null;
    ourShare: number;
    topics: string[];
    updates: number;
    linesIngested: number;
    updatesPerMinute: number | null;
    lastUpdateAt: number | null;
    pollMs: number;
  } | null;
  knowledge: string | null;
  decisions: {
    at: number;
    outcome: string;
    slot: number | null;
    reason: string;
    intent: string | null;
    candidate: string | null;
    duplicateScore: number | null;
    promptTokens: number | null;
    calledModel: boolean;
  }[];
  lastSentAt: number | null;
  lastMessage: string | null;
  recentMessages: { slot: number; text: string }[];
  lastError: string | null;
  holdReason: string | null;
  stream: {
    title: string | null;
    category: string | null;
    live: boolean | null;
    profile: string;
    profileCalibrated: boolean;
    transcript: string | null;
    facts: string[];
    phase: string;
    emotes: number;
    recording: string | null;
  } | null;
  realised: {
    window: RealisedDistribution;
    session: RealisedDistribution;
    reference: {
      id: string;
      calibrated: boolean;
      measuredFrom: string;
      metrics: {
        length: { oneWord: number; leThree: number; geEight: number; meanWords: number; medianWords: number };
        casing: { caps: number; lower: number; mixed: number };
        punctuation: { any: number };
        question: number;
        stretch: number;
        emoji: number;
        emoteOnly: number;
      };
    } | null;
    cost: {
      modelCalls: number;
      sent: number;
      callsPerSent: number | null;
      inputTokensPerSent: number | null;
      outputTokensPerSent: number | null;
      costPerSent: number | null;
      latencyP50Ms: number | null;
      latencyP95Ms: number | null;
    };
    warnings: string[];
    quality: string[];
  } | null;
}

interface RealisedDistribution {
  sample: number;
  oneWord: number;
  leThree: number;
  geEight: number;
  meanWords: number;
  medianWords: number;
  caps: number;
  lower: number;
  mixed: number;
  punctuation: number;
  question: number;
  stretch: number;
  emoji: number;
  emoteOnly: number;
}

type ProviderKind = "direct" | "bridge";

type BridgeLaunchMode = "managed" | "manual";
type BridgeTokenStorage = "ephemeral" | "os-keystore" | "session-only";

interface BridgeWorkerStatus {
  state: "stopped" | "starting" | "ready" | "busy" | "restarting" | "failed";
  warm: boolean;
  pid: number | null;
  uptimeMs: number | null;
  queueDepth: number;
  queueLimit: number;
  inFlight: number;
  systemPromptChars: number;
}

interface BridgeBackoff {
  active: boolean;
  code: string | null;
  attempts: number;
  remainingMs: number;
  authoritative: boolean;
  message: string | null;
}

interface BridgeMetrics {
  jobs: number;
  failures: number;
  byCode: Record<string, number>;
  workerStarts: number;
  workerRestarts: number;
  workerCrashes: number;
  idleRecycles: number;
  conversationResets: number;
  queueHighWater: number;
  rateLimitEvents: number;
  usageExhaustedEvents: number;
  overloadedEvents: number;
  networkEvents: number;
  authEvents: number;
  startupMsP50: number | null;
  latencyP50: number | null;
  latencyP95: number | null;
  queueDelayP50: number | null;
  firstTokenP50: number | null;
  averageInputTokens: number | null;
  averageOutputTokens: number | null;
  costUsd: number | null;
}

interface BridgeStatus {
  state: "disconnected" | "starting" | "connected" | "error";
  endpoint: string;
  transport: "ipc" | "tcp";
  launchMode: BridgeLaunchMode;
  tokenStorage: BridgeTokenStorage;
  detail: string;
  ownedByApp: boolean;
  cliInstalled: boolean | null;
  cliVersion: string | null;
  authenticated: boolean | null;
  authMethod: string | null;
  authCode: string | null;
  model: string;
  worker: BridgeWorkerStatus | null;
  backoff: BridgeBackoff | null;
  holding: boolean;
  metrics: BridgeMetrics;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastErrorCode: string | null;
  lastCheckedAt: number | null;
}

interface ProviderUsageStats {
  requests: number;
  failures: number;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  exact: boolean;
  averageLatencyMs: number | null;
  costUsd: number | null;
}

interface AppState {
  channel: string;
  selectedSlot: number | null;
  accounts: AccountSlot[];
  autoModeEnabled: boolean;
  minInterval: number;
  maxInterval: number;
  minChatters: number;
  cadenceMode: "adaptive" | "strict";
  claude: ClaudeStatus;
  bot: BotStatus;
  provider: {
    kind: ProviderKind;
    fallbackToDirect: boolean;
    autoStart: boolean;
    idleMinutes: number;
    bridge: BridgeStatus;
    bridgeUsage: ProviderUsageStats;
  };
}

/** Mirrors AutoModeMessage in shared/types.ts. */
interface AutoModeMessage {
  id: string;
  at: number;
  slot: number;
  login: string;
  text: string;
  verified: boolean;
}

/** Mirrors AutoModeHistory in shared/types.ts. */
interface AutoModeHistory {
  sessionId: number;
  startedAt: number;
  messages: AutoModeMessage[];
  trimmed: number;
}

interface BridgeTestResult {
  ok: boolean;
  text: string | null;
  error: string | null;
  message: string | null;
  latencyMs: number;
}

interface Api {
  getState(): Promise<AppState>;
  select(slot: number): Promise<void>;
  step(delta: number): Promise<void>;
  add(): Promise<number | null>;
  enable(slot: number): Promise<boolean>;
  remove(slot: number): Promise<void>;
  rename(slot: number, label: string): Promise<void>;
  login(slot: number): Promise<void>;
  signOut(slot: number): Promise<void>;
  setChannel(channel: string): Promise<void>;
  setOverlay(open: boolean): Promise<void>;
  setAutoModeEnabled(enabled: boolean): Promise<void>;
  setAutoModeIntervals(min: number, max: number): Promise<void>;
  setMinChatters(value: number): Promise<void>;
  setCadenceMode(mode: "adaptive" | "strict"): Promise<void>;
  loginClaude(): Promise<ClaudeStatus | null>;
  verifyClaude(): Promise<ClaudeStatus | null>;
  logoutClaude(): Promise<ClaudeStatus | null>;
  resetClaudeUsage(): Promise<void>;
  getActiveChatters(): Promise<number>;
  setProvider(kind: ProviderKind): Promise<void>;
  setBridgeFallback(enabled: boolean): Promise<void>;
  setBridgeAutoStart(enabled: boolean): Promise<void>;
  setBridgeConfig(port: number, model: string, idleMinutes: number): Promise<void>;
  setBridgeLaunchMode(mode: BridgeLaunchMode): Promise<BridgeStatus | null>;
  pairBridge(
    token: string,
  ): Promise<{ stored: boolean; storage: BridgeTokenStorage; status: BridgeStatus } | null>;
  startBridge(): Promise<BridgeStatus | null>;
  stopBridge(): Promise<BridgeStatus | null>;
  restartBridge(): Promise<BridgeStatus | null>;
  restartBridgeWorker(): Promise<BridgeStatus | null>;
  checkBridge(): Promise<BridgeStatus | null>;
  authenticateClaudeCode(): Promise<{
    launched: boolean;
    command: string;
    message: string;
    authenticated: boolean;
  } | null>;
  recheckBridgeAuth(): Promise<BridgeStatus | null>;
  refreshBridgeMetrics(): Promise<BridgeMetrics | null>;
  testBridge(): Promise<BridgeTestResult | null>;
  resetBridgeUsage(): Promise<void>;
  getAutoModeHistory(): Promise<AutoModeHistory>;
  onState(handler: (state: AppState) => void): void;
  onAutoModeHistory(handler: (history: AutoModeHistory) => void): void;
}

const api = (window as unknown as { electronApi: Api }).electronApi;

const chips = document.getElementById("chips") as HTMLDivElement;
const active = document.getElementById("active") as HTMLDivElement;
const count = document.getElementById("count") as HTMLSpanElement;
const channelName = document.getElementById("channel-name") as HTMLSpanElement;
const openSettings = document.getElementById("open-settings") as HTMLButtonElement;
const prevButton = document.getElementById("prev") as HTMLButtonElement;
const nextButton = document.getElementById("next") as HTMLButtonElement;

const settings = document.getElementById("settings") as HTMLDivElement;
const streamerInput = document.getElementById("streamer-input") as HTMLInputElement;
const settingsError = document.getElementById("settings-error") as HTMLParagraphElement;
const settingsSave = document.getElementById("settings-save") as HTMLButtonElement;
const settingsCancel = document.getElementById("settings-cancel") as HTMLButtonElement;

const autoModeToggle = document.getElementById("auto-mode-checkbox") as HTMLInputElement;
const autoModeGear = document.getElementById("auto-mode-gear") as HTMLButtonElement;
const autoModeSettingsPopover = document.getElementById("auto-mode-settings-popover") as HTMLDivElement;
const minInterval = document.getElementById("min-interval") as HTMLInputElement;
const maxInterval = document.getElementById("max-interval") as HTMLInputElement;
const minChatters = document.getElementById("min-chatters") as HTMLInputElement;
const chatterLive = document.getElementById("chatter-live") as HTMLSpanElement;
const autoWarn = document.getElementById("auto-warn") as HTMLSpanElement;
const botState = document.getElementById("bot-state") as HTMLSpanElement;
const botHold = document.getElementById("bot-hold") as HTMLParagraphElement;
const botLast = document.getElementById("bot-last") as HTMLParagraphElement;
const botFeed = document.getElementById("bot-feed") as HTMLDivElement;
const botError = document.getElementById("bot-error") as HTMLParagraphElement;
const claudeLoginBtn = document.getElementById("claude-login") as HTMLButtonElement;
const claudeRecheckBtn = document.getElementById("claude-recheck") as HTMLButtonElement;
const claudeLogoutBtn = document.getElementById("claude-logout") as HTMLButtonElement;
const claudeState = document.getElementById("claude-state") as HTMLSpanElement;
const claudeAccount = document.getElementById("claude-account") as HTMLParagraphElement;
const claudeError = document.getElementById("claude-error") as HTMLParagraphElement;
const usageRequests = document.getElementById("usage-requests") as HTMLElement;
const usageIn = document.getElementById("usage-in") as HTMLElement;
const usageOut = document.getElementById("usage-out") as HTMLElement;
const usageLimit = document.getElementById("usage-limit") as HTMLElement;
const usageResetBtn = document.getElementById("usage-reset") as HTMLButtonElement;
const autoSettingsSaveBtn = document.getElementById("auto-settings-save") as HTMLButtonElement;

const providerDirectBtn = document.getElementById("provider-direct") as HTMLButtonElement;
const providerBridgeBtn = document.getElementById("provider-bridge") as HTMLButtonElement;
const directPanel = document.getElementById("direct-panel") as HTMLDivElement;
const bridgePanel = document.getElementById("bridge-panel") as HTMLDivElement;
const bridgeStateEl = document.getElementById("bridge-state") as HTMLSpanElement;
const bridgeDetail = document.getElementById("bridge-detail") as HTMLParagraphElement;
const bridgeEndpoint = document.getElementById("bridge-endpoint") as HTMLElement;
const bridgeConn = document.getElementById("bridge-conn") as HTMLElement;
const bridgeCli = document.getElementById("bridge-cli") as HTMLElement;
const bridgeAuth = document.getElementById("bridge-auth") as HTMLElement;
const bridgeRequests = document.getElementById("bridge-requests") as HTMLElement;
const bridgeFailures = document.getElementById("bridge-failures") as HTMLElement;
const bridgeTokens = document.getElementById("bridge-tokens") as HTMLElement;
const bridgeCost = document.getElementById("bridge-cost") as HTMLElement;
const bridgeInOut = document.getElementById("bridge-inout") as HTMLElement;
const bridgeDetails = document.getElementById("bridge-details") as HTMLDivElement;
const bridgeDetailsToggle = document.getElementById("bridge-details-toggle") as HTMLButtonElement;
const bridgeUsageNote = document.getElementById("bridge-usage-note") as HTMLParagraphElement;
const bridgeErrorEl = document.getElementById("bridge-error") as HTMLParagraphElement;
const bridgePortInput = document.getElementById("bridge-port") as HTMLInputElement;
const bridgeModelInput = document.getElementById("bridge-model") as HTMLInputElement;
const bridgeIdleInput = document.getElementById("bridge-idle") as HTMLInputElement;
const bridgeTokenInput = document.getElementById("bridge-token") as HTMLInputElement;
const bridgeAutoStartInput = document.getElementById("bridge-autostart") as HTMLInputElement;
const bridgeFallbackInput = document.getElementById("bridge-fallback") as HTMLInputElement;
const bridgeStartBtn = document.getElementById("bridge-start") as HTMLButtonElement;
const bridgeStopBtn = document.getElementById("bridge-stop") as HTMLButtonElement;
const bridgeReconnectBtn = document.getElementById("bridge-reconnect") as HTMLButtonElement;
const bridgeRestartWorkerBtn = document.getElementById("bridge-restart-worker") as HTMLButtonElement;
const bridgeAuthenticateBtn = document.getElementById("bridge-authenticate") as HTMLButtonElement;
const bridgeTestBtn = document.getElementById("bridge-test") as HTMLButtonElement;
const bridgeResetUsageBtn = document.getElementById("bridge-reset-usage") as HTMLButtonElement;
const bridgeModeManagedBtn = document.getElementById("bridge-mode-managed") as HTMLButtonElement;
const bridgeModeManualBtn = document.getElementById("bridge-mode-manual") as HTMLButtonElement;
const bridgeModeHelp = document.getElementById("bridge-mode-help") as HTMLParagraphElement;
const bridgeManualRow = document.getElementById("bridge-manual-row") as HTMLDivElement;
const bridgeClaudeState = document.getElementById("bridge-claude-state") as HTMLElement;
const bridgeWorkerEl = document.getElementById("bridge-worker") as HTMLElement;
const bridgeBackoffEl = document.getElementById("bridge-backoff") as HTMLElement;
const bridgeQueueEl = document.getElementById("bridge-queue") as HTMLElement;
const bridgeTokenStorageEl = document.getElementById("bridge-token-storage") as HTMLElement;
const bridgeStartupEl = document.getElementById("bridge-startup") as HTMLElement;
const bridgeP50El = document.getElementById("bridge-p50") as HTMLElement;
const bridgeP95El = document.getElementById("bridge-p95") as HTMLElement;
const bridgeAvgInEl = document.getElementById("bridge-avg-in") as HTMLElement;
const bridgeRestartsEl = document.getElementById("bridge-restarts") as HTMLElement;
const bridgeRateLimitsEl = document.getElementById("bridge-ratelimits") as HTMLElement;
const cadenceSelect = document.getElementById("cadence-mode") as HTMLSelectElement;
const cadenceHelp = document.getElementById("cadence-help") as HTMLParagraphElement;
const roomRefreshHelp = document.getElementById("room-refresh-help") as HTMLParagraphElement;
const botRoom = document.getElementById("bot-room") as HTMLParagraphElement;
const botSend = document.getElementById("bot-send") as HTMLParagraphElement;
const botGeneration = document.getElementById("bot-generation") as HTMLParagraphElement;

const autoHistory = document.getElementById("auto-history") as HTMLElement;
const autoHistoryList = document.getElementById("auto-history-list") as HTMLDivElement;
const autoHistoryEmpty = document.getElementById("auto-history-empty") as HTMLParagraphElement;
const autoHistoryCount = document.getElementById("auto-history-count") as HTMLSpanElement;
const autoHistoryJump = document.getElementById("auto-history-jump") as HTMLButtonElement;
const autoHistoryUsage = document.getElementById("auto-history-usage") as HTMLDivElement;

/** Shown in place of the live status while a Test result is still relevant. */
let bridgeTestNote: string | null = null;

let current: AppState | null = null;
/** Refreshes the live chatter count only while the popover is open. */
let chatterPoll: number | null = null;

/** Slots 1–9 use their digit; 10, 11, 12 use 0, -, = . */
function keyLabel(slot: number): string {
  if (slot <= 9) return String(slot);
  if (slot === 10) return "0";
  if (slot === 11) return "-";
  return "=";
}

// --- Active account banner -------------------------------------------------

function renderActive(state: AppState): void {
  active.innerHTML = "";
  const account = state.accounts.find(
    (a) => a.slot === state.selectedSlot && a.configured,
  );

  if (!account) {
    const empty = document.createElement("span");
    empty.className = "empty";
    empty.textContent = state.accounts.some((a) => a.configured)
      ? "No account selected"
      : "No accounts yet — click a slot below";
    active.appendChild(empty);
    return;
  }

  const slot = document.createElement("span");
  slot.className = "slot";
  slot.textContent = keyLabel(account.slot);

  const name = document.createElement("span");
  name.className = "name";
  name.textContent = account.label;
  name.title = "Double-click to rename";
  name.addEventListener("dblclick", () => {
    const next = prompt("Name this slot", account.label);
    if (next !== null) void api.rename(account.slot, next);
  });

  const status = document.createElement("button");
  status.className = "state " + (account.signedIn ? "in" : "out");
  status.textContent = account.signedIn ? "sign out" : "sign in";
  status.style.background = "transparent";
  status.style.border = "none";
  status.style.padding = "0";
  status.addEventListener("click", () => {
    if (account.signedIn) {
      if (confirm(`Sign out of slot ${account.slot} (${account.label})?`)) {
        void api.signOut(account.slot);
      }
    } else {
      void api.login(account.slot);
    }
  });

  active.appendChild(slot);
  active.appendChild(name);
  active.appendChild(status);
}

// --- Slot grid -------------------------------------------------------------

function renderChips(state: AppState): void {
  chips.innerHTML = "";

  for (const account of state.accounts) {
    const chip = document.createElement("button");

    if (!account.configured) {
      chip.className = "chip empty-slot";
      chip.textContent = keyLabel(account.slot);
      chip.title = `Add an account in slot ${account.slot}`;
      chip.addEventListener("click", () => void api.enable(account.slot));
      chips.appendChild(chip);
      continue;
    }

    chip.className = "chip" + (account.slot === state.selectedSlot ? " active" : "");
    chip.title = `${account.label} — Alt+${keyLabel(account.slot)}`;

    const key = document.createElement("span");
    key.className = "key";
    key.textContent = keyLabel(account.slot);

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = account.label;

    chip.appendChild(key);
    chip.appendChild(name);

    if (!account.signedIn) {
      const warn = document.createElement("span");
      warn.className = "warn";
      warn.textContent = "!";
      warn.title = "Not signed in";
      chip.appendChild(warn);
    }

    chip.addEventListener("click", () => void api.select(account.slot));
    chip.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      if (confirm(`Remove slot ${account.slot}? Its saved Twitch session is deleted.`)) {
        void api.remove(account.slot);
      }
    });

    chips.appendChild(chip);
  }
}

function render(state: AppState): void {
  current = state;
  channelName.textContent = state.channel || "—";
  const configured = state.accounts.filter((a) => a.configured).length;
  count.textContent = `${configured} of ${state.accounts.length} accounts`;
  
  if (autoModeToggle.checked !== state.autoModeEnabled) {
    autoModeToggle.checked = state.autoModeEnabled;
  }
  if (state.autoModeEnabled) {
    autoModeGear.classList.remove("hidden");
  } else {
    autoModeGear.classList.add("hidden");
    if (!autoModeSettingsPopover.classList.contains("hidden")) closeAutoSettings();
  }
  
  renderClaude(state.claude);
  renderBot(state.bot);
  renderHistoryUsage(state);
  renderProvider(state);
  renderActive(state);
  renderChips(state);
}

// --- Claude status ---------------------------------------------------------

function formatCount(value: number): string {
  if (value >= 1000000) return (value / 1000000).toFixed(1) + "M";
  if (value >= 1000) return (value / 1000).toFixed(1) + "k";
  return String(value);
}

function formatReset(at: number): string {
  const minutes = Math.max(0, Math.round((at - Date.now()) / 60000));
  if (minutes >= 60) return "resets in " + Math.round(minutes / 60) + "h";
  return "resets in " + minutes + "m";
}

function renderClaude(claude: ClaudeStatus): void {
  claudeState.classList.remove("ok", "bad");
  if (claude.checking) {
    claudeState.textContent = "Checking\u2026";
  } else if (claude.loggedIn) {
    claudeState.textContent = "Connected";
    claudeState.classList.add("ok");
  } else {
    claudeState.textContent = "Not connected";
    claudeState.classList.add("bad");
  }

  const who = claude.account ?? claude.organizationName;
  if (claude.loggedIn && who) {
    claudeAccount.textContent = "Signed in as " + who;
    claudeAccount.classList.remove("hidden");
  } else {
    claudeAccount.classList.add("hidden");
  }

  if (claude.error) {
    claudeError.textContent = claude.error;
    claudeError.classList.remove("hidden");
  } else {
    claudeError.classList.add("hidden");
  }

  claudeLoginBtn.textContent = claude.loggedIn ? "Switch account" : "Log in to Claude";
  claudeLogoutBtn.classList.toggle("hidden", !claude.loggedIn);

  const usage = claude.usage;
  usageRequests.textContent =
    usage.failures > 0
      ? formatCount(usage.requests) + " (" + formatCount(usage.failures) + " failed)"
      : formatCount(usage.requests);
  usageIn.textContent = formatCount(usage.estimatedInputTokens);
  usageOut.textContent = formatCount(usage.estimatedOutputTokens);

  if (usage.limitResetsAt !== null && usage.limitResetsAt > Date.now()) {
    usageLimit.textContent = "reached, " + formatReset(usage.limitResetsAt);
  } else if (usage.limitRemaining !== null) {
    usageLimit.textContent = usage.limitRemaining + " left";
  } else if (usage.limitState) {
    usageLimit.textContent = usage.limitState.replace(/_/g, " ");
  } else {
    usageLimit.textContent = "\u2014";
  }
}

const BRIDGE_LABEL: Record<BridgeStatus["state"], string> = {
  disconnected: "Disconnected",
  starting: "Starting…",
  connected: "Connected",
  error: "Problem",
};

/** Short human labels for the failure classes the bridge reports. */
const FAILURE_LABEL: Record<string, string> = {
  rate_limited: "Rate limited",
  usage_exhausted: "Usage limit reached",
  overloaded: "Claude over capacity",
  network: "Network problem",
  not_authenticated: "Signed out",
  auth_expired: "Sign-in expired",
  timeout: "Timed out",
  malformed_response: "Unreadable reply",
  worker_crashed: "Worker crashed",
  not_installed: "CLI missing",
  model_unavailable: "Model unavailable",
  empty_response: "Empty reply",
  queue_full: "Queue full",
};

const ms = (value: number | null): string => (value === null ? "—" : `${Math.round(value)} ms`);

/** Latency in the unit a person thinks in. 4200ms means nothing; 4.2s does. */
const seconds = (value: number | null): string =>
  value === null ? "—" : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)}s`;

/**
 * One line that says whether Claude itself can answer right now.
 *
 * Deliberately separate from whether the *bridge* is connected: those fail for
 * different reasons and mixing them is how "it says connected but nothing
 * happens" starts.
 */
function claudeStateLabel(bridge: BridgeStatus): { text: string; tone: "ok" | "bad" | "warn" } {
  if (bridge.cliInstalled === false) return { text: "CLI not installed", tone: "bad" };
  if (bridge.authenticated === false) {
    return {
      text: bridge.authCode === "auth_expired" ? "Sign-in expired" : "Signed out",
      tone: "bad",
    };
  }
  if (bridge.backoff?.active) {
    const label = FAILURE_LABEL[bridge.backoff.code ?? ""] ?? "Recovering";
    return { text: label, tone: "warn" };
  }
  if (bridge.authenticated === true) return { text: "Ready", tone: "ok" };
  return { text: "—", tone: "warn" };
}

function renderProvider(state: AppState): void {
  const { kind, bridge, bridgeUsage, fallbackToDirect, autoStart, idleMinutes } = state.provider;

  providerDirectBtn.classList.toggle("active", kind === "direct");
  providerBridgeBtn.classList.toggle("active", kind === "bridge");
  // Only the selected provider's panel is shown, so there is never any doubt
  // about which backend is actually answering.
  bridgePanel.classList.toggle("hidden", kind !== "bridge");
  directPanel.classList.toggle("hidden", kind === "bridge");

  bridgeStateEl.textContent = BRIDGE_LABEL[bridge.state];
  bridgeStateEl.classList.remove("ok", "bad", "warn");
  if (bridge.state === "connected") bridgeStateEl.classList.add("ok");
  else if (bridge.state === "error") bridgeStateEl.classList.add("bad");
  else if (bridge.state === "starting") bridgeStateEl.classList.add("warn");

  bridgeDetail.textContent = bridgeTestNote ?? bridge.detail;

  // Three separate answers, never merged: can Claude answer, is the warm
  // process up, and are we deliberately waiting.
  const claudeState = claudeStateLabel(bridge);
  bridgeClaudeState.textContent = claudeState.text;
  bridgeClaudeState.classList.remove("ok", "bad", "warn");
  bridgeClaudeState.classList.add(claudeState.tone);

  const worker = bridge.worker;
  bridgeConn.textContent = BRIDGE_LABEL[bridge.state] + (worker?.warm ? ", warm" : "");
  bridgeWorkerEl.textContent = !worker
    ? "—"
    : worker.warm
      ? `warm${worker.uptimeMs === null ? "" : ` (${Math.round(worker.uptimeMs / 1000)}s)`}`
      : worker.state;
  bridgeQueueEl.textContent = worker ? `${worker.queueDepth} / ${worker.queueLimit}` : "—";

  const backoff = bridge.backoff;
  // Plain words: "no" is the answer people want here, not "not active".
  bridgeBackoffEl.textContent = !backoff?.active
    ? "no"
    : `${Math.ceil(backoff.remainingMs / 1000)}s`;

  bridgeEndpoint.textContent =
    bridge.transport === "ipc" ? `${bridge.endpoint} (local pipe)` : bridge.endpoint;
  // Says where the secret lives, because "somewhere" is not an answer.
  bridgeTokenStorageEl.textContent =
    bridge.tokenStorage === "ephemeral"
      ? "in memory only"
      : bridge.tokenStorage === "os-keystore"
        ? "OS keystore"
        : "this session only";
  bridgeCli.textContent =
    bridge.cliInstalled === null
      ? "—"
      : bridge.cliInstalled
        ? bridge.cliVersion ?? "installed"
        : "not found";
  // Whether the CLI is signed in — never who, and never any credential.
  bridgeAuth.textContent =
    bridge.authenticated === null
      ? "—"
      : bridge.authenticated
        ? "signed in" + (bridge.authMethod ? " (" + bridge.authMethod + ")" : "")
        : "signed out";

  bridgeRequests.textContent = bridgeUsage.requests.toLocaleString();
  bridgeFailures.textContent = bridgeUsage.failures.toLocaleString();
  // Every token the model processed, whatever it was billed as. The old
  // figure was uncached input only, which read as "2" on a 6,000-token call.
  const processed =
    bridgeUsage.inputTokens + bridgeUsage.cacheCreationTokens + bridgeUsage.cacheReadTokens + bridgeUsage.outputTokens;
  bridgeTokens.textContent = formatCount(processed);
  bridgeTokens.title =
    `${bridgeUsage.inputTokens.toLocaleString()} uncached input · ${bridgeUsage.cacheCreationTokens.toLocaleString()} written to cache · ` +
    `${bridgeUsage.cacheReadTokens.toLocaleString()} read from cache · ${bridgeUsage.outputTokens.toLocaleString()} output`;
  bridgeCost.textContent =
    bridgeUsage.costUsd === null ? "—" : "$" + bridgeUsage.costUsd.toFixed(3);
  bridgeInOut.textContent =
    `${formatCount(bridgeUsage.inputTokens)} new · ${formatCount(bridgeUsage.cacheCreationTokens)} cache-write · ` +
    `${formatCount(bridgeUsage.cacheReadTokens)} cache-read / ${formatCount(bridgeUsage.outputTokens)} out`;
  // Never present a guess as a measurement.
  bridgeUsageNote.textContent = bridgeUsage.exact
    ? "Token counts are reported by Claude Code."
    : "Some token counts are estimated from message length.";

  if (bridge.lastError) {
    bridgeErrorEl.textContent = bridge.lastError;
    bridgeErrorEl.classList.remove("hidden");
  } else {
    bridgeErrorEl.classList.add("hidden");
  }

  const metrics = bridge.metrics;
  // The headline number: what a message actually costs in wall time. Falls back
  // to the running average when too few requests have been measured for a p50.
  bridgeP50El.textContent =
    metrics.latencyP50 !== null ? seconds(metrics.latencyP50) : seconds(bridgeUsage.averageLatencyMs);
  bridgeStartupEl.textContent = ms(metrics.startupMsP50);
  bridgeP95El.textContent = ms(metrics.latencyP95);
  bridgeAvgInEl.textContent =
    metrics.averageInputTokens === null ? "—" : metrics.averageInputTokens.toLocaleString();
  bridgeRestartsEl.textContent = `${metrics.workerRestarts}${metrics.workerCrashes > 0 ? ` (${metrics.workerCrashes} crash)` : ""}`;
  bridgeRateLimitsEl.textContent = `${metrics.rateLimitEvents + metrics.usageExhaustedEvents}`;

  const managed = bridge.launchMode === "managed";
  bridgeModeManagedBtn.classList.toggle("active", managed);
  bridgeModeManualBtn.classList.toggle("active", !managed);
  bridgeManualRow.classList.toggle("hidden", managed);
  bridgeModeHelp.textContent = managed
    ? "The app starts the bridge over a private local pipe and gives it a one-off " +
      "secret that is never written to disk."
    : "Run `node bridge/server.mjs --port <port> --token <secret>` yourself, then paste " +
      "that token here to pair.";

  // Never fight the user for a field they are editing.
  if (document.activeElement !== bridgePortInput && !managed) {
    const port = bridge.endpoint.split(":").pop() ?? "8787";
    bridgePortInput.value = port;
  }
  if (document.activeElement !== bridgeModelInput) bridgeModelInput.value = bridge.model;
  if (document.activeElement !== bridgeIdleInput) bridgeIdleInput.value = String(idleMinutes);
  bridgeAutoStartInput.checked = autoStart;
  bridgeFallbackInput.checked = fallbackToDirect;

  // Stopping a bridge this app did not start is not ours to do.
  bridgeStopBtn.disabled = !bridge.ownedByApp;
  bridgeStopBtn.title = bridge.ownedByApp
    ? ""
    : "This bridge was not started by the app, so it is left running.";

  // Signing in only means anything once the bridge is there to run the flow.
  bridgeAuthenticateBtn.disabled = bridge.state === "disconnected" || bridge.cliInstalled === false;
  bridgeAuthenticateBtn.textContent =
    bridge.authenticated === true ? "Re-check sign-in" : "Authenticate Claude";
}

/** Keeps a button honest while a slow lifecycle call is in flight. */
async function busy<T>(
  button: HTMLButtonElement,
  label: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await work();
  } finally {
    button.disabled = false;
    button.textContent = previous;
  }
}

providerDirectBtn.addEventListener("click", () => {
  bridgeTestNote = null;
  void api.setProvider("direct");
});
providerBridgeBtn.addEventListener("click", () => {
  bridgeTestNote = null;
  void api.setProvider("bridge");
});
bridgeAutoStartInput.addEventListener("change", () => {
  void api.setBridgeAutoStart(bridgeAutoStartInput.checked);
});
bridgeFallbackInput.addEventListener("change", () => {
  void api.setBridgeFallback(bridgeFallbackInput.checked);
});

function applyBridgeConfig(): void {
  const port = parseInt(bridgePortInput.value, 10);
  const idle = parseInt(bridgeIdleInput.value, 10);
  void api.setBridgeConfig(
    Number.isFinite(port) ? port : 8787,
    bridgeModelInput.value,
    Number.isFinite(idle) ? idle : 30,
  );
}
bridgePortInput.addEventListener("change", applyBridgeConfig);
bridgeModelInput.addEventListener("change", applyBridgeConfig);
bridgeIdleInput.addEventListener("change", applyBridgeConfig);

bridgeModeManagedBtn.addEventListener("click", () => {
  bridgeTestNote = null;
  void api.setBridgeLaunchMode("managed");
});
bridgeModeManualBtn.addEventListener("click", () => {
  bridgeTestNote = null;
  void api.setBridgeLaunchMode("manual");
});

// Pairing happens on change rather than on every keystroke, and the field is
// cleared afterwards so the secret is not left sitting in the DOM.
bridgeTokenInput.addEventListener("change", () => {
  const token = bridgeTokenInput.value.trim();
  if (token === "") return;
  void api.pairBridge(token).then((outcome) => {
    bridgeTokenInput.value = "";
    if (!outcome) return;
    bridgeTestNote = outcome.stored
      ? "Paired. The token is encrypted by the OS keystore."
      : "Paired for this session. No OS keystore is available, so it is not saved.";
    void api.checkBridge();
  });
});

bridgeAuthenticateBtn.addEventListener("click", () => {
  void busy(bridgeAuthenticateBtn, "Signing in…", async () => {
    const outcome = await api.authenticateClaudeCode();
    bridgeTestNote = !outcome
      ? "Could not start the sign-in."
      : outcome.authenticated
        ? "Claude Code is signed in."
        : outcome.launched
          ? `${outcome.message} Then press Re-check.`
          : `${outcome.message} Run: ${outcome.command}`;
    await api.checkBridge();
  });
});

bridgeRestartWorkerBtn.addEventListener("click", () => {
  bridgeTestNote = null;
  void busy(bridgeRestartWorkerBtn, "Recycling…", () => api.restartBridgeWorker());
});

bridgeStartBtn.addEventListener("click", () => {
  bridgeTestNote = null;
  void busy(bridgeStartBtn, "Starting…", () => api.startBridge());
});
bridgeStopBtn.addEventListener("click", () => {
  bridgeTestNote = null;
  void busy(bridgeStopBtn, "Stopping…", () => api.stopBridge());
});
bridgeReconnectBtn.addEventListener("click", () => {
  bridgeTestNote = null;
  void busy(bridgeReconnectBtn, "…", () => api.restartBridge());
});
bridgeResetUsageBtn.addEventListener("click", () => {
  void api.resetBridgeUsage();
});
bridgeTestBtn.addEventListener("click", () => {
  void busy(bridgeTestBtn, "Testing…", async () => {
    const result = await api.testBridge();
    if (!result) {
      bridgeTestNote = "The bridge is not available.";
    } else if (result.ok) {
      const reply = (result.text ?? "").trim().slice(0, 40);
      bridgeTestNote = "Test passed in " + result.latencyMs + " ms — Claude replied: " + reply;
    } else {
      bridgeTestNote = result.message ?? "Test failed (" + (result.error ?? "unknown") + ").";
    }
    void api.getState().then(render);
  });
});

function renderBot(bot: BotStatus): void {
  // Mirror the hold onto the header, where it is visible without opening the
  // panel. Nothing is shown while auto mode is off or actually posting.
  const held = bot.running && bot.holdReason !== null;
  autoWarn.classList.toggle("hidden", !held);
  autoWarn.title = bot.holdReason ?? "";

  botState.classList.remove("ok", "bad");
  if (!bot.running) {
    botState.textContent = "Idle";
  } else if (bot.holdReason) {
    botState.textContent = "Holding";
    botState.classList.add("bad");
  } else {
    botState.textContent = "Posting";
    botState.classList.add("ok");
  }

  if (bot.holdReason) {
    botHold.textContent = bot.holdReason;
    botHold.classList.remove("hidden");
  } else {
    botHold.classList.add("hidden");
  }

  renderLoopState(bot);

  // Staying quiet is a normal outcome, not a fault, so it counts alongside the
  // rest rather than being hidden as a failure.
  const missingKnowledge = bot.knowledge !== null && bot.knowledge.startsWith("Knowledge base not");
  const gen = bot.generation;
  if (bot.sent > 0 || bot.blocked > 0 || bot.dropped > 0 || bot.modelCalls > 0) {
    const parts = [bot.sent + " sent"];
    if (bot.modelCalls > 0) parts.push(bot.modelCalls + " model call" + (bot.modelCalls === 1 ? "" : "s"));
    if (gen) parts.push(gen.queueValid + " ready");
    if (bot.blocked > 0) parts.push(bot.blocked + " blocked");
    if (bot.dropped > 0) parts.push(bot.dropped + " dropped");
    if (bot.integrityErrors > 0) parts.push(bot.integrityErrors + " integrity");
    if (missingKnowledge) parts.push("no knowledge base");
    // The feed underneath already shows the message itself.
    botLast.textContent = parts.join(", ");
    // Model calls per successful message is the number that matters.
    const perMessage = bot.sent > 0 ? (bot.modelCalls / bot.sent).toFixed(2) : "—";
    // The realised distribution of what actually reached Twitch, next to the
    // reference it is calibrated against, plus any drift warnings. Kept in
    // the tooltip: the panel itself stays minimal.
    const realised = bot.realised;
    const w = realised?.window;
    const ref = realised?.reference;
    const distributionLines =
      w && w.sample > 0
        ? [
            `sent sample ${w.sample}: 1-word ${w.oneWord}% · ≤3 ${w.leThree}% · ≥8 ${w.geEight}% · caps ${w.caps}% · lower ${w.lower}% · ? ${w.question}% · emoji ${w.emoji}% · punct ${w.punctuation}%`,
            ref
              ? `reference ${ref.id}${ref.calibrated ? "" : " (uncalibrated)"}: 1-word ${ref.metrics.length.oneWord}% · ≤3 ${ref.metrics.length.leThree}% · ≥8 ${ref.metrics.length.geEight}% · caps ${ref.metrics.casing.caps}% · lower ${ref.metrics.casing.lower}% · ? ${ref.metrics.question}% · emoji ${ref.metrics.emoji}% · punct ${ref.metrics.punctuation.any}%`
              : "",
            realised?.cost.inputTokensPerSent !== null && realised?.cost.inputTokensPerSent !== undefined
              ? `${realised.cost.inputTokensPerSent} prompt tokens per sent message${realised.cost.costPerSent !== null ? ` · ${realised.cost.costPerSent} per sent` : ""} · latency p50 ${realised.cost.latencyP50Ms ?? "—"} ms, p95 ${realised.cost.latencyP95Ms ?? "—"} ms`
              : "",
            ...(realised?.warnings ?? []).map((line) => `warning: ${line}`),
            ...(realised?.quality ?? []).map((line) => `pattern: ${line}`),
          ]
        : [];
    const stream = bot.stream;
    const streamLines = stream
      ? [
          `stream: ${stream.title ?? "title unknown"}${stream.category ? ` [${stream.category}]` : ""}${stream.live === false ? " (offline)" : ""}`,
          `profile ${stream.profile}${stream.profileCalibrated ? "" : " (uncalibrated)"} · phase ${stream.phase} · ${stream.emotes} channel emotes seen${stream.transcript ? ` · ${stream.transcript}` : ""}`,
          ...(stream.facts.length > 0 ? [`established: ${stream.facts.join("; ")}`] : []),
        ]
      : [];
    const cadence = bot.cadence;
    const generationLines = gen
      ? [
          `${bot.modelCalls} model calls (${perMessage} per sent message) · ${gen.candidatesGenerated} candidates, ${gen.candidatesValid} kept, ${gen.candidatesInvalidated} invalidated · buffer ${gen.queueValid}/${gen.queueDepth}${gen.starvation > 0 ? ` · starved ${gen.starvation}×` : ""}`,
          `tokens: ${gen.tokens.input.toLocaleString()} new · ${gen.tokens.cacheWrite.toLocaleString()} cache-write · ${gen.tokens.cacheRead.toLocaleString()} cache-read · ${gen.tokens.output.toLocaleString()} out${gen.tokens.costUsd !== null ? ` · ${gen.tokens.costUsd.toFixed(3)}` : ""}${gen.tokensPerSent !== null ? ` · ${gen.tokensPerSent} per sent` : ""}`,
          `model session: ${gen.epoch.persistent ? `turn ${gen.epoch.turns}, ${gen.epoch.contextTokens.toLocaleString()} context tokens, ${gen.epoch.resets} resets` : "no session (snapshot every call)"} · latency p50 ${gen.latencyP50Ms ?? "—"} ms, p95 ${gen.latencyP95Ms ?? "—"} ms`,
          Object.keys(gen.invalidatedBy).length > 0
            ? "invalidated: " + Object.entries(gen.invalidatedBy).map(([k, v]) => `${k} ${v}`).join(", ")
            : "",
        ]
      : [];
    const cadenceLines = cadence
      ? [
          `cadence ${cadence.mode} ${cadence.minMs / 1000}–${cadence.maxMs / 1000}s · gaps p50 ${cadence.gapP50Ms === null ? "—" : (cadence.gapP50Ms / 1000).toFixed(1) + "s"}, p90 ${cadence.gapP90Ms === null ? "—" : (cadence.gapP90Ms / 1000).toFixed(1) + "s"}${cadence.gapsInBand === null ? "" : ` · ${Math.round(cadence.gapsInBand * 100)}% in band`} · ${cadence.attempts} attempts${cadence.lastHold ? ` · holding: ${cadence.lastHold}` : ""}`,
          cadence.mode === "strict"
            ? `strict: ${cadence.strictReroutes} semantic reroutes, 0 semantic holds`
            : `adaptive: ${cadence.semanticHolds} semantic holds${Object.keys(cadence.semanticHoldsBy).length > 0 ? " — " + Object.entries(cadence.semanticHoldsBy).map(([k, v]) => `${k} ${v}`).join(", ") : ""}`,
        ]
      : [];
    botLast.title =
      [
        bot.knowledge ?? "",
        ...generationLines,
        ...cadenceLines,
        ...streamLines,
        ...distributionLines,
      ]
        .filter(Boolean)
        .join("\n");
    botLast.classList.remove("hidden");
  } else {
    botLast.classList.add("hidden");
  }

  botFeed.innerHTML = "";
  for (const post of bot.recentMessages.slice(-3).reverse()) {
    const row = document.createElement("div");
    const who = document.createElement("b");
    who.textContent = String(post.slot);
    row.appendChild(who);
    row.appendChild(document.createTextNode(" " + post.text));
    botFeed.appendChild(row);
  }
  botFeed.classList.toggle("hidden", bot.recentMessages.length === 0);

  // Only worth showing once something has actually failed to go out.
  if (bot.lastError && bot.blocked > 0) {
    botError.textContent = bot.lastError;
    botError.classList.remove("hidden");
  } else {
    botError.classList.add("hidden");
  }
}

/**
 * Room, send and generation, as three separate readings.
 *
 * They are three loops with three clocks, and conflating them is exactly the
 * mistake this panel used to make: a saturated beat is a fact about the room,
 * and in strict cadence it changes the plan while the send clock keeps
 * running. Only adaptive cadence turns it into silence, and only there is it
 * reported as a hold.
 */
function renderLoopState(bot: BotStatus): void {
  const room = bot.room;
  const cadence = bot.cadence;
  const gen = bot.generation;
  if (!bot.running || !room || !cadence || !gen) {
    botRoom.classList.add("hidden");
    botSend.classList.add("hidden");
    botGeneration.classList.add("hidden");
    return;
  }

  const action = room.action ? " · " + room.action : "";
  botRoom.textContent = `Room: ${room.note}${action}`;
  botRoom.title = `${room.energy}, ${room.phase}${room.topics.length > 0 ? ` · on ${room.topics.slice(0, 3).join(", ")}` : ""} · ` +
    `${room.updates} updates${room.updatesPerMinute !== null ? ` (${room.updatesPerMinute}/min)` : ""}, ${room.linesIngested} lines · refresh auto (${room.pollMs} ms floor)`;
  botRoom.classList.remove("hidden");

  // The send clock, on its own terms. A semantic hold is named as adaptive's
  // choice; everything else names the thing actually in the way.
  const now = Date.now();
  let send: string;
  if (cadence.lastHoldKind === "semantic") send = `Adaptive hold: ${cadence.lastHold}`;
  else if (cadence.lastHoldKind === "starved") send = "Waiting for candidates";
  else if (cadence.lastHold) send = `Hold: ${cadence.lastHold}`;
  else if (cadence.sendTargetAt !== null) send = `Next send in ${seconds(cadence.sendTargetAt - now)}`;
  else send = "Next send due";
  const band = cadence.gapsInBand === null ? "" : ` · ${Math.round(cadence.gapsInBand * 100)}% in band`;
  botSend.textContent = `Send: ${send}`;
  botSend.title =
    `${cadence.mode} ${cadence.minMs / 1000}–${cadence.maxMs / 1000}s · gap p50 ${cadence.gapP50Ms === null ? "—" : seconds(cadence.gapP50Ms)}, ` +
    `p90 ${cadence.gapP90Ms === null ? "—" : seconds(cadence.gapP90Ms)}${band} · ${cadence.attempts} attempts, ${bot.sent} sent · ` +
    `lead ${cadence.dispatchLeadMs} ms` +
    (cadence.mode === "strict"
      ? ` · ${cadence.strictReroutes} semantic reroutes`
      : ` · ${cadence.semanticHolds} semantic holds`) +
    (Object.keys(cadence.blockedBy).length > 0 ? `\nblocked: ${Object.entries(cadence.blockedBy).map(([k, v]) => `${k} ${v}`).join(", ")}` : "");
  botSend.classList.remove("hidden");

  const refill = gen.refillInFlight ? "running" : gen.refillHold ? `held (${gen.refillHold})` : "idle";
  botGeneration.textContent = `Candidates: ${gen.queueValid} valid · Refill: ${refill}`;
  botGeneration.title =
    `refill at ≤${gen.refillDepth} valid · ${gen.refills} refills · ${gen.calls} model calls` +
    `${gen.callsPerMinute !== null ? ` (${gen.callsPerMinute}/min)` : ""}` +
    `${gen.callsPerSent !== null ? `, ${gen.callsPerSent} per sent message` : ""}\n` +
    `starvation ${gen.starvation} episodes, ${(gen.starvationMs / 1000).toFixed(1)}s total, worst ${(gen.starvationMaxMs / 1000).toFixed(1)}s` +
    `${gen.starvingForMs !== null ? ` · starving now for ${seconds(gen.starvingForMs)}` : ""}`;
  botGeneration.classList.remove("hidden");
}

/** Shows whether the channel currently clears the "people in chat" bar. */
async function refreshChatterCount(): Promise<void> {
  // Pull the whole state, not just the count: auto mode's hold reason changes
  // between pushes, and reading only the counter left the panel showing a
  // reason that had already cleared.
  // One read, used for both the hint and the panel. Asking twice let the two
  // land on different samples, so the hint could say "enough to talk" while the
  // hold underneath still said 0 \u2014 which looked like a bug in the counting
  // rather than in the reading of it.
  const state = await api.getState();
  render(state);

  const names = state.bot.activeChatterNames ?? [];
  const count = names.length;
  // Not `||`: a configured 0 is a real answer, and fell through to 1.
  const typed = parseInt(minChatters.value, 10);
  const needed = Number.isFinite(typed) ? typed : (current?.minChatters ?? 1);
  // Naming them is the whole point: "1" is unarguable, "1 (firemkr)" is
  // checkable against what is on screen.
  const who = count > 0 ? " (" + names.slice(0, 3).join(", ") + ")" : "";
  chatterLive.textContent =
    count >= needed
      ? "Right now: " + count + who + " \u2014 enough to talk."
      : "Right now: " + count + who + " \u2014 holding.";
}

// --- Auto Mode history -----------------------------------------------------

/**
 * The rows currently on screen, keyed by the send's claim id.
 *
 * The list is only ever appended to at the tail, trimmed at the head, or has
 * an entry removed when a send turned out to be an integrity failure — so
 * reconciling by key keeps the DOM in chronological order without rebuilding
 * a few hundred nodes every time a message lands.
 */
const autoHistoryRows = new Map<
  string,
  { row: HTMLDivElement; text: HTMLDivElement; entry: AutoModeMessage }
>();
/** The session the rows on screen belong to; -1 before the first render. */
let autoHistorySession = -1;
/** How close to the bottom still counts as "following the newest message". */
const HISTORY_PIN_SLACK_PX = 28;

function historyPinnedToBottom(): boolean {
  const distance =
    autoHistoryList.scrollHeight - autoHistoryList.scrollTop - autoHistoryList.clientHeight;
  return distance <= HISTORY_PIN_SLACK_PX;
}

function scrollHistoryToNewest(): void {
  autoHistoryList.scrollTop = autoHistoryList.scrollHeight;
  autoHistoryJump.classList.add("hidden");
}

/** hh:mm:ss, matching what a Twitch timestamp reads like. */
function clockTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => (n < 10 ? "0" + n : String(n));
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}

/** Same login, same colour, for the life of the session. */
function loginColourClass(login: string): string {
  let hash = 0;
  for (let i = 0; i < login.length; i += 1) hash = (hash * 31 + login.charCodeAt(i)) >>> 0;
  return "u" + (hash % 8);
}

function buildHistoryRow(entry: AutoModeMessage): {
  row: HTMLDivElement;
  text: HTMLDivElement;
  entry: AutoModeMessage;
} {
  const row = document.createElement("div");
  row.className = "auto-history-entry";

  const meta = document.createElement("div");
  meta.className = "auto-history-meta";

  const time = document.createElement("span");
  time.className = "auto-history-time";
  time.textContent = "[" + clockTime(entry.at) + "]";

  const who = document.createElement("span");
  who.className = "auto-history-user " + loginColourClass(entry.login);
  who.textContent = entry.login;

  const slot = document.createElement("span");
  slot.className = "auto-history-slot";
  slot.textContent = "#" + entry.slot;

  meta.appendChild(time);
  meta.appendChild(who);
  meta.appendChild(slot);

  const text = document.createElement("div");
  text.className = "auto-history-text";
  text.textContent = entry.text;

  row.appendChild(meta);
  row.appendChild(text);
  return { row, text, entry };
}

/**
 * Only messages our accounts actually landed, oldest first.
 *
 * Everything here comes from the send history the bot keeps: real viewers and
 * the streamer never enter it, and neither do candidates that were dropped,
 * invalidated, blocked or never sent. The scroll position is left alone unless
 * it was already at the bottom, so reading back through the session is not
 * interrupted by the next message arriving.
 */
function renderAutoHistory(history: AutoModeHistory): void {
  if (history.sessionId !== autoHistorySession) {
    autoHistorySession = history.sessionId;
    for (const record of autoHistoryRows.values()) record.row.remove();
    autoHistoryRows.clear();
  }

  const pinned = historyPinnedToBottom();
  const seen = new Set<string>();

  for (const entry of history.messages) {
    seen.add(entry.id);
    const existing = autoHistoryRows.get(entry.id);
    if (existing) {
      // The verified rendering can replace the candidate text in place.
      if (existing.entry.text !== entry.text) existing.text.textContent = entry.text;
      existing.row.classList.toggle("pending", !entry.verified);
      existing.entry = entry;
      continue;
    }
    const record = buildHistoryRow(entry);
    record.row.classList.toggle("pending", !entry.verified);
    autoHistoryList.appendChild(record.row);
    autoHistoryRows.set(entry.id, record);
  }

  // Trimmed off the front, or removed as an integrity failure.
  for (const [id, record] of autoHistoryRows) {
    if (seen.has(id)) continue;
    record.row.remove();
    autoHistoryRows.delete(id);
  }

  const total = history.messages.length + history.trimmed;
  autoHistoryCount.textContent =
    total === 0
      ? "0 sent"
      : total + " sent" + (history.trimmed > 0 ? " · showing last " + history.messages.length : "");
  autoHistoryEmpty.classList.toggle("hidden", history.messages.length > 0);

  if (pinned) scrollHistoryToNewest();
  else autoHistoryJump.classList.toggle("hidden", history.messages.length === 0);
}

/** 12_400 -> "12.4k". Whole thousands stay readable at a glance. */
function compactCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return (value / 1000).toFixed(value < 10_000 ? 1 : 0) + "k";
  return (value / 1_000_000).toFixed(1) + "M";
}

/**
 * What the session has cost, beside what it produced.
 *
 * Read off the same generation totals the diagnostics use, so the number here
 * and the number in the Posting panel can never disagree. Cost is Anthropic's
 * own per-token pricing applied to the reported usage — exact when the provider
 * reported token counts, an estimate from message length when it did not.
 */
function renderHistoryUsage(state: AppState): void {
  const generation = state.bot.generation;
  const model =
    state.provider.kind === "bridge"
      ? state.provider.bridge.model || "local bridge"
      : "Claude (direct)";
  if (!generation || generation.calls === 0) {
    autoHistoryUsage.textContent = state.bot.running
      ? `${model} · no model calls yet`
      : `${model} · Auto Mode is off`;
    return;
  }
  const t = generation.tokens;
  const total = t.input + t.cacheWrite + t.cacheRead + t.output;
  const cost =
    t.costUsd === null ? "cost unknown" : (t.exact ? "$" : "~$") + t.costUsd.toFixed(2);
  autoHistoryUsage.textContent =
    `${model} · ${compactCount(total)} tokens · ${cost}` +
    ` · ${generation.calls} call${generation.calls === 1 ? "" : "s"}`;
}

autoHistoryList.addEventListener("scroll", () => {
  autoHistoryJump.classList.toggle(
    "hidden",
    historyPinnedToBottom() || autoHistoryRows.size === 0,
  );
});

autoHistoryJump.addEventListener("click", scrollHistoryToNewest);

api.onAutoModeHistory(renderAutoHistory);

// --- Settings --------------------------------------------------------------

function showSettings(): void {
  settingsError.classList.add("hidden");
  streamerInput.value = current?.channel ?? "";
  settings.classList.remove("hidden");
  // Without this the dialog renders behind the native stream view.
  void api.setOverlay(true).then(() => {
    streamerInput.focus();
    streamerInput.select();
  });
}

function hideSettings(): void {
  settings.classList.add("hidden");
  void api.setOverlay(false);
}

function saveSettings(): void {
  const raw = streamerInput.value.trim().replace(/^@/, "");
  // Accept a pasted URL as well as a bare username.
  const value = raw.replace(/^(?:https?:\/\/)?(?:www\.)?twitch\.tv\//i, "").split(/[/?#]/)[0] ?? "";

  // Twitch logins: 4–25 chars, letters/digits/underscore.
  if (!/^[a-zA-Z0-9_]{4,25}$/.test(value)) {
    settingsError.textContent =
      "Enter a valid Twitch username (4–25 letters, numbers or underscores).";
    settingsError.classList.remove("hidden");
    return;
  }

  void api.setChannel(value);
  hideSettings();
}

autoModeToggle.addEventListener("change", (e) => {
  const enabled = (e.target as HTMLInputElement).checked;
  void api.setAutoModeEnabled(enabled);
  if (enabled) {
    autoModeGear.classList.remove("hidden");
  } else {
    autoModeGear.classList.add("hidden");
    if (!autoModeSettingsPopover.classList.contains("hidden")) closeAutoSettings();
  }
});

function openAutoSettings(): void {
  minInterval.value = current?.minInterval?.toString() ?? "10";
  maxInterval.value = current?.maxInterval?.toString() ?? "30";
  minChatters.value = current?.minChatters?.toString() ?? "1";
  cadenceSelect.value = current?.cadenceMode ?? "adaptive";
  renderCadenceHelp();
  void api.setOverlay(true);
  // The history sits beside the panel, so it opens and closes with it. The
  // list itself belongs to the auto mode session and is not rebuilt here.
  autoHistory.classList.remove("hidden");
  void api.getAutoModeHistory().then((history) => {
    renderAutoHistory(history);
    // A hidden panel has no scroll position worth keeping, so it opens on the
    // newest message however long auto mode has been running unwatched.
    scrollHistoryToNewest();
  });
  void refreshChatterCount();
  // Re-verify on open, so a session that expired since startup shows as such.
  void api.verifyClaude();
  if (chatterPoll === null) {
    chatterPoll = window.setInterval(() => void refreshChatterCount(), 3000);
  }
}

function closeAutoSettings(): void {
  autoModeSettingsPopover.classList.add("hidden");
  autoHistory.classList.add("hidden");
  if (chatterPoll !== null) {
    window.clearInterval(chatterPoll);
    chatterPoll = null;
  }
  void api.setOverlay(false);
}

autoModeGear.addEventListener("click", () => {
  autoModeSettingsPopover.classList.toggle("hidden");
  if (autoModeSettingsPopover.classList.contains("hidden")) closeAutoSettings();
  else openAutoSettings();
});

autoSettingsSaveBtn.addEventListener("click", () => {
  const min = parseInt(minInterval.value, 10);
  const max = parseInt(maxInterval.value, 10);
  if (!isNaN(min) && !isNaN(max) && min > 0 && max >= min) {
    void api.setAutoModeIntervals(min, max);
  }
  const chatters = parseInt(minChatters.value, 10);
  if (!isNaN(chatters) && chatters >= 0) {
    void api.setMinChatters(Math.min(20, chatters));
  }
  closeAutoSettings();
});

minChatters.addEventListener("input", () => void refreshChatterCount());

/**
 * Spells out what the interval means in each mode. One room clock either way:
 * the setting is the gap between any two messages, whichever account sends.
 */
function renderCadenceHelp(): void {
  const accounts = current?.accounts.filter((account) => account.signedIn).length ?? 0;
  const min = parseInt(minInterval.value, 10) || current?.minInterval || 8;
  const max = parseInt(maxInterval.value, 10) || current?.maxInterval || 20;
  const perAccount = accounts > 1 ? Math.min(30, Math.max(2, min * (accounts - 1))) : Math.max(2, min);
  cadenceHelp.textContent =
    cadenceSelect.value === "strict"
      ? `One message in chat every ${min}–${max}s from whichever account is free, measured between messages that landed. ` +
        `When chat has already reacted to something, that changes what gets said, not whether anything does. ` +
        `Only Twitch's own limits, a missing account, a provider failure or a send problem slow it down. Each account still waits about ${perAccount}s between its own messages.`
      : `One message every ${min}–${max}s while real people are talking or something is happening. ` +
        `A dead room, a beat chat has already reacted to, or a room your accounts already dominate stays quiet. Each account still waits about ${perAccount}s between its own messages.`;
  // Room refresh is internal and automatic: chat events drive it, and the
  // poll floor underneath exists only because Twitch's DOM has no event.
  roomRefreshHelp.textContent =
    "Room refresh: Auto — chat events update topics, facts and reaction phase as they arrive. " +
    "This is not the message cadence above and has no setting.";
}

cadenceSelect.addEventListener("change", () => {
  renderCadenceHelp();
  void api.setCadenceMode(cadenceSelect.value === "strict" ? "strict" : "adaptive");
});
minInterval.addEventListener("input", renderCadenceHelp);
maxInterval.addEventListener("input", renderCadenceHelp);

bridgeDetailsToggle.addEventListener("click", () => {
  const hidden = bridgeDetails.classList.toggle("hidden");
  bridgeDetailsToggle.textContent = hidden ? "Show details" : "Hide details";
});

claudeLoginBtn.addEventListener("click", () => {
  claudeState.textContent = "Waiting for login\u2026";
  void api.loginClaude();
});

claudeRecheckBtn.addEventListener("click", () => {
  void api.verifyClaude();
});

claudeLogoutBtn.addEventListener("click", () => {
  if (confirm("Log out of Claude? Auto mode cannot generate comments without it.")) {
    void api.logoutClaude();
  }
});

usageResetBtn.addEventListener("click", () => {
  void api.resetClaudeUsage();
});

openSettings.addEventListener("click", showSettings);
settingsCancel.addEventListener("click", hideSettings);
settingsSave.addEventListener("click", saveSettings);

streamerInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") saveSettings();
  if (event.key === "Escape") hideSettings();
});

settings.addEventListener("click", (event) => {
  if (event.target === settings) hideSettings();
});

prevButton.addEventListener("click", () => void api.step(-1));
nextButton.addEventListener("click", () => void api.step(1));

api.onState(render);
void api.getState().then(render);
