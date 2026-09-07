/**
 * The seam between the chatter and whatever produces text for it.
 *
 * Everything above this line — auto mode, personas, the room, deduplication,
 * the knowledge base — is written against `generateComment` and knows nothing
 * about where the answer came from. Adding a provider means implementing this
 * interface, not touching the pipeline.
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
}

export interface ProviderUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  /** Input tokens served from the API's prompt cache rather than re-read. */
  cacheReadTokens?: number | null;
  /**
   * False when the numbers are `chars / 4` guesses rather than counts reported
   * by the provider. The dashboard says which, because a made-up token count
   * that looks authoritative is worse than an honest estimate.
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
  /** How long the request sat behind others before the model saw it. */
  queueDelayMs?: number | null;
  /** Measured from the backend's own stream. Never sent to Twitch. */
  timeToFirstTokenMs?: number | null;
  /** When the provider knows when to come back, in ms from now. */
  retryAfterMs?: number | null;
  /**
   * True when the provider refused before spending anything — a request held
   * back by backoff, not a failed generation. Counted separately.
   */
  skipped?: boolean;
  usage?: ProviderUsage;
}

export interface ClaudeProvider {
  readonly kind: ProviderKind;
  generate(request: GenerateRequest): Promise<GenerateResult>;
  /** True when the provider has said it is out of allowance for now. */
  isRateLimited(): boolean;
}
