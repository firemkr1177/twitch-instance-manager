import {
  BaseWindow,
  WebContentsView,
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

export interface Bounds {
  width: number;
  height: number;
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
  private attached: number | null = null;

  constructor(
    private readonly window: BaseWindow,
    private readonly onKey: (code: string) => boolean,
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

  ensureStream(channel: string): WebContentsView {
    if (this.stream) return this.stream;

    const view = new WebContentsView({
      webPreferences: { session: configure(session.fromPartition(VIEWER_PARTITION)) },
    });
    this.stream = view;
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
  }

  has(slot: number): boolean {
    return this.chats.has(slot);
  }

  /** Hand keyboard focus back to the visible chat, e.g. after closing a dialog. */
  focusSelected(): void {
    if (this.attached === null) return;
    this.chats.get(this.attached)?.webContents.focus();
  }

  reloadAll(channel: string): void {
    if (this.stream) void this.stream.webContents.loadURL(streamUrl(channel));
    for (const view of this.chats.values()) {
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

  async injectMessage(slot: number, message: string): Promise<boolean> {
    const view = this.chats.get(slot);
    if (!view) return false;

    const script = `
      (function() {
        const textarea = document.querySelector('textarea[data-a-target="chat-input"]');
        const sendBtn = document.querySelector('button[data-a-target="chat-send-button"]');
        if (!textarea) return false;
        
        // React 16+ hack to set value
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
        nativeInputValueSetter.call(textarea, \`${message.replace(/`/g, "\\`")}\`);
        
        const event = new Event('input', { bubbles: true});
        textarea.dispatchEvent(event);
        
        if (sendBtn) {
          sendBtn.click();
          return true;
        }
        return false;
      })();
    `;
    
    try {
      const success = await view.webContents.executeJavaScript(script);
      return success === true;
    } catch {
      return false;
    }
  }

  getStreamView(): WebContentsView | null {
    return this.stream;
  }
}

