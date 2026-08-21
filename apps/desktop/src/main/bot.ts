import { ViewManager } from "./views";
import { Store } from "./store";
import { ClaudeManager } from "./claude";
import { MAX_SLOTS } from "../shared/types";

export class BotManager {
  private chatBuffer: string[] = [];
  private loops: Map<number, NodeJS.Timeout> = new Map();
  private pollingInterval: NodeJS.Timeout | null = null;
  private isRunning = false;

  constructor(
    private views: ViewManager,
    private store: Store,
    private claude: ClaudeManager
  ) {}

  public start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.chatBuffer = [];
    
    // Start polling chat from the stream view
    this.pollingInterval = setInterval(() => this.pollChat(), 2000);

    // Start a loop for each active slot
    const slots = this.store.slots;
    for (const slot of slots) {
      this.scheduleNext(slot);
    }
  }

  public stop() {
    this.isRunning = false;
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
    
    for (const timer of this.loops.values()) {
      clearTimeout(timer);
    }
    this.loops.clear();
  }

  public refresh() {
    if (this.store.autoModeEnabled) {
      if (!this.isRunning) {
        this.start();
      } else {
        // Ensure all active slots have a loop running
        for (const slot of this.store.slots) {
          if (!this.loops.has(slot)) {
            this.scheduleNext(slot);
          }
        }
      }
    } else if (!this.store.autoModeEnabled && this.isRunning) {
      this.stop();
    }
  }

  private async pollChat() {
    const streamView = this.views.getStreamView();
    if (!streamView) return;

    // We get the latest messages that we haven't seen yet
    // Since we poll every 2s, we just grab the last 20 messages and deduplicate in main process
    const script = `
      (function() {
        const lines = Array.from(document.querySelectorAll('.chat-line__message')).slice(-20);
        return lines.map(el => {
          const author = el.querySelector('.chat-author__display-name')?.textContent || 'Someone';
          const text = el.querySelector('.text-fragment')?.textContent || '';
          return author + ': ' + text;
        }).filter(l => l.trim() !== '' && !l.endsWith(': '));
      })();
    `;
    
    try {
      const msgs = (await streamView.webContents.executeJavaScript(script)) as string[];
      if (msgs && msgs.length > 0) {
        // Simple deduplication: append only ones that aren't already at the end of the buffer
        for (const msg of msgs) {
          if (!this.chatBuffer.includes(msg)) {
            this.chatBuffer.push(msg);
          }
        }
        // Keep buffer size manageable
        if (this.chatBuffer.length > 100) {
          this.chatBuffer = this.chatBuffer.slice(-100);
        }
      }
    } catch {
      // Ignore errors if view is not ready
    }
  }

  private scheduleNext(slot: number) {
    if (!this.isRunning) return;
    
    // Ensure slot still exists
    if (!this.store.slots.includes(slot)) {
      this.loops.delete(slot);
      return;
    }

    const min = this.store.minInterval * 1000;
    const max = this.store.maxInterval * 1000;
    const delay = Math.random() * (max - min) + min;

    const timer = setTimeout(() => {
      this.executeBotTurn(slot).finally(() => {
        this.scheduleNext(slot);
      });
    }, delay);
    
    this.loops.set(slot, timer);
  }

  private async executeBotTurn(slot: number) {
    // 1. Get recent chat context
    const contextLines = this.chatBuffer.slice(-15);
    if (contextLines.length === 0) return; // No chat to react to
    
    const context = contextLines.join("\n");
    const prompt = `Act as a highly engaged Twitch viewer. Read the following recent chat messages and reply with a very short, natural, human-sounding comment (1-5 words usually, maybe some twitch emotes if appropriate). Do NOT use generic AI language or be cringe. Do not copy them exactly. Here is the chat:\n\n${context}`;

    // 2. Generate comment via Claude
    const comment = await this.claude.generateComment(prompt);
    
    if (comment) {
      // 3. Inject and send
      await this.views.injectMessage(slot, comment);
    }
  }
}
