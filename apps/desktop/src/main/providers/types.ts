/**
 * The seam between the chatter and whatever produces text for it.
 *
 * Everything above this line — the scheduler, the planner, the room, the
 * candidate buffer, the knowledge base — is written against `generate` and
 * knows nothing about where the answer came from. Adding a provider means
 * implementing this interface, not touching the pipeline.
 */

export type ProviderKind = "direct" | "bridge";

export interface GenerateRequest {
  /** Correlates the app's log with the bridge's own. */
  requestId: string;
  prompt: string;
  /** Optional per-provider model override. */
  model?: string;
  /**
   * Stable across requests on purpose.
   *
   * The bridge fixes this at the point it starts its warm Claude process, so
   * every generation reuses the same cached system block and only the compact
   * per-request prompt changes. Sending a different one restarts the worker,
   * so it is a setting, not a per-message field.
   */
  systemPrompt?: string;
  /**
   * Keep the provider's conversation after this turn, so the next request
   * sees this one as context. Providers without a conversation ignore it.
   */
  keepConversation?: boolean;
  /** Clear the provider's conversation before this turn (a session epoch reset). */
  resetBefore?: boolean;
}

export interface ProviderUsage {
  /** Uncached input tokens. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** Input tokens written into the API's prompt cache this call. */
  cacheCreationTokens?: number | null;
  /** Input tokens served from the API's prompt cache rather than re-read. */
  cacheReadTokens?: number | null;
  /**
   * False when the numbers are `chars / 4` guesses rather than counts reported
   * by the provider.
   */
  exact: boolean;
  costUsd?: number | null;
}

export interface GenerateResult {
  ok: boolean;
  text?: string;
  /** Stable machine-readable code, e.g. `not_authenticated`, `timeout`. */
  error?: string;
  /** Sentence a person can act on. Never "Claude error". */
  message?: string;
  latencyMs: number;
  queueDelayMs?: number | null;
  timeToFirstTokenMs?: number | null;
  retryAfterMs?: number | null;
  /** True when the provider refused before spending anything. */
  skipped?: boolean;
  usage?: ProviderUsage;
  /** The provider's conversation id, when it has one. */
  sessionId?: string | null;
  /** How many turns the provider's conversation now holds, 1 = this was the first. */
  turnsInSession?: number | null;
  /** Size of the conversation as the model saw it on this turn, in tokens. */
  contextTokens?: number | null;
}

export interface ClaudeProvider {
  readonly kind: ProviderKind;
  generate(request: GenerateRequest): Promise<GenerateResult>;
  /** True when the provider has said it is out of allowance for now. */
  isRateLimited(): boolean;
}
