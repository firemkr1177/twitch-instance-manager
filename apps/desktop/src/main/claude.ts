import { BaseWindow, BrowserWindow, WebContentsView, session } from "electron";
import {
  CLAUDE_PARTITION,
  EMPTY_CLAUDE_USAGE,
  type ClaudeStatus,
  type ClaudeUsage,
} from "../shared/types";

const CLAUDE_ORIGIN = "https://claude.ai";
const CLAUDE_APP_URL = `${CLAUDE_ORIGIN}/new`;

/** claude.ai serves an unsupported-browser page to Electron's default UA. */
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Rough, but consistent: claude.ai's web session never reports real counts. */
const estimateTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));

/** Embeds a value into a page script as a JS string literal. */
function quote(value: string): string {
  return JSON.stringify(value);
}

interface VerifyResult {
  ok: boolean;
  /** HTTP status of /api/organizations, or 0 when the request itself threw. */
  status: number;
  organizationId?: string | null;
  organizationName?: string | null;
  account?: string | null;
  error?: string;
}

interface CompletionLimit {
  type?: string | null;
  remaining?: number | null;
  resetsAt?: number | null;
}

interface CompletionResult {
  ok: boolean;
  text?: string;
  status?: number;
  error?: string;
  limit?: CompletionLimit | null;
}

/**
 * Owns the Claude web session: a login window the user drives, a hidden view
 * pinned to the claude.ai origin, and every call made from inside that view.
 *
 * Requests run as page scripts rather than as `net.fetch` so they carry the
 * page's own cookies, CSRF state and bot-check clearance — the same thing a
 * real tab sends. Nothing here ever sees the user's password.
 */
export class ClaudeManager {
  private view: WebContentsView | null = null;
  private ready: Promise<void> | null = null;
  private loginWindow: BrowserWindow | null = null;
  private loginPoll: NodeJS.Timeout | null = null;
  private organizationId: string | null = null;
  private inFlight: Promise<VerifyResult> | null = null;

  private status: ClaudeStatus = {
    loggedIn: false,
    checking: false,
    account: null,
    organizationName: null,
    error: null,
    verifiedAt: null,
    usage: { ...EMPTY_CLAUDE_USAGE },
  };

  /**
   * @param onChange Called whenever status or usage changes, so the renderer
   *                 can be re-pushed.
   * @param onUsage  Called with the usage block after every change, so it can
   *                 be persisted.
   */
  constructor(
    private readonly window: BaseWindow,
    private readonly onChange: () => void,
    private readonly onUsage: (usage: ClaudeUsage) => void,
  ) {
    session.fromPartition(CLAUDE_PARTITION).setUserAgent(CHROME_UA);
  }

  getStatus(): ClaudeStatus {
    return { ...this.status, usage: { ...this.status.usage } };
  }

  /** Restore counters persisted from a previous run. */
  seedUsage(usage: ClaudeUsage): void {
    this.status.usage = { ...usage };
  }

  resetUsage(): void {
    this.status.usage = { ...EMPTY_CLAUDE_USAGE };
    this.onUsage(this.status.usage);
    this.onChange();
  }

  /** True when claude.ai has said we are over the limit and the reset has not
   *  passed yet. Auto mode uses this to stop hammering a spent account. */
  isRateLimited(): boolean {
    const until = this.status.usage.limitResetsAt;
    return until !== null && until > Date.now();
  }

  // --- Page plumbing -------------------------------------------------------

  private ensureView(): WebContentsView {
    if (this.view) return this.view;

    const view = new WebContentsView({
      webPreferences: {
        session: session.fromPartition(CLAUDE_PARTITION),
        contextIsolation: true,
        nodeIntegration: false,
        // The view is never attached to the window, so Chromium would
        // otherwise throttle its timers and the completion stream would stall.
        backgroundThrottling: false,
      },
    });
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    this.view = view;
    this.ready = this.load(view);
    return view;
  }

  private load(view: WebContentsView): Promise<void> {
    return new Promise((resolve) => {
      const done = () => resolve();
      view.webContents.once("did-finish-load", done);
      view.webContents.once("did-fail-load", done);
      void view.webContents.loadURL(CLAUDE_APP_URL).catch(done);
    });
  }

  /** Run a script on the claude.ai origin, waiting for the first load. */
  private async run<T>(script: string): Promise<T> {
    const view = this.ensureView();
    if (this.ready) await this.ready;
    return (await view.webContents.executeJavaScript(script, true)) as T;
  }

  // --- Verification --------------------------------------------------------

  /**
   * Asks claude.ai who we are. This is the only thing that flips `loggedIn`:
   * the login window closing proves nothing on its own, which is why the old
   * flow appeared to do nothing at all.
   */
  async verify(): Promise<ClaudeStatus> {
    if (this.inFlight) {
      await this.inFlight;
      return this.getStatus();
    }

    this.status.checking = true;
    this.onChange();

    const script = `
      (async () => {
        const json = async (path) => {
          const res = await fetch(path, {
            credentials: 'include',
            headers: { 'accept': 'application/json' },
          });
          return { status: res.status, body: res.ok ? await res.json().catch(() => null) : null };
        };
        try {
          const orgs = await json('/api/organizations');
          if (orgs.status !== 200 || !Array.isArray(orgs.body) || orgs.body.length === 0) {
            return { ok: false, status: orgs.status };
          }
          // Prefer an org that can actually hold a chat: personal accounts have
          // exactly one, work accounts can list several.
          const usable = orgs.body.find((o) => {
            const caps = o && o.capabilities;
            return Array.isArray(caps) && caps.indexOf('chat') !== -1;
          }) || orgs.body[0];

          // /api/account is the live one; /api/bootstrap carries the same
          // record nested under .account and is kept as a fallback.
          let account = null;
          const sources = ['/api/account', '/api/bootstrap'];
          for (let i = 0; i < sources.length && !account; i += 1) {
            try {
              const me = await json(sources[i]);
              if (me.status === 200 && me.body) {
                const a = me.body.account || me.body;
                account = a.email_address || a.email || a.display_name || a.full_name || null;
              }
            } catch (ignored) {}
          }

          return {
            ok: true,
            status: 200,
            organizationId: usable.uuid || null,
            organizationName: usable.name || null,
            account,
          };
        } catch (err) {
          return { ok: false, status: 0, error: String(err && err.message ? err.message : err) };
        }
      })();
    `;

    this.inFlight = this.run<VerifyResult>(script).catch(
      (err: unknown): VerifyResult => ({
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : String(err),
      }),
    );

    const result = await this.inFlight;
    this.inFlight = null;

    this.status.checking = false;
    this.status.loggedIn = result.ok === true;

    if (result.ok) {
      this.organizationId = result.organizationId ?? null;
      this.status.organizationName = result.organizationName ?? null;
      this.status.account = result.account ?? null;
      this.status.verifiedAt = Date.now();
      this.status.error = this.organizationId
        ? null
        : "Signed in, but claude.ai returned no usable organization.";
    } else {
      this.organizationId = null;
      this.status.account = null;
      this.status.organizationName = null;
      this.status.error =
        result.status === 401 || result.status === 403
          ? "Not signed in to claude.ai."
          : result.status === 0
            ? `Could not reach claude.ai${result.error ? ` (${result.error})` : ""}.`
            : `claude.ai returned HTTP ${result.status}.`;
    }

    this.onChange();
    return this.getStatus();
  }

  // --- Login ---------------------------------------------------------------

  /**
   * Opens claude.ai in a real window. Credentials go straight to Anthropic;
   * this app only watches for the session to become valid, then closes the
   * window itself so the user is not left staring at a logged-in tab wondering
   * whether it took.
   */
  async login(): Promise<ClaudeStatus> {
    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      this.loginWindow.focus();
      return this.getStatus();
    }

    const loginWindow = new BrowserWindow({
      width: 900,
      height: 820,
      parent: this.window as unknown as BrowserWindow,
      modal: false,
      title: "Log in to Claude",
      webPreferences: {
        session: session.fromPartition(CLAUDE_PARTITION),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.loginWindow = loginWindow;

    // Whoever was signed in when the window opened. Closing the moment the
    // session looks valid is right for a fresh login, but would slam the window
    // shut on someone who opened it to switch accounts — so hold it open until
    // the account actually changes.
    const previousAccount = this.status.loggedIn ? this.status.account : null;

    await loginWindow.loadURL(CLAUDE_APP_URL);

    // Poll rather than watch navigation: claude.ai finishes login inside the
    // SPA for magic links and Google SSO alike, so there is no one URL to key
    // off of.
    this.loginPoll = setInterval(() => {
      void this.verify().then((status) => {
        if (!status.loggedIn) return;
        if (previousAccount !== null && status.account === previousAccount) return;
        if (this.loginWindow && !this.loginWindow.isDestroyed()) this.loginWindow.close();
      });
    }, 2000);

    return new Promise((resolve) => {
      loginWindow.on("closed", () => {
        if (this.loginPoll) {
          clearInterval(this.loginPoll);
          this.loginPoll = null;
        }
        this.loginWindow = null;
        // The hidden view still holds the pre-login page, so reload it before
        // anything tries to use the new cookies.
        void this.reloadView()
          .then(() => this.verify())
          .then(resolve);
      });
    });
  }

  /** Drop the Claude session entirely. */
  async logout(): Promise<ClaudeStatus> {
    await session.fromPartition(CLAUDE_PARTITION).clearStorageData();
    this.organizationId = null;
    this.status.loggedIn = false;
    this.status.account = null;
    this.status.organizationName = null;
    this.status.verifiedAt = null;
    this.status.error = null;
    await this.reloadView();
    this.onChange();
    return this.getStatus();
  }

  private async reloadView(): Promise<void> {
    if (!this.view) return;
    this.ready = this.load(this.view);
    await this.ready;
  }

  // --- Completions ---------------------------------------------------------

  /**
   * One prompt in, one short reply out. Uses claude.ai's own chat endpoint from
   * inside the logged-in page, and falls back to driving the composer in the
   * DOM if that endpoint moves.
   */
  async generateComment(prompt: string): Promise<string | null> {
    if (!this.status.loggedIn || !this.organizationId) {
      const status = await this.verify();
      if (!status.loggedIn || !this.organizationId) return null;
    }

    if (this.isRateLimited()) {
      this.status.error = "Claude usage limit reached; waiting for it to reset.";
      this.onChange();
      return null;
    }

    let result = await this.completeViaApi(prompt);
    if (!result.ok) result = await this.completeViaDom(prompt);

    const text = (result.text ?? "").trim();

    this.status.usage.requests += 1;
    this.status.usage.estimatedInputTokens += estimateTokens(prompt);

    if (result.limit) {
      this.status.usage.limitState = result.limit.type ?? null;
      this.status.usage.limitRemaining =
        typeof result.limit.remaining === "number" ? result.limit.remaining : null;
      this.status.usage.limitResetsAt =
        typeof result.limit.resetsAt === "number" ? result.limit.resetsAt : null;
    }

    if (text) {
      this.status.usage.estimatedOutputTokens += estimateTokens(text);
      this.status.usage.lastUsedAt = Date.now();
      this.status.error = null;
    } else {
      this.status.usage.failures += 1;
      this.status.error = result.error ?? "Claude returned nothing.";
      if (result.status === 401 || result.status === 403) {
        this.status.loggedIn = false;
        this.status.error = "Claude session expired — log in again.";
      }
    }

    this.onUsage(this.status.usage);
    this.onChange();
    return text || null;
  }

  private async completeViaApi(prompt: string): Promise<CompletionResult> {
    const org = this.organizationId;
    if (!org) return { ok: false, error: "No Claude organization." };

    const script = `
      (async () => {
        const org = ${quote(org)};
        const prompt = ${quote(prompt)};
        const headers = {
          'content-type': 'application/json',
          'accept': 'text/event-stream, application/json',
          'anthropic-client-platform': 'web_claude_ai',
        };
        try {
          const convo = await fetch('/api/organizations/' + org + '/chat_conversations', {
            method: 'POST',
            credentials: 'include',
            headers: headers,
            body: JSON.stringify({ uuid: crypto.randomUUID(), name: '' }),
          });
          if (!convo.ok) {
            return { ok: false, status: convo.status, error: 'create conversation HTTP ' + convo.status };
          }
          const created = await convo.json();
          const convoId = created && (created.uuid || created.id);
          if (!convoId) return { ok: false, status: convo.status, error: 'no conversation id returned' };

          const res = await fetch(
            '/api/organizations/' + org + '/chat_conversations/' + convoId + '/completion',
            {
              method: 'POST',
              credentials: 'include',
              headers: headers,
              body: JSON.stringify({
                prompt: prompt,
                parent_message_uuid: '00000000-0000-4000-8000-000000000000',
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                locale: 'en-US',
                attachments: [],
                files: [],
                sync_sources: [],
                rendering_mode: 'messages',
                personalized_styles: [],
              }),
            },
          );
          if (!res.ok) return { ok: false, status: res.status, error: 'completion HTTP ' + res.status };

          const raw = await res.text();
          let text = '';
          let limit = null;
          const lines = raw.split(String.fromCharCode(10));
          for (let i = 0; i < lines.length; i += 1) {
            const trimmed = lines[i].trim();
            if (trimmed.indexOf('data:') !== 0) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let event;
            try { event = JSON.parse(payload); } catch (ignored) { continue; }
            if (typeof event.completion === 'string') {
              text += event.completion;
            } else if (event.type === 'content_block_delta' && event.delta && typeof event.delta.text === 'string') {
              text += event.delta.text;
            }
            const ml = event.message_limit || (event.message && event.message.limit);
            if (ml) {
              limit = {
                type: ml.type || null,
                remaining: typeof ml.remaining === 'number' ? ml.remaining : null,
                resetsAt: ml.resetsAt ? Date.parse(ml.resetsAt) : null,
              };
            }
          }

          // Bin the throwaway conversation so the sidebar does not fill up.
          fetch('/api/organizations/' + org + '/chat_conversations/' + convoId, {
            method: 'DELETE',
            credentials: 'include',
            headers: headers,
          }).catch(function () {});

          if (!text) return { ok: false, status: res.status, error: 'empty completion stream', limit: limit };
          return { ok: true, text: text, limit: limit };
        } catch (err) {
          return { ok: false, status: 0, error: String(err && err.message ? err.message : err) };
        }
      })();
    `;

    try {
      return await this.run<CompletionResult>(script);
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Last resort: type into the real composer and read the reply back. */
  private async completeViaDom(prompt: string): Promise<CompletionResult> {
    const script = `
      (async () => {
        const prompt = ${quote(prompt)};
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const editor = document.querySelector('div[contenteditable="true"]');
        if (!editor) return { ok: false, error: 'Claude composer not found' };

        editor.focus();
        document.execCommand('selectAll', false, undefined);
        document.execCommand('insertText', false, prompt);
        await sleep(300);

        const send =
          document.querySelector('button[aria-label="Send message"]') ||
          document.querySelector('button[aria-label="Send Message"]') ||
          document.querySelector('button[data-testid="send-button"]');
        if (!send || send.disabled) return { ok: false, error: 'Claude send button unavailable' };
        send.click();

        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
          await sleep(750);
          const stopping =
            document.querySelector('button[aria-label*="Stop"]') ||
            document.querySelector('button[data-testid="stop-button"]');
          if (stopping) continue;
          const replies = document.querySelectorAll('.font-claude-message, [data-testid="assistant-message"]');
          const last = replies[replies.length - 1];
          const text = last && last.textContent ? last.textContent.trim() : '';
          if (text) return { ok: true, text: text };
        }
        return { ok: false, error: 'timed out waiting for Claude' };
      })();
    `;

    try {
      return await this.run<CompletionResult>(script);
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }

  destroy(): void {
    if (this.loginPoll) {
      clearInterval(this.loginPoll);
      this.loginPoll = null;
    }
    if (this.loginWindow && !this.loginWindow.isDestroyed()) this.loginWindow.close();
    this.loginWindow = null;
    this.view?.webContents.close();
    this.view = null;
    this.ready = null;
  }
}
