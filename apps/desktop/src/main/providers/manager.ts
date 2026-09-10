import type { ClaudeManager } from "../claude";
import type { Store } from "../store";
import type { ProviderKind, ProviderUsageStats, TokenTotals } from "../../shared/types";
import { BridgeProvider, newRequestId } from "./bridge";
import type { GenerateResult } from "./types";

/**
 * Chooses which provider answers, and keeps their usage apart.
 *
 * `BotManager` depends on `generateBatch`, `isRateLimited` and `holdReason`
 * only, so this class stands in for either backend without the chatter
 * pipeline knowing a second provider exists.
 */

const EMPTY_STATS: ProviderUsageStats = {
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

/** Rough, but consistent — the same estimate the direct provider has always used. */
const estimateTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));

/** One batch generation, as the chatter asks for it. */
export interface BatchRequest {
  /** The per-turn block: room delta or snapshot, state, plans, output spec. */
  user: string;
  /** The standing runtime knowledge. Fixed for the life of a worker. */
  system: string;
  /** Keep the provider's conversation for the next turn. */
  keepConversation: boolean;
  /** Empty the provider's conversation before this turn. */
  resetBefore: boolean;
}

export interface BatchResult {
  ok: boolean;
  text: string | null;
  error?: string;
  message?: string;
  /** The provider refused before spending anything. */
  skipped?: boolean;
  latencyMs: number;
  tokens: TokenTotals;
  session: {
    /** Whether the provider can carry context between turns at all. */
    persistent: boolean;
    sessionId: string | null;
    turnsInSession: number | null;
    contextTokens: number | null;
  };
}

export class ProviderManager {
  private latencies: number[] = [];
  private bridgeStats: ProviderUsageStats;

  constructor(
    private readonly direct: ClaudeManager,
    private readonly bridge: BridgeProvider,
    private readonly store: Store,
    private readonly onChange: () => void,
  ) {
    this.bridgeStats = { ...EMPTY_STATS, ...store.bridgeUsage };
  }

  get kind(): ProviderKind {
    return this.store.claudeProvider;
  }

  getBridge(): BridgeProvider {
    return this.bridge;
  }

  getBridgeUsage(): ProviderUsageStats {
    return { ...this.bridgeStats };
  }

  resetBridgeUsage(): void {
    this.bridgeStats = { ...EMPTY_STATS };
    this.latencies = [];
    this.store.setBridgeUsage(this.bridgeStats);
    this.onChange();
  }

  /** True when the *selected* provider is out of allowance. */
  isRateLimited(): boolean {
    return this.kind === "bridge" ? this.bridge.isRateLimited() : this.direct.isRateLimited();
  }

  /** Why the selected provider is holding, in its own words. */
  holdReason(): string | null {
    if (!this.isRateLimited()) return null;
    if (this.kind === "bridge") return this.bridge.holdReason();
    return "Claude usage limit reached; waiting for the reset.";
  }

  /** Whether the selected provider can keep a conversation between turns. */
  supportsSessions(): boolean {
    return this.kind === "bridge";
  }

  /**
   * One batch turn, from whichever provider is selected.
   *
   * The bridge keeps the conversation when asked and reports exact tokens.
   * claude.ai's web session has no system block and no conversation the app
   * can continue, so the standing knowledge is prepended to every request and
   * every request is a snapshot.
   */
  async generateBatch(request: BatchRequest): Promise<BatchResult> {
    if (this.kind === "direct") {
      const startedAt = Date.now();
      const prompt = request.system ? `${request.system}\n\n---\n\n${request.user}` : request.user;
      const text = await this.direct.generateComment(prompt);
      return {
        ok: text !== null,
        text,
        error: text === null ? "direct_failed" : undefined,
        latencyMs: Date.now() - startedAt,
        tokens: {
          input: estimateTokens(prompt),
          cacheWrite: 0,
          cacheRead: 0,
          output: text ? estimateTokens(text) : 0,
          costUsd: null,
          exact: false,
        },
        session: { persistent: false, sessionId: null, turnsInSession: null, contextTokens: null },
      };
    }

    const result = await this.bridge.generate({
      requestId: newRequestId(),
      prompt: request.user,
      systemPrompt: request.system,
      keepConversation: request.keepConversation,
      resetBefore: request.resetBefore,
    });
    this.recordBridge(request.user, result);

    const usage = result.usage;
    const tokens: TokenTotals = {
      input: usage?.inputTokens ?? (result.ok ? estimateTokens(request.user) : 0),
      cacheWrite: usage?.cacheCreationTokens ?? 0,
      cacheRead: usage?.cacheReadTokens ?? 0,
      output: usage?.outputTokens ?? (result.text ? estimateTokens(result.text) : 0),
      costUsd: usage?.costUsd ?? null,
      exact: usage?.inputTokens !== null && usage?.inputTokens !== undefined,
    };
    const session = {
      persistent: true,
      sessionId: result.sessionId ?? null,
      turnsInSession: result.turnsInSession ?? null,
      contextTokens: result.contextTokens ?? null,
    };

    if (result.ok && result.text) {
      return { ok: true, text: result.text, latencyMs: result.latencyMs, tokens, session };
    }

    // A request the bridge held back never reached Claude. Falling through to
    // the other provider would spend a different account to work around a
    // backoff that exists for a reason.
    if (result.skipped !== true && this.store.bridgeFallbackToDirect) {
      const fallback = await this.generateBatchDirectFallback(request);
      if (fallback.ok) return fallback;
    }
    return {
      ok: false,
      text: null,
      error: result.error,
      message: result.message,
      skipped: result.skipped,
      latencyMs: result.latencyMs,
      tokens,
      session,
    };
  }

  private async generateBatchDirectFallback(request: BatchRequest): Promise<BatchResult> {
    const startedAt = Date.now();
    const prompt = request.system ? `${request.system}\n\n---\n\n${request.user}` : request.user;
    const text = await this.direct.generateComment(prompt);
    return {
      ok: text !== null,
      text,
      latencyMs: Date.now() - startedAt,
      tokens: { input: estimateTokens(prompt), cacheWrite: 0, cacheRead: 0, output: text ? estimateTokens(text) : 0, costUsd: null, exact: false },
      session: { persistent: false, sessionId: null, turnsInSession: null, contextTokens: null },
    };
  }

  /** One short reply with no conversation, for probes and the offline harness. */
  async generateComment(prompt: string, systemPrompt?: string): Promise<string | null> {
    const result = await this.generateBatch({
      user: prompt,
      system: systemPrompt ?? "",
      keepConversation: false,
      resetBefore: true,
    });
    return result.ok ? result.text : null;
  }

  private recordBridge(prompt: string, result: GenerateResult): void {
    // A request the backoff gate refused cost nothing and reached no model.
    if (result.skipped === true) return;

    this.bridgeStats.requests += 1;
    if (!result.ok) this.bridgeStats.failures += 1;

    const usage = result.usage;
    if (usage?.inputTokens !== null && usage?.inputTokens !== undefined) {
      this.bridgeStats.inputTokens += usage.inputTokens;
    } else if (result.ok) {
      this.bridgeStats.inputTokens += estimateTokens(prompt);
      this.bridgeStats.exact = false;
    }
    if (typeof usage?.cacheCreationTokens === "number") this.bridgeStats.cacheCreationTokens += usage.cacheCreationTokens;
    if (typeof usage?.cacheReadTokens === "number") this.bridgeStats.cacheReadTokens += usage.cacheReadTokens;

    if (usage?.outputTokens !== null && usage?.outputTokens !== undefined) {
      this.bridgeStats.outputTokens += usage.outputTokens;
    } else if (result.ok && result.text) {
      this.bridgeStats.outputTokens += estimateTokens(result.text);
      this.bridgeStats.exact = false;
    }

    if (typeof usage?.costUsd === "number") {
      this.bridgeStats.costUsd = (this.bridgeStats.costUsd ?? 0) + usage.costUsd;
    }

    this.latencies.push(result.latencyMs);
    if (this.latencies.length > 20) this.latencies.shift();
    this.bridgeStats.averageLatencyMs = Math.round(
      this.latencies.reduce((sum, value) => sum + value, 0) / this.latencies.length,
    );

    this.store.setBridgeUsage(this.bridgeStats);
    this.onChange();
  }

  /** Pulls the bridge's own measurements in for the diagnostics panel. */
  async refreshBridgeMetrics(): Promise<void> {
    if (this.kind !== "bridge") return;
    await this.bridge.refreshMetrics();
  }

  /** Switching providers never starts or stops anything on its own. */
  async setKind(kind: ProviderKind): Promise<void> {
    this.store.setClaudeProvider(kind);
    if (kind === "bridge" && this.store.bridgeAutoStart) {
      await this.bridge.start();
    }
    this.onChange();
  }

  destroy(): void {
    this.bridge.destroy();
  }
}
