/**
 * Review first: the link to the Chat review page (apps/review, on Vercel).
 *
 * While it is on, auto mode sends each candidate here instead of posting it,
 * and only approved candidates reach the send clock. This module is only the
 * wire: one POST a second that pushes new candidates, withdraws the ones the
 * buffer threw away, and collects decisions. What a decision does to the
 * buffer is the bot's business.
 *
 * The wire format is also defined in apps/review/lib/types.ts. Change both together.
 */

export interface ReviewChatLine {
  author: string;
  text: string;
  who: "streamer" | "viewer" | "ours";
}

export interface ReviewItem {
  id: string;
  login: string;
  text: string;
  act: string;
  replyTo: { author: string; text: string } | null;
  context: ReviewChatLine[];
  title: string | null;
  category: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface ReviewDecision {
  /** The candidate's own id, not the page's. */
  candidateId: string;
  action: "approve" | "reject";
  text: string;
  by: string;
  at: number;
}

interface SyncResponse {
  ver: number;
  decisions: { id: string; action: "approve" | "reject"; text: string; by: string; at: number }[];
  reviewers: string[];
  accepted: string[];
}

const REQUEST_TIMEOUT_MS = 8_000;

export class ReviewLink {
  /**
   * Candidate ids restart at k1 every launch. The tag keeps a fresh session's
   * ids apart from a previous session's that may still be on the page.
   */
  private readonly tag = Math.random().toString(36).slice(2, 8);
  /** Page ids pushed and accepted, not yet decided or withdrawn. */
  private live = new Set<string>();
  private ver = -1;
  private inFlight = false;

  reviewers: string[] = [];
  connected = false;
  lastError: string | null = null;
  lastSyncAt: number | null = null;

  constructor(private readonly config: () => { url: string; key: string }) {}

  /** Whether this candidate is already on the page. */
  has(candidateId: string): boolean {
    return this.live.has(this.pageId(candidateId));
  }

  private pageId(candidateId: string): string {
    return `${this.tag}-${candidateId}`;
  }

  private candidateId(pageId: string): string | null {
    return pageId.startsWith(`${this.tag}-`) ? pageId.slice(this.tag.length + 1) : null;
  }

  /**
   * One round trip. `push` are new candidates (with candidate ids); `keep` is
   * every candidate id still waiting for review, so anything else on the page
   * is withdrawn. Returns the decisions, or null when no call was made or it failed.
   */
  async sync(push: ReviewItem[], keep: Set<string>): Promise<ReviewDecision[] | null> {
    if (this.inFlight) return null;
    const { url, key } = this.config();
    if (!url || !key) return null;
    this.inFlight = true;
    const withdraw = [...this.live].filter((pageId) => {
      const id = this.candidateId(pageId);
      return id === null || !keep.has(id);
    });
    try {
      const res = await fetch(`${url}/api/desktop/sync`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          push: push.map((item) => ({ ...item, id: this.pageId(item.id) })),
          withdraw,
          since: this.ver,
          now: Date.now(),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(res.status === 401 ? "the desktop key is wrong" : body?.error ?? `the review page answered ${res.status}`);
      }
      const data = (await res.json()) as SyncResponse;
      for (const pageId of withdraw) this.live.delete(pageId);
      for (const pageId of data.accepted ?? []) this.live.add(pageId);
      this.ver = data.ver;
      this.reviewers = data.reviewers ?? [];
      this.connected = true;
      this.lastError = null;
      this.lastSyncAt = Date.now();
      const out: ReviewDecision[] = [];
      for (const d of data.decisions ?? []) {
        this.live.delete(d.id);
        const candidateId = this.candidateId(d.id);
        if (candidateId !== null) out.push({ candidateId, action: d.action, text: d.text, by: d.by, at: d.at });
      }
      return out;
    } catch (err) {
      // Withdrawn ids stay in `live`, so the next call withdraws them again.
      this.connected = false;
      this.reviewers = [];
      this.lastError = err instanceof Error ? (err.name === "TimeoutError" ? "the review page did not answer" : err.message) : String(err);
      return null;
    } finally {
      this.inFlight = false;
    }
  }

  /** Takes everything off the page. Used when auto mode or Review first stops. */
  async withdrawAll(): Promise<void> {
    // A sync already in the air would skip this one; wait it out briefly.
    for (let i = 0; i < 20 && this.inFlight; i += 1) await new Promise((r) => setTimeout(r, 100));
    if (this.live.size > 0) await this.sync([], new Set());
  }
}
