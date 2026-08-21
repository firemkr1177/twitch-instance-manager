import { BrowserWindow, session, WebContentsView, BaseWindow } from "electron";

const CLAUDE_PARTITION = "persist:tim-claude";
const CLAUDE_URL = "https://claude.ai/new";

export class ClaudeManager {
  private view: WebContentsView | null = null;
  
  constructor(private window: BaseWindow) {}

  /** Open a visible window for the user to log in to Claude */
  async login(): Promise<void> {
    const loginWindow = new BrowserWindow({
      width: 800,
      height: 800,
      parent: this.window as unknown as BrowserWindow,
      modal: false,
      title: "Log in to Claude AI",
      webPreferences: {
        session: session.fromPartition(CLAUDE_PARTITION),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    await loginWindow.loadURL(CLAUDE_URL);
    
    // Wait until it's closed
    return new Promise((resolve) => {
      loginWindow.on("closed", () => resolve());
    });
  }

  /** Ensure the background Claude view is ready */
  private ensureView(): WebContentsView {
    if (this.view) return this.view;

    this.view = new WebContentsView({
      webPreferences: {
        session: session.fromPartition(CLAUDE_PARTITION),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    
    void this.view.webContents.loadURL(CLAUDE_URL);
    return this.view;
  }

  /**
   * Inject JS to type into the Claude chat box and wait for the response.
   */
  async generateComment(context: string): Promise<string | null> {
    const view = this.ensureView();
    
    const script = `
      (async function() {
        return new Promise((resolve, reject) => {
          function findEditor() {
            return document.querySelector('[contenteditable="true"]');
          }
          
          function findSendButton() {
            return document.querySelector('button[aria-label="Send Message"]');
          }

          const editor = findEditor();
          if (!editor) return resolve(null);
          
          editor.focus();
          document.execCommand('insertText', false, \`${context.replace(/`/g, "\\`")}\`);
          
          setTimeout(() => {
            const btn = findSendButton();
            if (btn && !btn.disabled) {
              btn.click();
              
              const checkInterval = setInterval(() => {
                const isGenerating = document.querySelector('button[aria-label*="Stop"]');
                if (!isGenerating) {
                  clearInterval(checkInterval);
                  
                  // Simple robust fallback to get the last message
                  const allMessages = Array.from(document.querySelectorAll('.font-user-message, .font-claude-message, .ProseMirror, .whitespace-pre-wrap'));
                  if (allMessages.length > 0) {
                     // Since Claude UI changes, we can look for the last block that is NOT our prompt
                     resolve(allMessages[allMessages.length - 1].textContent.trim());
                  } else {
                     resolve(null);
                  }
                }
              }, 1000);
            } else {
              resolve(null);
            }
          }, 200);
        });
      })();
    `;

    try {
      const result = await view.webContents.executeJavaScript(script);
      return result as string | null;
    } catch (err) {
      console.error("Failed to generate comment via Claude", err);
      return null;
    }
  }
}
