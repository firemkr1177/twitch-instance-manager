export const MAX_SLOTS = 12;

export interface AccountSlot {
  slot: number;
  /** User-set name, or the Twitch login auto-detected from the session. */
  label: string;
  /** Twitch username read from the partition's `login` cookie, if signed in. */
  login: string | null;
  signedIn: boolean;
  /** False for slots that exist in the UI but have no session yet. All 12 are
   *  always returned so the grid shows what is available, not just what is used. */
  configured: boolean;
}

/** Counters for what this app has spent on the signed-in Claude account, plus
 *  whatever claude.ai tells us about the remaining allowance. Token counts are
 *  estimates (chars / 4) because the web session does not report exact usage. */
export interface ClaudeUsage {
  /** Completions this app has requested since the counters were last reset. */
  requests: number;
  /** Requests that came back empty or errored. */
  failures: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  /** Epoch ms of the last successful completion. */
  lastUsedAt: number | null;
  /** From claude.ai's own `message_limit` payload, when it sends one. */
  limitState: string | null;
  limitRemaining: number | null;
  /** Epoch ms. While in the future, auto mode holds off on new completions. */
  limitResetsAt: number | null;
}

export interface ClaudeStatus {
  loggedIn: boolean;
  /** True while a verification round-trip is in flight. */
  checking: boolean;
  /** Email address of the signed-in account, when claude.ai reports one. */
  account: string | null;
  organizationName: string | null;
  /** Last verification or completion failure, for display. */
  error: string | null;
  /** Epoch ms of the last successful verification. */
  verifiedAt: number | null;
  usage: ClaudeUsage;
}

/**
 * One auto-mode decision, kept so it is possible to see *why* something did or
 * did not happen. Never shown to Twitch — this is diagnostics only.
 *
 *   sent         landed in Twitch chat and was verified
 *   dropped      a candidate was rejected by a post-gate at dispatch
 *   blocked      accepted by us, refused by Twitch or the composer
 *   invalidated  a buffered candidate was thrown away before dispatch
 *   integrity    our login posted something other than the candidate
 *   hold         a dispatch slot passed with nothing sent, and why
 *   batch        one model call: how many plans, how many candidates came back
 */
export interface BotDecision {
  at: number;
  outcome: "sent" | "dropped" | "blocked" | "invalidated" | "integrity" | "hold" | "batch";
  slot: number | null;
  reason: string;
  intent: string | null;
  candidate: string | null;
  /** 0–1 similarity against recent chat, when a candidate was checked. */
  duplicateScore: number | null;
  /** Tokens the generation cost (input + cache write + cache read), when one was made. */
  promptTokens: number | null;
  calledModel: boolean;
}

/**
 * How the configured interval is read. It controls the send loop and nothing
 * else: the room loop and the generation loop have their own cadences, which
 * are internal and never exposed as settings.
 *
 *   adaptive  realism first. The interval is the spacing while the room
 *             warrants activity; a dead room, a beat the room has already
 *             reacted to, a room our accounts already dominate, or nothing
 *             new can leave a slot unused.
 *   strict    cadence first. The interval is a production target whenever an
 *             account can legitimately send. The same semantic findings that
 *             would make adaptive go quiet instead change *what* is
 *             generated; only Twitch's own limits, a missing account, a
 *             provider failure or a send-integrity failure stop a send.
 */
export type CadenceMode = "adaptive" | "strict";

/**
 * What the room is doing, as distinct from what the send clock is doing.
 * Reported separately so a saturated beat never reads as "auto mode stopped".
 */
export interface RoomDiagnostics {
  energy: string;
  phase: string;
  /** One phrase for the panel, e.g. "current beat saturated". */
  note: string;
  /** What is being done about it, e.g. "choosing another thread". */
  action: string | null;
  /** Whether the room warrants activity of its own accord. */
  active: boolean;
  beatSaturated: boolean;
  topicSaturated: boolean;
  weDominate: boolean;
  leadingTopic: string | null;
  /** Our share of the recent window, 0-1. */
  ourShare: number;
  topics: string[];
  /** Room passes that found new chat. */
  updates: number;
  /** Chat lines those passes carried in. */
  linesIngested: number;
  updatesPerMinute: number | null;
  lastUpdateAt: number | null;
  /** The room loop's poll floor, ms. Internal; shown under Advanced only. */
  pollMs: number;
}

/** Exact token accounting for one provider, every kind kept apart. */
export interface TokenTotals {
  /** Uncached input tokens. */
  input: number;
  /** Input tokens written into the prompt cache. */
  cacheWrite: number;
  /** Input tokens served from the prompt cache. */
  cacheRead: number;
  output: number;
  costUsd: number | null;
  /** False once any request had to be estimated from message length. */
  exact: boolean;
}

export const EMPTY_TOKENS: TokenTotals = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: null, exact: true };

/** What the batch generator has done this session. */
export interface GenerationStatus {
  calls: number;
  failures: number;
  candidatesGenerated: number;
  /** Candidates that passed intake (vocabulary, emotes, parse) into the buffer. */
  candidatesValid: number;
  candidatesSent: number;
  candidatesInvalidated: number;
  invalidatedBy: Record<string, number>;
  queueDepth: number;
  queueValid: number;
  /** Valid candidates at or below which a refill starts. */
  refillDepth: number;
  /** Whether a refill request is in the air right now. */
  refillInFlight: boolean;
  refills: number;
  refillsBy: Record<string, number>;
  /** Why no refill is being made, when none is. */
  refillHold: string | null;
  callsPerMinute: number | null;
  /** Starvation episodes: the send clock came due with nothing valid to send. */
  starvation: number;
  /** Total time the send clock spent waiting for a candidate, ms. */
  starvationMs: number;
  starvationMaxMs: number;
  /** How long the current starvation episode has run, ms, or null. */
  starvingForMs: number | null;
  lastBatchAt: number | null;
  lastBatchPlans: number;
  lastBatchCandidates: number;
  lastLatencyMs: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  /** Mean age of a candidate when it was sent, ms. */
  candidateAgeAtSendMs: number | null;
  epoch: { turns: number; contextTokens: number; resets: number; persistent: boolean };
  tokens: TokenTotals;
  callsPerSent: number | null;
  costPerSent: number | null;
  tokensPerSent: number | null;
}

export interface CadenceStatus {
  mode: CadenceMode;
  minMs: number;
  maxMs: number;
  /** When the send loop next attempts a send. */
  nextSendAt: number | null;
  /** When the next message should land: the interval the operator asked for. */
  sendTargetAt: number | null;
  /** How early the loop starts so the message lands on target, ms. */
  dispatchLeadMs: number;
  attempts: number;
  lastGapMs: number | null;
  meanGapMs: number | null;
  gapP50Ms: number | null;
  gapP90Ms: number | null;
  /** Share of realised gaps inside the configured band, 0-1. */
  gapsInBand: number | null;
  /** Why the last send slot passed without a message, when it did. */
  lastHold: string | null;
  /** Which kind of thing held it. Only adaptive cadence ever reports "semantic". */
  lastHoldKind: "config" | "platform" | "account" | "starved" | "semantic" | null;
  holds: Record<string, number>;
  /** Sends Twitch or a gate refused, by reason. */
  blockedBy: Record<string, number>;
  /** Adaptive cadence choosing silence. */
  semanticHolds: number;
  semanticHoldsBy: Record<string, number>;
  /** Strict cadence re-aiming a batch instead of going quiet. */
  strictReroutes: number;
}

/** Which backend produces the chatter's messages. */
export type ProviderKind = "direct" | "bridge";

export type BridgeState = "disconnected" | "starting" | "connected" | "error";

/**
 * How the app reaches the bridge.
 *
 * `ipc` is a named pipe on Windows and a Unix domain socket elsewhere: no TCP
 * port exists at all, so there is nothing to collide with and nothing that
 * could be reached from the network even by accident. `tcp` is loopback-only,
 * and exists for a bridge someone runs by hand in a terminal.
 */
export type BridgeTransport = "ipc" | "tcp";

/**
 * `managed` — the app starts the bridge and hands it a one-off secret that
 * never touches disk. `manual` — someone runs the bridge themselves and pairs
 * the app to it with the token the bridge printed.
 */
export type BridgeLaunchMode = "managed" | "manual";

/** Where the bridge secret lives. Never "a file", and never plaintext. */
export type BridgeTokenStorage =
  /** Generated per launch, passed over the child's stdin, held only in memory. */
  | "ephemeral"
  /** Encrypted by the OS keystore via Electron safeStorage. */
  | "os-keystore"
  /** Kept in memory for this run because no keystore was available. */
  | "session-only";

export type BridgeWorkerState =
  | "stopped"
  | "starting"
  | "ready"
  | "busy"
  | "restarting"
  | "failed";

/** The persistent Claude process behind the bridge. */
export interface BridgeWorkerStatus {
  state: BridgeWorkerState;
  /** True when a request would be answered without paying a process start. */
  warm: boolean;
  pid: number | null;
  uptimeMs: number | null;
  queueDepth: number;
  queueLimit: number;
  /** Turns the CLI still owes an answer for. */
  inFlight: number;
  /** Length of the cached system prompt, so its cost is visible. */
  systemPromptChars: number;
}

/** Why the bridge is deliberately not sending anything right now. */
export interface BridgeBackoff {
  active: boolean;
  /** The failure class that caused it, e.g. `rate_limited`. */
  code: string | null;
  attempts: number;
  remainingMs: number;
  /** True only when Claude itself told us when the window reopens. */
  authoritative: boolean;
  message: string | null;
}

/** Measured, not estimated. Every number here came from a real request. */
export interface BridgeMetrics {
  jobs: number;
  failures: number;
  /** Per failure class, so "it failed 9 times" can be read as what happened. */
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

export const EMPTY_BRIDGE_METRICS: BridgeMetrics = {
  jobs: 0,
  failures: 0,
  byCode: {},
  workerStarts: 0,
  workerRestarts: 0,
  workerCrashes: 0,
  idleRecycles: 0,
  conversationResets: 0,
  queueHighWater: 0,
  rateLimitEvents: 0,
  usageExhaustedEvents: 0,
  overloadedEvents: 0,
  networkEvents: 0,
  authEvents: 0,
  startupMsP50: null,
  latencyP50: null,
  latencyP95: null,
  queueDelayP50: null,
  firstTokenP50: null,
  averageInputTokens: null,
  averageOutputTokens: null,
  costUsd: null,
};

/**
 * Health of the local bridge. Every field here exists so the panel can say what
 * is actually wrong instead of "Claude error".
 */
export interface BridgeStatus {
  state: BridgeState;
  /** A pipe or socket name, or a loopback URL. Never a routable address. */
  endpoint: string;
  transport: BridgeTransport;
  launchMode: BridgeLaunchMode;
  tokenStorage: BridgeTokenStorage;
  /** One sentence a person can act on. */
  detail: string;
  /** True when this app spawned the process, and may therefore stop it. */
  ownedByApp: boolean;
  /** null while unknown, e.g. before the first successful health check. */
  cliInstalled: boolean | null;
  cliVersion: string | null;
  /** Whether the Claude Code CLI itself is signed in. Never a credential. */
  authenticated: boolean | null;
  /** e.g. "oauth" or "apiKey", as reported by `claude auth status`. */
  authMethod: string | null;
  /** `not_authenticated` or `auth_expired` — a first login or a re-login. */
  authCode: string | null;
  model: string;
  worker: BridgeWorkerStatus | null;
  backoff: BridgeBackoff | null;
  /** True when auto mode should stop generating rather than spend doomed calls. */
  holding: boolean;
  metrics: BridgeMetrics;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastErrorCode: string | null;
  lastCheckedAt: number | null;
}

/** Per-provider counters, kept apart so the two are never added together. */
export interface ProviderUsageStats {
  requests: number;
  failures: number;
  /** Uncached input tokens only. Never the whole prompt. */
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  /** False once any request reported no counts and had to be estimated. */
  exact: boolean;
  averageLatencyMs: number | null;
  costUsd: number | null;
}

export const EMPTY_PROVIDER_USAGE: ProviderUsageStats = {
  requests: 0,
  failures: 0,
  inputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  exact: true,
  averageLatencyMs: null,
  costUsd: null,
};

/** What is known about the stream itself, for the diagnostics panel. */
export interface StreamStatus {
  title: string | null;
  category: string | null;
  live: boolean | null;
  /** The corpus profile the surface-style plan is calibrated against. */
  profile: string;
  profileCalibrated: boolean;
  /** Description of the transcript source, or null when none is attached. */
  transcript: string | null;
  /** Facts the streamer has established, `subject = value`. */
  facts: string[];
  /** Reaction phase the room is in. */
  phase: string;
  /** Emote codes observed rendering in this channel. */
  emotes: number;
  /** The aligned session file being written, or null. */
  recording: string | null;
}

/** The realised distribution of SENT messages, against the reference. */
export interface RealisedDistributionStatus {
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

export interface RealisedStatus {
  window: RealisedDistributionStatus;
  session: RealisedDistributionStatus;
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
    /** Every input token (uncached + cache write + cache read) per sent message. */
    inputTokensPerSent: number | null;
    outputTokensPerSent: number | null;
    costPerSent: number | null;
    latencyP50Ms: number | null;
    latencyP95Ms: number | null;
    candidates: number;
    dropped: number;
    droppedRate: number | null;
    stale: number;
    staleRate: number | null;
    duplicates: number;
    duplicateRate: number | null;
    semanticDuplicates: number;
    overLength: number;
  };
  warnings: string[];
  quality: string[];
}

/**
 * One Auto Mode message that actually reached Twitch.
 *
 * Recorded when the send lands and rewritten once the room reads our own line
 * back, so `text` is what Twitch published rather than what the model wrote.
 * A line that came back different from the claim is a send-integrity failure
 * and is dropped from the history entirely: this list only ever holds sends
 * that succeeded.
 */
export interface AutoModeMessage {
  /** The room claim the send was made under. Stable across verification. */
  id: string;
  /** When the message landed, epoch ms. */
  at: number;
  slot: number;
  login: string;
  /** The verified text once the room echoed it back; the sent text until then. */
  text: string;
  /** True once our own line came back from Twitch matching the claim. */
  verified: boolean;
}

/**
 * The Auto Mode session's own send log, for the history panel.
 *
 * Kept out of `BotStatus` on purpose: the status object is pushed several
 * times a second, and this list is only worth sending when it changes.
 */
export interface AutoModeHistory {
  /** Bumped on every auto mode start. The panel resets when it changes. */
  sessionId: number;
  /** When this auto mode session started, epoch ms; 0 before the first start. */
  startedAt: number;
  /** Oldest first. */
  messages: AutoModeMessage[];
  /** Sends dropped off the front once the window filled. */
  trimmed: number;
}

/** What auto mode is doing, and why it is not posting when it is not. */
export interface BotStatus {
  running: boolean;
  activeChatters: number;
  /** Who is being counted, so the panel can name them. */
  activeChatterNames: string[];
  chatLines: number;
  configuredSlots: number;
  /** Slots with a live Twitch session. Only these can post. */
  sendableSlots: number;
  sent: number;
  blocked: number;
  /** Candidates rejected by a post-gate at dispatch. */
  dropped: number;
  /** Our own lines that came back different from what we sent. */
  integrityErrors: number;
  /** Model calls made, so cost per sent message is visible. */
  modelCalls: number;
  generation: GenerationStatus | null;
  cadence: CadenceStatus | null;
  /** What the room is doing, kept apart from what the send clock is doing. */
  room: RoomDiagnostics | null;
  /** One line describing the loaded knowledge base, for the status panel. */
  knowledge: string | null;
  /** The most recent decisions, newest last. Diagnostics only. */
  decisions: BotDecision[];
  lastSentAt: number | null;
  lastMessage: string | null;
  /** The last handful of messages actually posted, newest last. */
  recentMessages: { slot: number; text: string }[];
  lastError: string | null;
  /** Plain-language reason nothing is being posted, or null when it is. */
  holdReason: string | null;
  /** Stream grounding, or null before auto mode has started. */
  stream: StreamStatus | null;
  /** Realised-output measurement for sent messages. */
  realised: RealisedStatus | null;
  /** Review first, or null while it is off or auto mode is not running. */
  review: ReviewStatus | null;
}

export interface ReviewStatus {
  configured: boolean;
  connected: boolean;
  /** Names of the reviewers with the page open. */
  reviewers: string[];
  /** On the page now. */
  waiting: number;
  /** Approved and queued for the send clock. */
  ready: number;
  approved: number;
  rejected: number;
  edited: number;
  lastError: string | null;
}

export interface AppState {
  channel: string;
  selectedSlot: number | null;
  accounts: AccountSlot[];
  autoModeEnabled: boolean;
  minInterval: number;
  maxInterval: number;
  /** Distinct non-bot chatters that must be talking before auto mode posts. */
  minChatters: number;
  cadenceMode: CadenceMode;
  review: {
    enabled: boolean;
    url: string;
    /** The key itself never leaves the main process. */
    keySet: boolean;
    waitSeconds: number;
  };
  claude: ClaudeStatus;
  bot: BotStatus;
  provider: {
    kind: ProviderKind;
    fallbackToDirect: boolean;
    autoStart: boolean;
    /** Minutes of idleness before the warm Claude process is recycled. */
    idleMinutes: number;
    bridge: BridgeStatus;
    bridgeUsage: ProviderUsageStats;
  };
}

/** Persisted to disk. Session cookies live in Electron's partition stores. */
export interface StoredConfig {
  channel: string;
  labels: Record<string, string>;
  slots: number[];
  autoModeEnabled: boolean;
  minInterval: number;
  maxInterval: number;
  minChatters: number;
  /** How the interval is read. See `CadenceMode`. */
  cadenceMode: CadenceMode;
  /** Write aligned session recordings (chat + stream metadata + our messages). */
  recordSessions: boolean;
  /** A file a local transcriber appends streamer speech to, or null. */
  transcriptFile: string | null;
  claudeUsage: ClaudeUsage;
  claudeProvider: ProviderKind;
  /** Only used in `manual` launch mode; managed bridges never bind a port. */
  bridgePort: number;
  bridgeModel: string;
  bridgeAutoStart: boolean;
  bridgeFallbackToDirect: boolean;
  bridgeLaunchMode: BridgeLaunchMode;
  /** Minutes of idleness after which the warm worker is recycled. 0 disables. */
  bridgeIdleMinutes: number;
  /** Claude Code `--effort` level for the chatter worker, or null for the CLI default. */
  bridgeEffort: "low" | "medium" | "high" | null;
  /** Pass `--exclude-dynamic-system-prompt-sections` to the chatter worker. */
  bridgeLeanSystemPrompt: boolean;
  /**
   * The token for a *manually* launched bridge, encrypted with the OS keystore
   * via Electron safeStorage — and stored only when a keystore exists, because
   * a bridge secret in plaintext is worse than typing it again.
   *
   * A managed bridge has no entry here at all: its token is generated per
   * launch, handed to the child over stdin, and disappears with the processes.
   * Neither is anything to do with Anthropic authentication.
   */
  bridgeManualTokenEncrypted: string | null;
  bridgeUsage: ProviderUsageStats;
  /** Review first: messages wait on the Chat review page until someone approves them. */
  reviewFirst: boolean;
  /** The review page's address, e.g. https://tim-review.vercel.app. No trailing slash. */
  reviewUrl: string;
  /** The page's DESKTOP_KEY. Only lets this app add messages and read decisions. */
  reviewKey: string;
  /** How long a message waits for a reviewer before it is dropped. */
  reviewWaitSeconds: number;
}

export const EMPTY_CLAUDE_USAGE: ClaudeUsage = {
  requests: 0,
  failures: 0,
  estimatedInputTokens: 0,
  estimatedOutputTokens: 0,
  lastUsedAt: null,
  limitState: null,
  limitRemaining: null,
  limitResetsAt: null,
};

export const partitionFor = (slot: number) => `persist:tim-account-${slot}`;
export const VIEWER_PARTITION = "persist:tim-viewer";
export const CLAUDE_PARTITION = "persist:tim-claude";

/** Layout, in CSS pixels. The renderer draws the header and the switcher
 *  panel; the main process positions the native views into the gaps. */
export const LAYOUT = {
  // Also the height of the title bar overlay: the header is the title bar.
  // Must stay in sync with --header-height in renderer/styles.css.
  headerHeight: 56,
  railWidth: 360,
  // The rail head, the selected-account card and four rows of three slot
  // tiles, plus a few pixels of slack for different font metrics.
  // Must stay in sync with --switcher-height in renderer/styles.css.
  switcherHeight: 228,
} as const;

/**
 * Window chrome colours, shared by the window background, the native title bar
 * overlay and the renderer's tokens (`--canvas` and `--chrome`).
 */
export const CHROME_COLOURS = {
  canvas: "#0b0b0e",
  chrome: "#0f0f12",
  captionSymbol: "#9a9aa4",
} as const;
