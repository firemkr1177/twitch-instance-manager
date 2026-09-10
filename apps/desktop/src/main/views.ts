import {
  BaseWindow,
  WebContentsView,
  clipboard,
  session,
  type Rectangle,
  type Session,
} from "electron";
import { LAYOUT, VIEWER_PARTITION, partitionFor } from "../shared/types";

/**
 * Electron's default user agent advertises "Electron/x.y". Twitch serves an
 * unsupported-browser page to it. This is the same Chromium underneath, so we
 * present it as the Chrome build it actually is.
 */
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function chatUrl(channel: string): string {
  return `https://www.twitch.tv/popout/${encodeURIComponent(channel)}/chat?popout=`;
}

export function streamUrl(channel: string): string {
  return `https://player.twitch.tv/?channel=${encodeURIComponent(channel)}&parent=localhost&muted=false`;
}

function configure(target: Session): Session {
  target.setUserAgent(CHROME_UA);
  return target;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One shape for anything read out of the composer or out of chat, so a
 * comparison is between the words and not between the whitespace and the
 * zero-width characters Slate leaves around them.
 */
function normaliseComposer(text: string): string {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Serialises the part of a send that touches shared state.
 *
 * The composer is per account, but the clipboard, the visible pane and the
 * keyboard are one each for the whole process, so two overlapping sends used to
 * interleave through all three: the second overwrote the first's text
 * mid-paste, and because `selectAll()`/`delete()` silently do nothing once
 * focus has moved, the paste appended instead of replacing. The result was one
 * account posting the tail of its own message glued to the whole of another
 * account's — which is exactly what "no wifi tuffaly pics or it didnt happen"
 * is.
 *
 * Only filling and submitting take the lock. Waiting for Twitch to echo the
 * message back is a read, and it used to be held under the same lock, which is
 * why one slow send froze every other account for the length of it.
 */
let sendQueue: Promise<unknown> = Promise.resolve();

function withSend<T>(work: () => Promise<T>): Promise<T> {
  const run = sendQueue.then(work, work);
  // Keep the chain alive even if this link rejects.
  sendQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * How long a send waits for a chat page that is still mounting its composer.
 * Twitch's popout takes seconds to render the box on a cold view, and giving up
 * on the first frame that had no box is why fresh slots never spoke.
 */
const COMPOSER_WAIT_MS = 8000;

/** How long the composer gets to empty after the message has been submitted. */
const SUBMIT_WAIT_MS = 2600;

/**
 * A chat page that has gone this long without ever showing a working composer
 * is treated as dead rather than slow, and reloaded.
 */
const COMPOSER_STALE_MS = 90_000;

/** No more than one dead-page reload per chat view in this window. */
const COMPOSER_RELOAD_GAP_MS = 60_000;

/**
 * The same limit for a reload that recovers a composer no command would empty.
 * Much shorter: this one is not a guess about a page's health, it is the only
 * way left to stop the next message being posted with this one's text in front
 * of it.
 */
const COMPOSER_RECOVERY_GAP_MS = 5_000;

/** The message is in Twitch's hands, or it never left ours. */
type StagedSend =
  | { ok: false; reason: string }
  /** `settled` means Twitch already proved it took the message. */
  | { ok: true; settled: boolean; view: WebContentsView; foreground: boolean };

export interface Bounds {
  width: number;
  height: number;
}

/** Why a message did or did not reach Twitch, so auto mode can say so. */
export interface SendResult {
  sent: boolean;
  reason?: string;
  /**
   * Whether the posting account's chat was brought to the front. False when
   * the app's own window had the keyboard — the settings panel, say — and the
   * pane was left where the operator had it.
   */
  shown?: boolean;
}

/** Whether a slot could post right now, checked before spending a request. */
export interface SendGate {
  ready: boolean;
  reason?: string;
  /** Seconds of slow-mode cooldown left, when that is the reason. */
  cooldownSeconds?: number;
}

/**
 * One scraped chat line. `identity: "twitch"` means the id, timestamp and
 * login came from Twitch's own message record; `"dom"` means only the display
 * name and text could be read, and the room keys the line by those.
 */
export interface ChatRow {
  identity: "twitch" | "dom";
  id?: string;
  /** Twitch's server timestamp, epoch ms. */
  at?: number;
  author: string;
  login?: string;
  userId?: string;
  text: string;
  isBroadcaster?: boolean;
  isHistorical?: boolean;
  deleted?: boolean;
  replyToId?: string;
  emotes?: string[];
}

export function streamBounds({ width, height }: Bounds): Rectangle {
  return {
    x: 0,
    y: LAYOUT.headerHeight,
    width: Math.max(0, width - LAYOUT.railWidth),
    height: Math.max(0, height - LAYOUT.headerHeight),
  };
}

export function chatBounds({ width, height }: Bounds): Rectangle {
  const top = LAYOUT.headerHeight + LAYOUT.switcherHeight;
  return {
    x: Math.max(0, width - LAYOUT.railWidth),
    y: top,
    width: LAYOUT.railWidth,
    height: Math.max(0, height - top),
  };
}

/**
 * Owns one stream view plus one chat view per configured slot. Every chat view
 * stays alive and loaded; switching only changes which one is attached to the
 * window, so no page ever reloads and the switch is instant.
 */
export class ViewManager {
  private readonly chats = new Map<number, WebContentsView>();
  private stream: WebContentsView | null = null;
  /** The session the stream player is loaded in, so a change can rebuild it. */
  private streamPartitionInUse: string | null = null;
  private attached: number | null = null;
  /** When each slot last showed a working composer, so a dead view is spotted. */
  private readonly composerSeenAt = new Map<number, number>();
  /** When each slot's chat was last reloaded for being dead. */
  private readonly composerReloadAt = new Map<number, number>();

  constructor(
    private readonly window: BaseWindow,
    private readonly onKey: (code: string) => boolean,
    /** Told whenever a send puts a different account's chat on screen. */
    private readonly onSlotShown: (slot: number) => void = () => {},
    /** True while the app's own window has the keyboard, e.g. the settings panel. */
    private readonly appHasFocus: () => boolean = () => false,
  ) {}

  private bindKeys(view: WebContentsView): void {
    // Twitch's own chat box has focus while typing, so the renderer never sees
    // these. Intercepting at the webContents level is the only way to catch
    // them without a system-wide global shortcut.
    view.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || !input.alt || input.control || input.meta) return;
      if (this.onKey(input.code)) event.preventDefault();
    });
  }

  /** Which session the stream player is currently loaded in. */
  streamPartition(): string | null {
    return this.streamPartitionInUse;
  }

  /**
   * The stream player, loaded in the session given.
   *
   * The player enforces Twitch's mature-content gate against whatever session
   * it is loaded in, and a fresh anonymous partition is never signed in — so
   * the preview sat on "You must log in or create an account to continue"
   * while every account beside it was signed in. Loading it in a signed-in
   * slot's partition is what one Twitch login in two tabs already is.
   */
  ensureStream(channel: string, partition: string = VIEWER_PARTITION): WebContentsView {
    if (this.stream && this.streamPartitionInUse === partition) return this.stream;
    // A partition cannot be changed after construction, so a different session
    // means a new view.
    if (this.stream) {
      this.window.contentView.removeChildView(this.stream);
      this.stream.webContents.close();
      this.stream = null;
    }

    const view = new WebContentsView({
      webPreferences: { session: configure(session.fromPartition(partition)) },
    });
    this.stream = view;
    this.streamPartitionInUse = partition;
    this.bindKeys(view);
    this.window.contentView.addChildView(view);
    view.setBounds(streamBounds(this.window.getContentBounds()));
    void view.webContents.loadURL(streamUrl(channel));
    return view;
  }

  ensureChat(slot: number, channel: string): WebContentsView {
    const existing = this.chats.get(slot);
    if (existing) return existing;

    const view = new WebContentsView({
      webPreferences: { session: configure(session.fromPartition(partitionFor(slot))) },
    });
    this.chats.set(slot, view);
    // A view that has only just been created is slow, not dead: the grace
    // period starts now so the staleness check does not reload it mid-load.
    this.composerSeenAt.set(slot, Date.now());
    this.bindKeys(view);
    void view.webContents.loadURL(chatUrl(channel));
    return view;
  }

  /** Attach the selected chat and detach the previous one. Detaching does not
   *  destroy the webContents, so its scrollback and login survive. */
  select(slot: number): void {
    if (this.attached === slot) return;

    const previous = this.attached !== null ? this.chats.get(this.attached) : undefined;
    if (previous) this.window.contentView.removeChildView(previous);

    const next = this.chats.get(slot);
    if (!next) {
      this.attached = null;
      return;
    }

    this.window.contentView.addChildView(next);
    next.setBounds(chatBounds(this.window.getContentBounds()));
    next.webContents.focus();
    this.attached = slot;
  }

  remove(slot: number): void {
    const view = this.chats.get(slot);
    if (!view) return;
    if (this.attached === slot) {
      this.window.contentView.removeChildView(view);
      this.attached = null;
    }
    view.webContents.close();
    this.chats.delete(slot);
    this.composerSeenAt.delete(slot);
    this.composerReloadAt.delete(slot);
  }

  has(slot: number): boolean {
    return this.chats.has(slot);
  }

  /** The chat view for a slot, for callers that need to drive the page itself. */
  chatView(slot: number): WebContentsView | undefined {
    return this.chats.get(slot);
  }

  /**
   * Reloads a slot's chat page. The only composer guaranteed to be empty is a
   * fresh one, and after a send-integrity error nothing else is trusted.
   */
  resetComposer(slot: number): void {
    const view = this.chats.get(slot);
    if (!view || view.webContents.isDestroyed()) return;
    const now = Date.now();
    this.composerReloadAt.set(slot, now);
    this.composerSeenAt.set(slot, now);
    view.webContents.reload();
  }

  /** Hand keyboard focus back to the visible chat, e.g. after closing a dialog. */
  focusSelected(): void {
    if (this.attached === null) return;
    this.chats.get(this.attached)?.webContents.focus();
  }

  reloadAll(channel: string): void {
    if (this.stream) void this.stream.webContents.loadURL(streamUrl(channel));
    const now = Date.now();
    for (const [slot, view] of this.chats) {
      // A page that has just been told to navigate is loading, not dead.
      this.composerSeenAt.set(slot, now);
      void view.webContents.loadURL(chatUrl(channel));
    }
  }

  layout(): void {
    const bounds = this.window.getContentBounds();
    this.stream?.setBounds(streamBounds(bounds));
    if (this.attached !== null) {
      this.chats.get(this.attached)?.setBounds(chatBounds(bounds));
    }
  }

  /**
   * Whether this slot could post right now.
   *
   * Twitch mounts the composer some seconds after the chat document loads, and
   * a popout that has only just been created has no composer at all for longer
   * than any single poll. Looking once and calling a missing box "not loaded"
   * turned every one of those moments into a skipped turn, so the box is
   * waited for inside a budget instead. A cooldown, a sign-out or a disabled
   * box are answers rather than absences and come back at once.
   */
  async sendGate(slot: number, waitMs = 0): Promise<SendGate> {
    const view = this.chats.get(slot);
    if (!view) return { ready: false, reason: "no chat view for this slot" };

    const deadline = Date.now() + Math.max(0, waitMs);
    let last = await this.probeGate(view);
    while (!last.ready && last.retryable && Date.now() < deadline) {
      await delay(300);
      last = await this.probeGate(view);
    }
    if (last.ready) {
      this.composerSeenAt.set(slot, Date.now());
      return { ready: true };
    }
    return { ready: false, reason: last.reason, cooldownSeconds: last.cooldownSeconds };
  }

  /**
   * A chat page can die quietly: a Twitch error page, a session that dropped, a
   * renderer that never finished mounting. Waiting the full budget on one of
   * those every turn is the slowest possible way to do nothing, so a view that
   * has not shown a composer for a while gets reloaded — at most once a minute,
   * because a reload costs the scrollback the room reads from.
   */
  private maybeReloadStuckChat(slot: number): void {
    const view = this.chats.get(slot);
    if (!view || view.webContents.isDestroyed()) return;
    const now = Date.now();
    if (now - (this.composerSeenAt.get(slot) ?? 0) < COMPOSER_STALE_MS) return;
    if (now - (this.composerReloadAt.get(slot) ?? 0) < COMPOSER_RELOAD_GAP_MS) return;
    this.composerReloadAt.set(slot, now);
    view.webContents.reload();
  }

  /**
   * One look at the composer. `retryable` separates "the page has not put the
   * box on screen yet", which is worth waiting out, from Twitch refusing to
   * take a message, which is not.
   */
  private async probeGate(view: WebContentsView): Promise<SendGate & { retryable?: boolean }> {
    const script = `
      (function () {
        const area = document.querySelector('.chat-input');
        const areaText = area ? area.innerText.replace(/\\s+/g, ' ') : '';
        const cooldown = areaText.match(/You can chat in (\\d+)\\s*s/i);
        if (cooldown) return { ready: false, cooldown: Number(cooldown[1]) };

        if (document.body.innerText.indexOf('Log in') !== -1 &&
            !document.querySelector('div[data-a-target="chat-input"]')) {
          return { ready: false, signedOut: true };
        }

        const editor = document.querySelector('div[data-a-target="chat-input"]');
        if (!editor) return { ready: false, missing: true };
        if (editor.getAttribute('contenteditable') === 'false') {
          return { ready: false, disabled: true, note: areaText.slice(0, 80) };
        }
        return { ready: true };
      })();
    `;

    try {
      const result = (await view.webContents.executeJavaScript(script)) as {
        ready: boolean;
        cooldown?: number;
        signedOut?: boolean;
        missing?: boolean;
        disabled?: boolean;
      };
      if (result.ready) return { ready: true };
      if (typeof result.cooldown === "number") {
        return { ready: false, reason: `slow mode — ${result.cooldown}s left`, cooldownSeconds: result.cooldown };
      }
      // A chat page that is still loading renders the login prompt too, so a
      // sign-out is only believed once waiting has stopped changing it.
      if (result.signedOut) {
        return { ready: false, reason: "this account is signed out of Twitch", retryable: true };
      }
      if (result.disabled) return { ready: false, reason: "Twitch has the chat box disabled" };
      return { ready: false, reason: "chat box not loaded yet", retryable: true };
    } catch (err) {
      // executeJavaScript throws while the view is navigating: not an answer.
      return { ready: false, reason: err instanceof Error ? err.message : String(err), retryable: true };
    }
  }

  /**
   * Puts a message into a slot's chat box and sends it, reporting whether
   * Twitch actually took it.
   *
   * Two phases. Filling and submitting hold a process-wide lock, because the
   * clipboard, the visible pane and the keyboard are shared and two overlapping
   * sends used to interleave through all three. Confirming only reads chat, so
   * it runs unlocked and the next account starts its own send while this one
   * watches for its line to appear — holding the lock across that wait is what
   * stalled the whole fleet for seconds at a time.
   */
  async injectMessage(
    slot: number,
    message: string,
    options: { gateWaitMs?: number } = {},
  ): Promise<SendResult> {
    // Waiting for a page to mount its composer is a read, and it happens
    // before the lock: a slot whose chat is still loading must not hold every
    // other account up while it finishes. This is also the wait that used not
    // to exist at all — the box was asked for once, and a page one second from
    // ready was written off as an account that could not talk.
    //
    // The dispatcher passes a short budget: it already knows from its own
    // availability probes whether this slot is ready, so a long wait here
    // would only hold the room's cadence hostage to one slow page.
    const ready = await this.sendGate(slot, options.gateWaitMs ?? COMPOSER_WAIT_MS);
    if (!ready.ready) {
      this.maybeReloadStuckChat(slot);
      return { sent: false, reason: ready.reason ?? "chat box unavailable" };
    }

    const staged = await withSend(() => this.fillAndSubmit(slot, message));
    if (!staged.ok) return { sent: false, reason: staged.reason };
    if (staged.settled) return { sent: true, shown: staged.foreground };

    const landed = await this.confirmLanded(staged.view, message);
    return landed.ok
      ? { sent: true, shown: staged.foreground }
      : { sent: false, reason: landed.reason };
  }

  /**
   * Everything up to Twitch having taken the message off our hands.
   *
   * The order is the fix for two accounts' words arriving as one message: the
   * box is proven empty, then filled, then read back one last time, and only a
   * box holding exactly this message is ever submitted. A turn that fails at
   * any of those steps leaves the box empty and the visible account unchanged,
   * so nothing it typed can become the next account's prefix.
   */
  private async fillAndSubmit(slot: number, message: string): Promise<StagedSend> {
    const view = this.chats.get(slot);
    if (!view) return { ok: false, reason: "no chat view for this slot" };

    // Asked again with no wait: the box was ready before this send joined the
    // queue, and a cooldown or a timeout can have arrived while it waited.
    const gate = await this.sendGate(slot);
    if (!gate.ready) return { ok: false, reason: gate.reason ?? "chat box unavailable" };

    // The account comes forward before its message is written, not after.
    //
    // Slate ignores input aimed at an editor the browser does not consider
    // focused, and a chat view that is not attached to the window cannot be
    // focused at all. Filling first and showing second reads better — a turn
    // that failed would never have moved the pane — but it meant every account
    // except the one already on screen was typed into while unfocused, and
    // two thirds of all messages came back as "the chat box would not take the
    // text". Showing an account that then fails to send is the cheaper problem,
    // and the read-back below is what actually keeps its words out of the next
    // account's message.
    const foreground = !this.appHasFocus();
    await this.bringToFront(slot);

    // Best effort, and deliberately not fatal on its own. Every route that
    // reaches the editor's own model — selectAll, execCommand, a selection over
    // its contents — can silently do nothing depending on where the page has
    // put the caret, so "the box cleared" is not something to build on. What
    // the safety rests on instead is the fill below replacing rather than
    // appending, and the read-back before submitting.
    await this.emptyComposer(view);

    const filled = await this.fillComposer(view, message);
    if (!filled.ok) {
      // The box cannot be made to hold this message and nothing else. Leaving
      // it as it is would make its contents the next turn's prefix, and a
      // reload is the one thing that empties a composer no command will.
      await this.recoverComposer(slot, view);
      return { ok: false, reason: filled.reason };
    }

    // Read once more between filling the box and submitting it: filling yields
    // to the page several times over, and nothing may be sent that is not this
    // message.
    const staged = await this.readComposer(view);
    if (staged.text === null || normaliseComposer(staged.text) !== normaliseComposer(message)) {
      const held = staged.text === null ? "nothing" : `"${normaliseComposer(staged.text).slice(0, 60)}"`;
      await this.recoverComposer(slot, view);
      return { ok: false, reason: `the chat box held ${held} when the message was about to be sent` };
    }

    const outcome = await this.submit(view, foreground);
    if (outcome === "cooldown") return { ok: true, settled: true, view, foreground };
    if (outcome === "left") return { ok: true, settled: false, view, foreground };
    await this.recoverComposer(slot, view);
    return { ok: false, reason: "the box took the text and nothing sent it" };
  }

  /**
   * Gets a slot back to an empty composer after a send that went wrong.
   *
   * Clearing is tried first and usually works. When it does not, the page is
   * reloaded: a fresh chat document is the only composer guaranteed to be
   * empty, and an account that keeps its last failed message in the box is one
   * merged line away from being obvious. The scrollback a reload costs is
   * already held in the room, so it is only the cheaper thing to lose.
   */
  private async recoverComposer(slot: number, view: WebContentsView): Promise<void> {
    if (await this.emptyComposer(view)) return;
    const now = Date.now();
    if (now - (this.composerReloadAt.get(slot) ?? 0) < COMPOSER_RECOVERY_GAP_MS) return;
    if (view.webContents.isDestroyed()) return;
    this.composerReloadAt.set(slot, now);
    // The fresh page has no composer for a moment; the next send waits for it
    // rather than reading the gap as an account that cannot talk.
    this.composerSeenAt.set(slot, now);
    view.webContents.reload();
  }

  /**
   * Hands the message to Slate's own send handler and waits for the editor to
   * empty, which is the proof the handler ran. The panel around it is not: the
   * "Send a message" placeholder stays in the DOM behind the text, so a
   * composer still holding an unsent message reads as empty from outside.
   */
  private async submit(view: WebContentsView, foreground: boolean): Promise<"cooldown" | "left" | "stuck"> {
    await this.clickSend(view);

    const startedAt = Date.now();
    let nudges = 0;
    while (Date.now() - startedAt < SUBMIT_WAIT_MS) {
      await delay(180);
      const state = await this.readComposer(view);
      // A cooldown appearing means the message went through and slow mode is
      // now counting down from it.
      if (/You can chat in \d+\s*s/i.test(state.notice)) return "cooldown";
      if (state.text !== null && normaliseComposer(state.text) === "") return "left";

      const elapsed = Date.now() - startedAt;
      // Some accounts get a composer with no send button at all. Enter is what
      // a person would press, and React reads a dispatched key event the same
      // way it reads a real one.
      if (nudges === 0 && elapsed > 600) {
        nudges = 1;
        await this.pressEnter(view);
      } else if (nudges === 1 && elapsed > 1400) {
        nudges = 2;
        if (foreground) {
          // A real key event goes to whichever view is on screen, so it is only
          // worth sending when this slot is the one showing.
          view.webContents.focus();
          view.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
          view.webContents.sendInputEvent({ type: "char", keyCode: "Enter" });
          view.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
        }
        await this.clickSend(view);
      }
    }
    return "stuck";
  }

  /**
   * Puts a slot's chat on screen and leaves it there.
   *
   * It is not put back afterwards on purpose: the pane following the account
   * that is talking is the point, and it is what someone switching accounts by
   * hand would leave behind.
   */
  private async bringToFront(slot: number): Promise<WebContentsView | null> {
    const view = this.chats.get(slot);
    if (!view) return null;
    const already = this.attached === slot;
    this.select(slot);
    view.webContents.focus();
    if (!already) this.onSlotShown(slot);
    await delay(already ? 40 : 160);
    return view;
  }

  /**
   * Focuses the composer and says whether it worked.
   *
   * Slate moves focus onto a child text node as soon as the editor has
   * content, so a descendant counts: requiring an exact match made a working
   * composer look unusable on every turn after the first.
   */
  private async focusComposer(view: WebContentsView): Promise<boolean> {
    return (await view.webContents
      .executeJavaScript(
        `(() => {
          const editor = document.querySelector('div[data-a-target="chat-input"]');
          if (!editor) return false;
          editor.focus();
          const active = document.activeElement;
          return active === editor || editor.contains(active);
        })();`,
      )
      .catch(() => false)) === true;
  }

  /**
   * Selects everything the composer holds, so the next insert writes over it
   * instead of joining it.
   *
   * Both routes are tried because either can come back with nothing selected
   * depending on where the page last left the caret: `selectAll` is the
   * browser's own command and knows about editable hosts, while a range over
   * the editor's contents works when the command does not.
   */
  private async selectComposerContents(view: WebContentsView): Promise<void> {
    // Only when there is something to replace. `selectAll` on an empty composer
    // can reach past it to the document, and an insert against that selection
    // would write over the page rather than into the box.
    const state = await this.readComposer(view);
    if (state.text === null || normaliseComposer(state.text) === "") return;

    view.webContents.selectAll();
    await view.webContents
      .executeJavaScript(
        `(() => {
          const editor = document.querySelector('div[data-a-target="chat-input"]');
          if (!editor) return false;
          const selection = window.getSelection();
          if (selection && String(selection) !== '') return true;
          const range = document.createRange();
          range.selectNodeContents(editor);
          if (selection) {
            selection.removeAllRanges();
            selection.addRange(range);
          }
          return true;
        })();`,
      )
      .catch(() => false);
  }

  /**
   * Empties the composer and proves it, rather than firing two editing
   * commands and assuming.
   *
   * `selectAll`/`delete` act on whatever the page has focused and silently do
   * nothing once focus has moved — which is precisely the case where there is
   * leftover text to remove. Returning false is a real answer: the caller gives
   * the turn up rather than typing on top of someone else's sentence.
   */
  private async emptyComposer(view: WebContentsView): Promise<boolean> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const state = await this.readComposer(view);
      if (state.text === null) return false;
      if (normaliseComposer(state.text) === "") return true;

      await this.focusComposer(view);
      if (attempt < 2) {
        view.webContents.selectAll();
        view.webContents.delete();
      } else {
        // Slate keeps its text in React state and listens for beforeinput, so
        // the page's own editing commands reach its model where a DOM write
        // would leave the characters on screen and the model untouched.
        await view.webContents
          .executeJavaScript(
            `(() => {
              const editor = document.querySelector('div[data-a-target="chat-input"]');
              if (!editor) return false;
              editor.focus();
              const range = document.createRange();
              range.selectNodeContents(editor);
              const selection = window.getSelection();
              selection.removeAllRanges();
              selection.addRange(range);
              document.execCommand('delete', false, undefined);
              return true;
            })();`,
          )
          .catch(() => false);
      }
      await delay(140);
    }

    const final = await this.readComposer(view);
    return final.text !== null && normaliseComposer(final.text) === "";
  }

  /**
   * What Slate itself holds, read from the editor element rather than the
   * panel around it.
   *
   * The placeholder lives inside the editor and stays in the DOM once there is
   * text, so it is stripped rather than searched for; emote images contribute
   * their alt text, which is the code a person would have typed.
   */
  private async readComposer(view: WebContentsView): Promise<{ text: string | null; notice: string }> {
    return (await view.webContents
      .executeJavaScript(
        `(() => {
          const editor = document.querySelector('div[data-a-target="chat-input"]');
          let text = null;
          if (editor) {
            const clone = editor.cloneNode(true);
            const junk = clone.querySelectorAll('[data-slate-placeholder], [data-a-target*="placeholder"], .chat-input__placeholder');
            for (let i = 0; i < junk.length; i += 1) junk[i].remove();
            const images = clone.querySelectorAll('img');
            for (let i = 0; i < images.length; i += 1) {
              images[i].replaceWith(document.createTextNode(images[i].alt || ''));
            }
            text = clone.textContent || '';
          }
          const area = document.querySelector('.chat-input');
          return { text: text, notice: area ? area.innerText || '' : '' };
        })();`,
      )
      .catch(() => ({ text: null, notice: "" }))) as { text: string | null; notice: string };
  }

  /**
   * Puts exactly the message into the composer, or says why it could not.
   *
   * Acceptance is the editor's own text matching the message. The old check —
   * the "Send a message" placeholder disappearing from the panel — was wrong in
   * both directions: Twitch keeps the placeholder node behind the text, so a
   * composer that had taken the message still read as untouched ("the chat box
   * would not take the text" on messages that had landed), and an empty one
   * read as filled.
   */
  private async fillComposer(
    view: WebContentsView,
    message: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const target = normaliseComposer(message);
    let held: string | null = null;
    let focused = false;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!(await this.focusComposer(view))) {
        await delay(200);
        if (!(await this.focusComposer(view))) continue;
      }
      focused = true;

      // Select what is there, then write over it, as one operation. Clearing
      // and then inserting is two, and when the clear silently does nothing the
      // insert appends to it — which is how one account's message ended up with
      // another's in front of it. A selection that fails to take costs a wasted
      // attempt here; it can no longer cost a merged message, because the
      // result is compared against the message before anything is sent.
      await this.selectComposerContents(view);

      if (attempt < 2) {
        // insertText reaches Slate through the same input pipeline a keystroke
        // does and needs no clipboard, so it cannot lose a race with another
        // slot's send.
        view.webContents.insertText(message);
        await delay(attempt === 0 ? 240 : 420);
      } else {
        // The clipboard is the fallback and the only global resource on this
        // path. It is written and put back inside one attempt, never across
        // two, and this whole method runs under the send lock.
        const previousClipboard = clipboard.readText();
        clipboard.writeText(message);
        try {
          view.webContents.paste();
          await delay(460);
        } finally {
          clipboard.writeText(previousClipboard);
        }
      }

      const state = await this.readComposer(view);
      held = state.text === null ? null : normaliseComposer(state.text);
      if (held === target) return { ok: true };

      // Try to get back to an empty box before the next attempt. If that fails
      // the next attempt's own select-and-replace is the fallback, and the
      // caller reloads the page when none of them worked.
      await this.emptyComposer(view);
    }

    if (!focused) return { ok: false, reason: "could not focus the chat box" };
    if (held === null) return { ok: false, reason: "the chat box is not on the page" };
    if (held === "") return { ok: false, reason: "the chat box would not take the text" };
    return { ok: false, reason: `the chat box held "${held.slice(0, 60)}" instead of the message` };
  }

  private async clickSend(view: WebContentsView): Promise<boolean> {
    return (await view.webContents
      .executeJavaScript(
        `(() => {
          const button =
            document.querySelector('button[data-a-target="chat-send-button"]') ||
            document.querySelector('button[data-test-selector="chat-send-button"]');
          if (button && !button.disabled) { button.click(); return true; }
          return false;
        })();`,
      )
      .catch(() => false)) as boolean;
  }

  /** What a person presses when there is no send button to click. */
  private async pressEnter(view: WebContentsView): Promise<void> {
    await view.webContents
      .executeJavaScript(
        `(() => {
          const editor = document.querySelector('div[data-a-target="chat-input"]');
          if (!editor) return false;
          editor.focus();
          const options = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
          editor.dispatchEvent(new KeyboardEvent('keydown', options));
          editor.dispatchEvent(new KeyboardEvent('keypress', options));
          editor.dispatchEvent(new KeyboardEvent('keyup', options));
          return true;
        })();`,
      )
      .catch(() => false);
  }

  /**
   * The composer emptying means Slate handed the message over, not that Twitch
   * published it. AutoMod, follower-only and subscriber-only mode, an
   * unverified account, a timeout and a channel ban all empty the box and then
   * drop the message. Chat is asked instead of assumed.
   */
  private async confirmLanded(
    view: WebContentsView,
    message: string,
  ): Promise<{ ok: boolean; reason?: string }> {
    const wanted = normaliseComposer(message).toLowerCase();
    if (wanted === "") return { ok: true };

    // Four looks over three seconds: Twitch echoes a message of its own back
    // almost at once on a good connection, and takes a second or two on a bad
    // one. Only a send that has already failed pays the whole wait, and this
    // runs outside the send lock, so paying it does not hold the fleet up.
    const waits = [300, 600, 900, 1200];
    let lastNotice = "";
    for (const wait of waits) {
      await delay(wait);
      const seen = (await view.webContents
        .executeJavaScript(
          `(() => {
            const wanted = ${JSON.stringify(wanted)};
            let lines = document.querySelectorAll('div[data-a-target="chat-line-message"]');
            if (lines.length === 0) lines = document.querySelectorAll('.chat-line__message');
            let found = false;
            let glued = null;
            const notices = [];
            for (let i = Math.max(0, lines.length - 30); i < lines.length; i += 1) {
              const line = lines[i];
              // Only the message body, walked node by node: the line's own
              // textContent also carries the username, badges and timestamp,
              // which would make every comparison fail. Emote images
              // contribute their alt text, which is the code a person typed.
              const body = line.querySelector('[data-a-target="chat-line-message-body"], .chat-line__message-body, .message');
              let raw = '';
              const walk = function (node) {
                if (node.nodeType === 3) { raw += node.nodeValue || ''; return; }
                if (node.nodeType !== 1) return;
                if (node.tagName === 'IMG') { raw += ' ' + (node.alt || '') + ' '; return; }
                for (let k = 0; k < node.childNodes.length; k += 1) walk(node.childNodes[k]);
              };
              if (body) walk(body);
              else {
                // No body element: the line's own text carries the author too.
                // Strip a leading "name: " so the comparison is against the
                // message alone, which is all the composer ever held.
                raw = (line.textContent || '').replace(/^\\s*[A-Za-z0-9_]{1,25}:\\s+/, '');
              }
              // The backslash is doubled on purpose: this whole script is a
              // template literal, and a single one is eaten before the page
              // ever sees it. The whitespace class used to arrive here as a
              // bare letter s, so every message containing an s was compared
              // against a mangled copy of chat, never matched, and was
              // reported as a send Twitch had quietly swallowed.
              const text = raw.replace(/[\\u200B-\\u200D\\uFEFF]/g, '').replace(/\\s+/g, ' ').trim().toLowerCase();
              // Equality, not containment. A line that *contains* the message
              // with other words glued to it is exactly the corruption this
              // check exists to catch, and containment used to wave it through.
              if (text === wanted) { found = true; break; }
              if (text.indexOf(wanted) !== -1) glued = text;
            }
            // Twitch explains a refusal in its own words, sometimes in the
            // composer and sometimes as a line in chat.
            const area = document.querySelector('.chat-input');
            if (area) notices.push(area.innerText || '');
            const status = document.querySelectorAll(
              '[data-a-target="chat-line-status"], .chat-line__status, [data-test-selector="user-notice-line"], .chat-input__validation-container'
            );
            for (let i = 0; i < status.length; i += 1) notices.push(status[i].textContent || '');
            const body = document.body ? document.body.innerText || '' : '';
            const paused = body.indexOf('Chat Paused') !== -1 || body.indexOf('chat paused') !== -1;
            return { found: found, glued: glued, notice: notices.join(' | '), paused: paused };
          })();`,
        )
        .catch(() => ({ found: false, glued: null, notice: "", paused: false }))) as {
        found: boolean;
        glued: string | null;
        notice: string;
        paused: boolean;
      };

      // A scrolled-up pane stops rendering new lines, so absence there proves
      // nothing about what Twitch published.
      if (seen.found || seen.paused) return { ok: true };
      // The message went out with other text attached to it. That is a real
      // post in the channel and an integrity failure here, never a success.
      if (seen.glued) {
        return { ok: false, reason: `posted text differs from the candidate: "${seen.glued.slice(0, 80)}"` };
      }
      lastNotice = normaliseComposer(seen.notice ?? "");
      const problem = lastNotice.match(
        /[^|.]*(not sent|AutoMod|being checked|follower|subscriber|verified|banned|timed out|too quickly|suspended|blocked|restricted|slow mode)[^|.]*/i,
      );
      if (problem) return { ok: false, reason: problem[0].trim().slice(0, 140) };
    }

    return {
      ok: false,
      reason: "the message left the box but never appeared in chat (AutoMod, follower-only, or a channel restriction)",
    };
  }

  /**
   * Reads recent chat lines with their identity. Sourced from a chat view, not
   * the stream view: the stream view is player.twitch.tv, which has no chat
   * DOM at all, so the previous read always came back empty.
   *
   * Identity comes from the page's own React props, not from the DOM. The
   * chat line element carries only a display name, but the fiber a couple of
   * levels above it holds Twitch's message record: the message id, the
   * server timestamp, the author's login and user id, the badge map and
   * whether the line is scrollback. The DOM walk remains the source of the
   * text (it is what a person sees, emote codes included) and the fallback
   * for identity when the props cannot be reached.
   */
  async readChat(limit = 30): Promise<ChatRow[]> {
    const view = this.readableChat();
    if (!view) return [];

    const script = `
      (function () {
        const limit = ${Math.max(1, Math.floor(limit))};
        const pick = function (root, selectors) {
          for (let i = 0; i < selectors.length; i += 1) {
            const found = root.querySelector(selectors[i]);
            if (found && found.textContent) return found.textContent.trim();
          }
          return '';
        };
        // Twitch's message record, from the React fiber above the line.
        const record = function (element) {
          let key = null;
          const keys = Object.keys(element);
          for (let i = 0; i < keys.length; i += 1) {
            if (keys[i].indexOf('__reactFiber$') === 0) { key = keys[i]; break; }
          }
          if (!key) return null;
          let fiber = element[key];
          for (let depth = 0; fiber && depth < 12; depth += 1) {
            const props = fiber.memoizedProps;
            if (props && props.message && typeof props.message.id === 'string') return props.message;
            fiber = fiber.return;
          }
          return null;
        };

        let lines = document.querySelectorAll('div[data-a-target="chat-line-message"]');
        if (lines.length === 0) lines = document.querySelectorAll('.chat-line__message');
        if (lines.length === 0) lines = document.querySelectorAll('[data-test-selector="chat-line-message"]');

        const out = [];
        const start = Math.max(0, lines.length - limit);
        for (let i = start; i < lines.length; i += 1) {
          const line = lines[i];
          const author = pick(line, [
            '[data-a-target="chat-message-username"]',
            '.chat-author__display-name',
            '.chat-line__username',
          ]);
          // Walk the message body rather than collecting text-fragment
          // nodes. A fragment list drops everything that is not plain text —
          // @mentions render as their own element, so "firemkr too tired to
          // talk" arrived as "too tired to talk" and the model never saw who a
          // message was about. Emote images contribute their alt text, which is
          // the emote's name, for the same reason.
          const body = line.querySelector(
            '[data-a-target="chat-line-message-body"], .chat-line__message-body, .message',
          );
          let text = '';
          // Emote images are recorded separately as well as contributing
          // their alt text: only a code that has actually rendered as an
          // image in this channel is ever a candidate for our own messages.
          const emotes = [];
          const walk = function (node) {
            if (node.nodeType === 3) { text += node.nodeValue || ''; return; }
            if (node.nodeType !== 1) return;
            if (node.tagName === 'IMG') {
              const alt = node.alt || '';
              text += ' ' + alt + ' ';
              const cls = String(node.className || '');
              const src = String(node.getAttribute('src') || '');
              if (alt && (cls.indexOf('chat-image') !== -1 || cls.indexOf('emote') !== -1 || src.indexOf('/emoticons/') !== -1)) {
                emotes.push(alt.trim());
              }
              return;
            }
            for (let k = 0; k < node.childNodes.length; k += 1) walk(node.childNodes[k]);
          };
          if (body) {
            walk(body);
          } else {
            const parts = line.querySelectorAll(
              '[data-a-target="chat-message-text"], .text-fragment, .mention-fragment',
            );
            for (let j = 0; j < parts.length; j += 1) text += (parts[j].textContent || '') + ' ';
          }
          // Emote-only messages come back as runs of whitespace between image
          // nodes, which would otherwise fill the prompt with blank lines.
          text = text.replace(/\\s+/g, ' ').trim();

          // Read from the badge rather than only from the channel name, so the
          // streamer is still recognised when the app is pointed at a channel
          // whose login differs from the display name it renders.
          const badges = line.querySelectorAll('img.chat-badge, .chat-badge img, [data-a-target="chat-badge"] img');
          let isBroadcaster = false;
          for (let b = 0; b < badges.length; b += 1) {
            const alt = (badges[b].getAttribute('alt') || '').toLowerCase();
            if (alt.indexOf('broadcaster') !== -1) isBroadcaster = true;
          }

          if (!author || !text) continue;
          const row = { author: author, text: text, isBroadcaster: isBroadcaster, identity: 'dom' };
          if (emotes.length > 0) row.emotes = emotes;

          const message = record(line);
          if (message) {
            row.identity = 'twitch';
            row.id = message.id;
            if (typeof message.timestamp === 'number') row.at = message.timestamp;
            const user = message.user || null;
            if (user) {
              if (typeof user.userLogin === 'string') row.login = user.userLogin;
              if (typeof user.userID === 'string') row.userId = user.userID;
              if (typeof user.userDisplayName === 'string' && user.userDisplayName) row.author = user.userDisplayName;
            }
            const badgeMap = message.badges || null;
            if (badgeMap && typeof badgeMap === 'object' && Object.prototype.hasOwnProperty.call(badgeMap, 'broadcaster')) {
              row.isBroadcaster = true;
            }
            if (message.isHistorical === true) row.isHistorical = true;
            if (message.deleted === true) row.deleted = true;
            const reply = message.reply || null;
            if (reply && typeof reply.parentMsgId === 'string') row.replyToId = reply.parentMsgId;
            else if (reply && typeof reply.parentMessageId === 'string') row.replyToId = reply.parentMessageId;
          }
          out.push(row);
        }
        return out;
      })();
    `;

    try {
      const rows = (await view.webContents.executeJavaScript(script)) as ChatRow[];
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }

  /**
   * Stream title, category and liveness.
   *
   * Asked of the same public GraphQL endpoint the Twitch page itself uses to
   * draw its own header, from inside a chat view so the request is the page's
   * own. Read-only, unauthenticated, and polled no more than once a minute by
   * the caller. Returns null when the page cannot answer, and the app carries
   * on without metadata rather than guessing.
   */
  async readStreamMeta(
    channel: string,
  ): Promise<{ title: string | null; category: string | null; live: boolean | null; viewers: number | null } | null> {
    const view = this.readableChat();
    if (!view) return null;
    const login = channel.trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (!login) return null;
    const script = `
      (async function () {
        try {
          const query = 'query { user(login: ${JSON.stringify(login)}) { broadcastSettings { title } stream { title viewersCount game { displayName } } } }';
          const res = await fetch('https://gql.twitch.tv/gql', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
            },
            body: JSON.stringify({ query: query }),
          });
          if (!res.ok) return { error: 'HTTP ' + res.status };
          const json = await res.json();
          const user = json && json.data && json.data.user;
          if (!user) return { error: 'no user' };
          const stream = user.stream || null;
          return {
            title: (stream && stream.title) || (user.broadcastSettings && user.broadcastSettings.title) || null,
            category: stream && stream.game ? stream.game.displayName || null : null,
            live: stream !== null,
            viewers: stream && typeof stream.viewersCount === 'number' ? stream.viewersCount : null,
          };
        } catch (err) {
          return { error: String((err && err.message) || err) };
        }
      })();
    `;
    try {
      const result = (await view.webContents.executeJavaScript(script)) as {
        title?: string | null;
        category?: string | null;
        live?: boolean | null;
        viewers?: number | null;
        error?: string;
      };
      if (!result || result.error) return null;
      return {
        title: typeof result.title === "string" ? result.title.trim() || null : null,
        category: typeof result.category === "string" ? result.category.trim() || null : null,
        live: typeof result.live === "boolean" ? result.live : null,
        viewers: typeof result.viewers === "number" ? result.viewers : null,
      };
    } catch {
      return null;
    }
  }

  /** The attached chat if there is one, otherwise any loaded chat view. */
  private readableChat(): WebContentsView | undefined {
    if (this.attached !== null) {
      const active = this.chats.get(this.attached);
      if (active) return active;
    }
    return this.chats.values().next().value;
  }

  getStreamView(): WebContentsView | null {
    return this.stream;
  }
}

