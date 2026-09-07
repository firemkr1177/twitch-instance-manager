import type { ClaudeManager } from "../claude";
import type { Store } from "../store";
import type { ProviderKind, ProviderUsageStats } from "../../shared/types";
import { BridgeProvider, newRequestId } from "./bridge";
import type { GenerateResult } from "./types";

/**
 * Chooses which provider answers, and keeps their usage apart.
 *
 * `BotManager` depends on exactly two methods — `generateComment` and
 * `isRateLimited` — so this class can stand in for `ClaudeManager` without the
 * chatter pipeline knowing a second provider exists. Nothing about personas,
 * the room, deduplication or the knowledge base changes with the provider.
 */

const EMPTY_STATS: ProviderUsageStats = {
  requests: 0,
  failures: 0,
  inputTokens: 0,
  outputTokens: 0,
  exact: true,
  averageLatencyMs: null,
  costUsd: null,
};

/** Rough, but consistent — the same estimate the direct provider has always used. */
const estimateTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));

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

  /**
   * True when the *selected* provider is out of allowance.
   *
   * Deliberately not "either provider is fine": auto mode must hold when the
   * chosen provider cannot answer, rather than quietly spending the other one.
   */
  isRateLimited(): boolean {
    return this.kind === "bridge" ? this.bridge.isRateLimited() : this.direct.isRateLimited();
  }

  /**
   * Why the selected provider is holding, in its own words.
   *
   * The bridge distinguishes a rate limit from a spent allowance from a dead
   * sign-in, and knows when it expects to recover; passing that through means
   * the auto mode panel says which of those it is rather than guessing.
   */
  holdReason(): string | null {
    if (!this.isRateLimited()) return null;
    if (this.kind === "bridge") return this.bridge.holdReason();
    return "Claude usage limit reached; waiting for the reset.";
  }

  /**
   * One short reply, from whichever provider is selected.
   *
   * Returns null on failure, exactly as the direct path always has, so auto
   * mode's existing handling of "nothing came back" still applies.
   */
  async generateComment(prompt: string, systemPrompt?: string): Promise<string | null> {
    // claude.ai's web session has no separate system block, so the stable part
    // is simply prepended there. Only the bridge can hold it fixed and cached.
    if (this.kind === "direct") {
      return this.direct.generateComment(
        systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt,
      );
    }

    const result = await this.bridge.generate({
      requestId: newRequestId(),
      prompt,
      systemPrompt,
    });
    this.recordBridge(prompt, result);

    if (result.ok && result.text) return result.text;

    // A request the bridge held back never reached Claude. Falling through to
    // the other provider would spend a different account to work around a
    // backoff that exists for a reason.
    if (result.skipped === true) return null;

    // Explicit, opt-in, and never silent: the panel says the bridge failed and
    // says that the fallback ran.
    if (this.store.bridgeFallbackToDirect) {
      const fallback = await this.direct.generateComment(
        systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt,
      );
      if (fallback) return fallback;
    }
    return null;
  }

  private recordBridge(prompt: string, result: GenerateResult): void {
    // A request the backoff gate refused cost nothing and reached no model. It
    // is not a request, and counting it as a failure would make the failure
    // rate a measure of how well the backoff works.
    if (result.skipped === true) return;

    this.bridgeStats.requests += 1;
    if (!result.ok) this.bridgeStats.failures += 1;

    // Only claim exactness while every request has actually reported counts.
    if (result.usage?.inputTokens !== null && result.usage?.inputTokens !== undefined) {
      this.bridgeStats.inputTokens += result.usage.inputTokens;
    } else if (result.ok) {
      this.bridgeStats.inputTokens += estimateTokens(prompt);
      this.bridgeStats.exact = false;
    }

    if (result.usage?.outputTokens !== null && result.usage?.outputTokens !== undefined) {
      this.bridgeStats.outputTokens += result.usage.outputTokens;
    } else if (result.ok && result.text) {
      this.bridgeStats.outputTokens += estimateTokens(result.text);
      this.bridgeStats.exact = false;
    }

    if (typeof result.usage?.costUsd === "number") {
      this.bridgeStats.costUsd = (this.bridgeStats.costUsd ?? 0) + result.usage.costUsd;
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
