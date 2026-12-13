import { app } from "electron";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  EMPTY_CLAUDE_USAGE,
  EMPTY_PROVIDER_USAGE,
  MAX_SLOTS,
  type BridgeLaunchMode,
  type CadenceMode,
  type ClaudeUsage,
  type ProviderKind,
  type ProviderUsageStats,
  type StoredConfig,
} from "../shared/types";

/** Auto mode can wait on at most this many distinct chatters. */
export const MAX_MIN_CHATTERS = 20;

const DEFAULTS: StoredConfig = {
  channel: "firemkr",
  labels: {},
  slots: [],
  autoModeEnabled: false,
  // Per account, not per room: with a fleet on their own timers the room's
  // cadence is this divided by the number of signed-in accounts, so 8-20s
  // across nine accounts is a message every second or two in chat.
  minInterval: 8,
  maxInterval: 20,
  minChatters: 1,
  // The interval is the spacing while the room warrants activity. Strict
  // treats it as a production target and is opt-in.
  cadenceMode: "adaptive",
  // Aligned recordings of this channel are the dataset the runtime most
  // needs; on by default, editable in config.json.
  recordSessions: true,
  transcriptFile: null,
  claudeUsage: { ...EMPTY_CLAUDE_USAGE },
  // Direct stays the default: the bridge is opt-in, and switching provider is
  // never something the app should decide on someone's behalf.
  claudeProvider: "direct",
  bridgePort: 8787,
  bridgeModel: "sonnet",
  bridgeAutoStart: true,
  bridgeFallbackToDirect: false,
  // The app starting the bridge itself is the normal path, and the one that
  // needs no stored secret at all.
  bridgeLaunchMode: "managed",
  bridgeIdleMinutes: 30,
  bridgeEffort: "low",
  bridgeLeanSystemPrompt: true,
  bridgeManualTokenEncrypted: null,
  bridgeUsage: { ...EMPTY_PROVIDER_USAGE },
  reviewFirst: false,
  reviewUrl: "",
  reviewKey: "",
  reviewWaitSeconds: 45,
};

export const REVIEW_WAIT_RANGE = { min: 15, max: 120 };

/**
 * A review page address, normalised, or null when it is not one. HTTPS, or
 * plain HTTP on this machine for a page under `npm run dev`.
 */
export function normaliseReviewUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed === "") return "";
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const clampReviewWait = (value: number): number =>
  Math.round(Math.min(REVIEW_WAIT_RANGE.max, Math.max(REVIEW_WAIT_RANGE.min, value)));

const number = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

function readUsage(raw: unknown): ClaudeUsage {
  const source = (raw ?? {}) as Partial<ClaudeUsage>;
  return {
    requests: number(source.requests, 0),
    failures: number(source.failures, 0),
    estimatedInputTokens: number(source.estimatedInputTokens, 0),
    estimatedOutputTokens: number(source.estimatedOutputTokens, 0),
    lastUsedAt: typeof source.lastUsedAt === "number" ? source.lastUsedAt : null,
    limitState: typeof source.limitState === "string" ? source.limitState : null,
    limitRemaining: typeof source.limitRemaining === "number" ? source.limitRemaining : null,
    limitResetsAt: typeof source.limitResetsAt === "number" ? source.limitResetsAt : null,
  };
}

export class Store {
  private data: StoredConfig;
  private readonly file: string;

  constructor() {
    this.file = join(app.getPath("userData"), "config.json");
    this.data = this.read();
  }

  private read(): StoredConfig {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<StoredConfig>;
      return {
        channel: typeof raw.channel === "string" ? raw.channel : DEFAULTS.channel,
        labels: raw.labels ?? {},
        // Drop anything out of range rather than trusting the file blindly.
        slots: (raw.slots ?? []).filter(
          (slot) => Number.isInteger(slot) && slot >= 1 && slot <= MAX_SLOTS,
        ),
        // Deliberately not restored. Auto mode posts to a live channel, and
        // resuming it because it happened to be on when the app was last closed
        // means the first thing a launch does is start typing. It is always a
        // decision made after the window is open.
        autoModeEnabled: false,
        cadenceMode: raw.cadenceMode === "strict" ? "strict" : "adaptive",
        recordSessions:
          typeof raw.recordSessions === "boolean" ? raw.recordSessions : DEFAULTS.recordSessions,
        transcriptFile:
          typeof raw.transcriptFile === "string" && raw.transcriptFile.trim() !== ""
            ? raw.transcriptFile.trim()
            : null,
        minInterval: number(raw.minInterval, DEFAULTS.minInterval),
        maxInterval: number(raw.maxInterval, DEFAULTS.maxInterval),
        minChatters: clampChatters(number(raw.minChatters, DEFAULTS.minChatters)),
        claudeUsage: readUsage(raw.claudeUsage),
        claudeProvider: raw.claudeProvider === "bridge" ? "bridge" : "direct",
        bridgePort: clampPort(number(raw.bridgePort, DEFAULTS.bridgePort)),
        bridgeModel:
          typeof raw.bridgeModel === "string" && raw.bridgeModel.trim() !== ""
            ? raw.bridgeModel
            : DEFAULTS.bridgeModel,
        bridgeAutoStart:
          typeof raw.bridgeAutoStart === "boolean" ? raw.bridgeAutoStart : DEFAULTS.bridgeAutoStart,
        bridgeFallbackToDirect:
          typeof raw.bridgeFallbackToDirect === "boolean"
            ? raw.bridgeFallbackToDirect
            : DEFAULTS.bridgeFallbackToDirect,
        bridgeLaunchMode: raw.bridgeLaunchMode === "manual" ? "manual" : "managed",
        bridgeIdleMinutes: clampIdleMinutes(
          number(raw.bridgeIdleMinutes, DEFAULTS.bridgeIdleMinutes),
        ),
        bridgeEffort:
          raw.bridgeEffort === "low" || raw.bridgeEffort === "medium" || raw.bridgeEffort === "high"
            ? raw.bridgeEffort
            : raw.bridgeEffort === null
              ? null
              : DEFAULTS.bridgeEffort,
        bridgeLeanSystemPrompt:
          typeof raw.bridgeLeanSystemPrompt === "boolean" ? raw.bridgeLeanSystemPrompt : DEFAULTS.bridgeLeanSystemPrompt,
        reviewFirst: raw.reviewFirst === true,
        reviewUrl: typeof raw.reviewUrl === "string" ? normaliseReviewUrl(raw.reviewUrl) ?? "" : "",
        reviewKey: typeof raw.reviewKey === "string" ? raw.reviewKey.trim() : "",
        reviewWaitSeconds: clampReviewWait(number(raw.reviewWaitSeconds, DEFAULTS.reviewWaitSeconds)),
        bridgeManualTokenEncrypted:
          typeof raw.bridgeManualTokenEncrypted === "string" ? raw.bridgeManualTokenEncrypted : null,
        bridgeUsage: readProviderUsage(raw.bridgeUsage),
      };
    } catch {
      return {
        ...DEFAULTS,
        claudeUsage: { ...EMPTY_CLAUDE_USAGE },
        bridgeUsage: { ...EMPTY_PROVIDER_USAGE },
      };
    }
  }

  private write(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data, null, 2), "utf8");
  }

  get channel(): string {
    return this.data.channel;
  }

  setChannel(channel: string): void {
    this.data.channel = channel.trim().toLowerCase().replace(/^@/, "");
    this.write();
  }

  get autoModeEnabled(): boolean {
    return this.data.autoModeEnabled;
  }

  setAutoModeEnabled(enabled: boolean): void {
    this.data.autoModeEnabled = enabled;
    this.write();
  }

  get minInterval(): number {
    return this.data.minInterval;
  }

  setMinInterval(value: number): void {
    this.data.minInterval = value;
    this.write();
  }

  get maxInterval(): number {
    return this.data.maxInterval;
  }

  setMaxInterval(value: number): void {
    this.data.maxInterval = value;
    this.write();
  }

  /** How many distinct real chatters must be active before auto mode posts. */
  get minChatters(): number {
    return this.data.minChatters;
  }

  setMinChatters(value: number): void {
    this.data.minChatters = clampChatters(value);
    this.write();
  }

  get claudeUsage(): ClaudeUsage {
    return { ...this.data.claudeUsage };
  }

  setClaudeUsage(usage: ClaudeUsage): void {
    this.data.claudeUsage = { ...usage };
    this.write();
  }

  // --- provider ------------------------------------------------------------

  get claudeProvider(): ProviderKind {
    return this.data.claudeProvider;
  }

  setClaudeProvider(kind: ProviderKind): void {
    this.data.claudeProvider = kind;
    this.write();
  }

  get bridgePort(): number {
    return this.data.bridgePort;
  }

  setBridgePort(port: number): void {
    this.data.bridgePort = clampPort(port);
    this.write();
  }

  get bridgeModel(): string {
    return this.data.bridgeModel;
  }

  setBridgeModel(model: string): void {
    const trimmed = model.trim();
    if (trimmed !== "") this.data.bridgeModel = trimmed;
    this.write();
  }

  get bridgeAutoStart(): boolean {
    return this.data.bridgeAutoStart;
  }

  setBridgeAutoStart(enabled: boolean): void {
    this.data.bridgeAutoStart = enabled;
    this.write();
  }

  get bridgeFallbackToDirect(): boolean {
    return this.data.bridgeFallbackToDirect;
  }

  setBridgeFallbackToDirect(enabled: boolean): void {
    this.data.bridgeFallbackToDirect = enabled;
    this.write();
  }

  get cadenceMode(): CadenceMode {
    return this.data.cadenceMode;
  }

  setCadenceMode(mode: CadenceMode): void {
    this.data.cadenceMode = mode === "strict" ? "strict" : "adaptive";
    this.write();
  }

  get bridgeEffort(): "low" | "medium" | "high" | null {
    return this.data.bridgeEffort;
  }

  get bridgeLeanSystemPrompt(): boolean {
    return this.data.bridgeLeanSystemPrompt;
  }

  setBridgeWorkerOptions(effort: "low" | "medium" | "high" | null, leanSystemPrompt: boolean): void {
    this.data.bridgeEffort = effort;
    this.data.bridgeLeanSystemPrompt = leanSystemPrompt;
    this.write();
  }

  // --- review first ---------------------------------------------------------

  get reviewFirst(): boolean {
    return this.data.reviewFirst;
  }

  setReviewFirst(enabled: boolean): void {
    this.data.reviewFirst = enabled === true;
    this.write();
  }

  get reviewUrl(): string {
    return this.data.reviewUrl;
  }

  get reviewKey(): string {
    return this.data.reviewKey;
  }

  get reviewWaitSeconds(): number {
    return this.data.reviewWaitSeconds;
  }

  /**
   * Saves the review page settings. `key` null keeps the stored key. Returns
   * false, saving nothing, when the address is not a usable one.
   */
  setReviewConfig(url: string, key: string | null, waitSeconds: number): boolean {
    const normalised = normaliseReviewUrl(url);
    if (normalised === null) return false;
    this.data.reviewUrl = normalised;
    if (key !== null) this.data.reviewKey = key.trim();
    this.data.reviewWaitSeconds = clampReviewWait(Number.isFinite(waitSeconds) ? waitSeconds : DEFAULTS.reviewWaitSeconds);
    this.write();
    return true;
  }

  get recordSessions(): boolean {
    return this.data.recordSessions;
  }

  setRecordSessions(enabled: boolean): void {
    this.data.recordSessions = enabled;
    this.write();
  }

  get transcriptFile(): string | null {
    return this.data.transcriptFile;
  }

  setTranscriptFile(file: string | null): void {
    this.data.transcriptFile = file && file.trim() !== "" ? file.trim() : null;
    this.write();
  }

  get bridgeLaunchMode(): BridgeLaunchMode {
    return this.data.bridgeLaunchMode;
  }

  setBridgeLaunchMode(mode: BridgeLaunchMode): void {
    this.data.bridgeLaunchMode = mode === "manual" ? "manual" : "managed";
    this.write();
  }

  get bridgeIdleMinutes(): number {
    return this.data.bridgeIdleMinutes;
  }

  setBridgeIdleMinutes(minutes: number): void {
    this.data.bridgeIdleMinutes = clampIdleMinutes(minutes);
    this.write();
  }

  /**
   * Ciphertext only, and only for a manually launched bridge.
   *
   * A managed bridge's token never reaches this setter: it is minted per launch
   * and lives in memory in the two processes that need it, so there is nothing
   * to protect at rest and nothing to leak from a stolen config file.
   */
  get bridgeManualTokenEncrypted(): string | null {
    return this.data.bridgeManualTokenEncrypted;
  }

  setBridgeManualTokenEncrypted(value: string | null): void {
    this.data.bridgeManualTokenEncrypted = value;
    this.write();
  }

  get bridgeUsage(): ProviderUsageStats {
    return { ...this.data.bridgeUsage };
  }

  setBridgeUsage(usage: ProviderUsageStats): void {
    this.data.bridgeUsage = { ...usage };
    this.write();
  }

  get slots(): number[] {
    return [...this.data.slots].sort((a, b) => a - b);
  }

  labelFor(slot: number): string | undefined {
    return this.data.labels[String(slot)];
  }

  setLabel(slot: number, label: string): void {
    this.data.labels[String(slot)] = label;
    this.write();
  }

  /** Claims one specific slot. Returns false if it is taken or out of range. */
  addSlotAt(slot: number): boolean {
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) return false;
    if (this.data.slots.includes(slot)) return false;
    this.data.slots.push(slot);
    this.write();
    return true;
  }

  /** Claims the lowest free slot so removing #3 refills 3, not 13. */
  addSlot(): number | null {
    const taken = new Set(this.data.slots);
    for (let slot = 1; slot <= MAX_SLOTS; slot += 1) {
      if (!taken.has(slot)) {
        this.data.slots.push(slot);
        this.write();
        return slot;
      }
    }
    return null;
  }

  removeSlot(slot: number): void {
    this.data.slots = this.data.slots.filter((candidate) => candidate !== slot);
    delete this.data.labels[String(slot)];
    this.write();
  }
}

/** Keeps the bridge on an unprivileged port and inside the valid range. */
function clampPort(value: number): number {
  if (!Number.isFinite(value)) return DEFAULTS.bridgePort;
  return Math.min(65535, Math.max(1024, Math.round(value)));
}

function readProviderUsage(raw: unknown): ProviderUsageStats {
  const source = (raw ?? {}) as Partial<ProviderUsageStats>;
  return {
    requests: number(source.requests, 0),
    failures: number(source.failures, 0),
    inputTokens: number(source.inputTokens, 0),
    cacheCreationTokens: number(source.cacheCreationTokens, 0),
    cacheReadTokens: number(source.cacheReadTokens, 0),
    outputTokens: number(source.outputTokens, 0),
    exact: typeof source.exact === "boolean" ? source.exact : true,
    averageLatencyMs:
      typeof source.averageLatencyMs === "number" ? source.averageLatencyMs : null,
    costUsd: typeof source.costUsd === "number" ? source.costUsd : null,
  };
}

/** 0 disables the idle recycle; anything else is held to sane bounds. */
function clampIdleMinutes(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(24 * 60, Math.max(1, Math.round(value)));
}

/** 0 means never wait for anyone: the accounts talk to a room with nobody in it. */
function clampChatters(value: number): number {
  if (!Number.isFinite(value)) return DEFAULTS.minChatters;
  return Math.min(MAX_MIN_CHATTERS, Math.max(0, Math.round(value)));
}
