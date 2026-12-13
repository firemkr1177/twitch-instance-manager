import {
  BaseWindow,
  BrowserWindow,
  WebContentsView,
  app,
  ipcMain,
  session,
  shell,
} from "electron";
import { join } from "node:path";
import { Store } from "./store";
import { ViewManager } from "./views";
import { ClaudeManager } from "./claude";
import { BotManager } from "./bot";
import {
  BridgeProvider,
  keystoreAvailable,
  protectToken,
  revealToken,
} from "./providers/bridge";
import { ProviderManager } from "./providers/manager";
import {
  CHROME_COLOURS,
  EMPTY_BRIDGE_METRICS,
  LAYOUT,
  MAX_SLOTS,
  VIEWER_PARTITION,
  partitionFor,
  type AccountSlot,
  type AppState,
  type AutoModeHistory,
  type BotStatus,
  type BridgeLaunchMode,
  type BridgeStatus,
  type ClaudeStatus,
  type ClaudeUsage,
  type ProviderKind,
} from "../shared/types";

/** Alt+<code> switches slots. Plain digits and arrows cannot be used: the
 *  focus sits inside Twitch's real chat box, where they must still type and
 *  move the caret. */
const KEY_TO_SLOT: Record<string, number> = {
  Digit1: 1, Digit2: 2, Digit3: 3, Digit4: 4, Digit5: 5, Digit6: 6,
  Digit7: 7, Digit8: 8, Digit9: 9, Digit0: 10, Minus: 11, Equal: 12,
};

let window: BaseWindow | null = null;
let chrome: WebContentsView | null = null;
let views: ViewManager | null = null;
let store: Store;
let claudeManager: ClaudeManager | null = null;
let botManager: BotManager | null = null;
let bridgeProvider: BridgeProvider | null = null;
let providerManager: ProviderManager | null = null;
let bridgePoll: NodeJS.Timeout | null = null;
let selectedSlot: number | null = null;
/** True while a dialog has the chrome raised above the native views. */
let overlayOpen = false;

/**
 * The chrome view is added before the stream and chat views, so those render on
 * top of it. That is fine for the header and switcher, which sit in strips
 * nothing covers — but a centred dialog would be hidden behind the stream.
 * Raising the chrome is what puts a dialog in front of them.
 */
function raiseChrome(open: boolean): void {
  if (!window || !chrome) return;
  overlayOpen = open;
  window.contentView.removeChildView(chrome);
  // Re-adding appends on top; index 0 puts it back underneath.
  if (open) {
    window.contentView.addChildView(chrome);
    chrome.webContents.focus();
  } else {
    window.contentView.addChildView(chrome, 0);
    views?.focusSelected();
  }
}

async function loginNameFor(slot: number): Promise<string | null> {
  // Twitch sets a plain `login` cookie alongside its auth cookie. Reading it
  // lets us label slots automatically instead of asking the user to.
  try {
    const cookies = await session
      .fromPartition(partitionFor(slot))
      .cookies.get({ domain: ".twitch.tv", name: "login" });
    return cookies[0]?.value ?? null;
  } catch {
    return null;
  }
}

/** A status object for before the window (and therefore the manager) exists. */
function offlineClaudeStatus(usage: ClaudeUsage): ClaudeStatus {
  return {
    loggedIn: false,
    checking: false,
    account: null,
    organizationName: null,
    error: null,
    verifiedAt: null,
    usage,
  };
}

function idleBotStatus(): BotStatus {
  return {
    running: false,
    activeChatters: 0,
    activeChatterNames: [],
    chatLines: 0,
    configuredSlots: 0,
    sendableSlots: 0,
    sent: 0,
    blocked: 0,
    dropped: 0,
    integrityErrors: 0,
    modelCalls: 0,
    generation: null,
    cadence: null,
    room: null,
    knowledge: null,
    decisions: [],
    lastSentAt: null,
    lastMessage: null,
    recentMessages: [],
    lastError: null,
    holdReason: null,
    stream: null,
    realised: null,
    review: null,
  };
}

/** Placeholder for before the window, and therefore the provider, exists. */
function offlineBridgeStatus(): BridgeStatus {
  const managed = store.bridgeLaunchMode === "managed";
  return {
    state: "disconnected",
    endpoint: managed ? "local pipe (not started)" : `http://127.0.0.1:${store.bridgePort}`,
    transport: managed ? "ipc" : "tcp",
    launchMode: store.bridgeLaunchMode,
    tokenStorage: managed ? "ephemeral" : keystoreAvailable() ? "os-keystore" : "session-only",
    detail: "Bridge has not been started yet.",
    ownedByApp: false,
    cliInstalled: null,
    cliVersion: null,
    authenticated: null,
    authMethod: null,
    authCode: null,
    model: store.bridgeModel,
    worker: null,
    backoff: null,
    holding: false,
    metrics: { ...EMPTY_BRIDGE_METRICS },
    lastLatencyMs: null,
    lastError: null,
    lastErrorCode: null,
    lastCheckedAt: null,
  };
}

async function buildState(): Promise<AppState> {
  // Always report all 12 slots. The grid then shows the full capacity up
  // front instead of revealing it one click at a time.
  const configured = new Set(store.slots);
  const accounts: AccountSlot[] = [];

  for (let slot = 1; slot <= MAX_SLOTS; slot += 1) {
    const isConfigured = configured.has(slot);
    const login = isConfigured ? await loginNameFor(slot) : null;
    accounts.push({
      slot,
      login,
      signedIn: login !== null,
      configured: isConfigured,
      label: store.labelFor(slot) ?? login ?? `Slot ${slot}`,
    });
  }

  // Bots must not count each other towards the "people in chat" minimum, and
  // this is the one place the logins are already resolved.
  botManager?.setAccounts(accounts);

  // The player applies Twitch's mature-content gate to its own session, so it
  // is loaded in a signed-in slot's partition. An anonymous one shows the
  // "you must log in" wall on any channel marked mature, which is most of them.
  const host = accounts.find((account) => account.configured && account.signedIn);
  const wanted = host ? partitionFor(host.slot) : VIEWER_PARTITION;
  if (views && views.streamPartition() !== wanted) {
    views.ensureStream(store.channel, wanted);
    views.layout();
    // A rebuilt player is added on top of every other view, an open dialog
    // included, so the stacking has to be restored.
    if (overlayOpen) raiseChrome(true);
  }

  return {
    channel: store.channel,
    selectedSlot,
    accounts,
    autoModeEnabled: store.autoModeEnabled,
    minInterval: store.minInterval,
    maxInterval: store.maxInterval,
    minChatters: store.minChatters,
    cadenceMode: store.cadenceMode,
    review: {
      enabled: store.reviewFirst,
      url: store.reviewUrl,
      keySet: store.reviewKey !== "",
      waitSeconds: store.reviewWaitSeconds,
    },
    claude: claudeManager?.getStatus() ?? offlineClaudeStatus(store.claudeUsage),
    bot: botManager?.getStatus() ?? idleBotStatus(),
    provider: {
      kind: store.claudeProvider,
      fallbackToDirect: store.bridgeFallbackToDirect,
      autoStart: store.bridgeAutoStart,
      idleMinutes: store.bridgeIdleMinutes,
      bridge: bridgeProvider?.getStatus() ?? offlineBridgeStatus(),
      bridgeUsage: providerManager?.getBridgeUsage() ?? store.bridgeUsage,
    },
  };
}

async function pushState(): Promise<void> {
  const state = await buildState();
  chrome?.webContents.send("state:changed", state);
}

/** Before auto mode has ever run there is no session and nothing in it. */
function emptyAutoModeHistory(): AutoModeHistory {
  return { sessionId: 0, startedAt: 0, messages: [], trimmed: 0 };
}

/**
 * The send history rides its own channel rather than `AppState`.
 *
 * The state snapshot is pushed several times a second by the auto mode loops;
 * a few hundred history entries inside it would be re-serialised every time
 * for a list that only changes when a message lands or is verified.
 */
function pushAutoModeHistory(): void {
  chrome?.webContents.send(
    "automode:history",
    botManager?.getHistory() ?? emptyAutoModeHistory(),
  );
}

function selectSlot(slot: number): void {
  if (!views?.has(slot)) return;
  selectedSlot = slot;
  views.select(slot);
  void pushState();
}

function stepSlot(delta: number): void {
  const slots = store.slots;
  if (slots.length === 0) return;
  const current = selectedSlot === null ? -1 : slots.indexOf(selectedSlot);
  const next = slots[(current + delta + slots.length) % slots.length];
  if (next !== undefined) selectSlot(next);
}

/** Returns true when the key was consumed. */
function handleShortcut(code: string): boolean {
  const slot = KEY_TO_SLOT[code];
  if (slot !== undefined) {
    if (store.slots.includes(slot)) selectSlot(slot);
    return true;
  }
  if (code === "ArrowLeft") {
    stepSlot(-1);
    return true;
  }
  if (code === "ArrowRight") {
    stepSlot(1);
    return true;
  }
  return false;
}

function createWindow(): void {
  window = new BaseWindow({
    width: 1500,
    height: 900,
    minWidth: 1000,
    minHeight: 600,
    backgroundColor: CHROME_COLOURS.canvas,
    title: "Twitch Instance Manager",
    // The app header is the title bar: Windows draws its own minimise,
    // maximise and close buttons over the right end of it, and the header
    // marks its empty space as draggable. This also drops the default menu
    // bar, which only ever held Electron's stock items.
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: CHROME_COLOURS.chrome,
      symbolColor: CHROME_COLOURS.captionSymbol,
      height: LAYOUT.headerHeight,
    },
  });

  chrome = new WebContentsView({
    webPreferences: {
      preload: join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.contentView.addChildView(chrome);
  void chrome.webContents.loadFile(
    join(__dirname, "..", "renderer", "index.html"),
  );

  chrome.webContents.on("before-input-event", (event, input) => {
    // The hidden menu bar took its Toggle Developer Tools accelerator with it.
    if (input.type === "keyDown" && input.control && input.shift && input.code === "KeyI") {
      chrome?.webContents.toggleDevTools();
      event.preventDefault();
      return;
    }
    if (input.type !== "keyDown" || !input.alt || input.control || input.meta) return;
    if (handleShortcut(input.code)) event.preventDefault();
  });

  // Auto mode brings the posting account's chat to the front; the highlighted
  // slot has to follow it, or the banner names one account while another is
  // typing.
  views = new ViewManager(
    window,
    handleShortcut,
    (slot) => {
      selectedSlot = slot;
      void pushState();
    },
    () => chrome?.webContents.isFocused() ?? false,
  );
  claudeManager = new ClaudeManager(
    window,
    () => void pushState(),
    (usage) => store.setClaudeUsage(usage),
  );
  claudeManager.seedUsage(store.claudeUsage);

  bridgeProvider = new BridgeProvider(
    store.bridgePort,
    store.bridgeModel,
    {
      launchMode: store.bridgeLaunchMode,
      idleMinutes: store.bridgeIdleMinutes,
      // Only a manual bridge has a stored token at all: a managed one mints a
      // fresh secret per launch and never writes it anywhere.
      manualToken:
        store.bridgeLaunchMode === "manual"
          ? revealToken(store.bridgeManualTokenEncrypted)
          : null,
      effort: store.bridgeEffort,
      leanSystemPrompt: store.bridgeLeanSystemPrompt,
    },
    () => void pushState(),
  );
  providerManager = new ProviderManager(
    claudeManager,
    bridgeProvider,
    store,
    () => void pushState(),
  );

  // The bot depends on `generateComment` and `isRateLimited` only, so the
  // provider manager substitutes for the direct client without the chatter
  // pipeline knowing there is more than one backend.
  botManager = new BotManager(
    views,
    store,
    providerManager,
    () => void pushState(),
    () => pushAutoModeHistory(),
  );

  // Bring the bridge up on launch only when it is the selected provider.
  if (store.claudeProvider === "bridge" && store.bridgeAutoStart) {
    void bridgeProvider.start();
  }

  // While the bridge is holding, auto mode deliberately sends nothing — so
  // nothing would arrive to notice that the hold expired, the worker restarted
  // or the sign-in came back. This poll is what keeps the panel and the
  // scheduler honest between requests.
  bridgePoll = setInterval(() => {
    if (store.claudeProvider !== "bridge" || !bridgeProvider) return;
    const current = bridgeProvider.getStatus();

    // A bridge the app owns should come back by itself. The worker restarts
    // itself when the CLI dies; this is the layer above, for when the bridge
    // process is the thing that died.
    if (current.state === "disconnected" && current.launchMode === "managed") {
      if (store.bridgeAutoStart) void bridgeProvider.start();
      return;
    }

    void bridgeProvider
      .check()
      .then(() => providerManager?.refreshBridgeMetrics())
      .catch(() => undefined);
  }, 15_000);

  // Report on startup whether the saved Claude session is still good, instead
  // of waiting for the first completion to find out.
  void claudeManager.verify();

  const layout = () => {
    if (!window || !chrome) return;
    const { width, height } = window.getContentBounds();
    // The chrome view spans the whole window; the native views are layered on
    // top of the regions it leaves blank.
    chrome.setBounds({ x: 0, y: 0, width, height });
    views?.layout();
  };

  layout();
  window.on("resize", layout);

  // The stream view is created by the first buildState, which is the first
  // point at which it is known which slots are signed in.
  for (const slot of store.slots) views.ensureChat(slot, store.channel);
  const first = store.slots[0];
  if (first !== undefined) selectSlot(first);

  // Restack so the chrome sits above the native views' edges, then re-attach
  // the selected chat above it.
  window.on("closed", () => {
    botManager?.stop();
    if (bridgePoll) clearInterval(bridgePoll);
    bridgePoll = null;
    providerManager?.destroy();
    claudeManager?.destroy();
    window = null;
    chrome = null;
    views = null;
    claudeManager = null;
    botManager = null;
    bridgeProvider = null;
    providerManager = null;
  });
  
  botManager.refresh();
}

// --- IPC -------------------------------------------------------------------

ipcMain.handle("state:get", () => buildState());

ipcMain.handle("account:select", (_event, slot: number) => {
  selectSlot(slot);
});

ipcMain.handle("account:step", (_event, delta: number) => {
  stepSlot(delta);
});

ipcMain.handle("account:add", async () => {
  const slot = store.addSlot();
  if (slot === null || !views) return null;
  views.ensureChat(slot, store.channel);
  selectSlot(slot);
  botManager?.refresh();
  await pushState();
  return slot;
});

/** Claim one specific empty slot, so clicking tile 7 gives you slot 7. */
ipcMain.handle("account:enable", async (_event, slot: number) => {
  if (!views || !store.addSlotAt(slot)) return false;
  views.ensureChat(slot, store.channel);
  selectSlot(slot);
  botManager?.refresh();
  await pushState();
  return true;
});

ipcMain.handle("account:remove", async (_event, slot: number) => {
  views?.remove(slot);
  store.removeSlot(slot);
  if (selectedSlot === slot) {
    selectedSlot = null;
    const next = store.slots[0];
    if (next !== undefined) selectSlot(next);
  }
  botManager?.refresh();
  await pushState();
});

ipcMain.handle("account:rename", async (_event, slot: number, label: string) => {
  store.setLabel(slot, label.trim().slice(0, 40) || `Account ${slot}`);
  await pushState();
});

/**
 * Opens Twitch's real login page inside this slot's partition. Credentials go
 * straight to Twitch; this app never sees or stores them, and the resulting
 * cookies stay confined to the partition.
 */
ipcMain.handle("account:login", async (_event, slot: number) => {
  if (!window) return;
  const loginWindow = new BrowserWindow({
    width: 520,
    height: 760,
    parent: window as unknown as BrowserWindow,
    modal: false,
    title: `Sign in to slot ${slot}`,
    webPreferences: {
      session: session.fromPartition(partitionFor(slot)),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  await loginWindow.loadURL("https://www.twitch.tv/login");

  loginWindow.on("closed", () => {
    // Reload so the chat view picks up the new session cookies.
    const view = views;
    if (view?.has(slot)) view.ensureChat(slot, store.channel).webContents.reload();
    void pushState();
  });
});

ipcMain.handle("account:signout", async (_event, slot: number) => {
  await session.fromPartition(partitionFor(slot)).clearStorageData();
  views?.ensureChat(slot, store.channel).webContents.reload();
  await pushState();
});

ipcMain.handle("channel:set", async (_event, channel: string) => {
  store.setChannel(channel);
  views?.reloadAll(store.channel);
  await pushState();
});

ipcMain.handle("automode:set", async (_event, enabled: boolean) => {
  store.setAutoModeEnabled(enabled);
  botManager?.refresh();
  await pushState();
});

ipcMain.handle("automode:intervals", async (_event, min: number, max: number) => {
  store.setMinInterval(min);
  store.setMaxInterval(max);
  botManager?.refresh();
  await pushState();
});

ipcMain.handle("automode:minchatters", async (_event, value: number) => {
  store.setMinChatters(value);
  botManager?.refresh();
  await pushState();
});

/** How the interval is read: adaptive spacing, or a strict production target. */
ipcMain.handle("automode:cadence", async (_event, mode: string) => {
  const next = mode === "strict" ? "strict" : "adaptive";
  store.setCadenceMode(next);
  botManager?.setCadenceMode(next);
  await pushState();
});

/** Review first: messages wait on the Chat review page until someone approves them. */
ipcMain.handle("review:enabled", async (_event, enabled: boolean) => {
  store.setReviewFirst(enabled === true);
  botManager?.refresh();
  await pushState();
});

/** Saves the review page settings. `key` null keeps the stored one. False when the address is unusable. */
ipcMain.handle("review:config", async (_event, url: string, key: string | null, waitSeconds: number) => {
  const ok = store.setReviewConfig(
    typeof url === "string" ? url : "",
    typeof key === "string" && key.trim() !== "" ? key : null,
    Number(waitSeconds),
  );
  botManager?.refresh();
  await pushState();
  return ok;
});

ipcMain.handle("claude:login", async () => {
  const status = await claudeManager?.login();
  await pushState();
  return status ?? null;
});

ipcMain.handle("claude:verify", async () => {
  const status = await claudeManager?.verify();
  await pushState();
  return status ?? null;
});

ipcMain.handle("claude:logout", async () => {
  const status = await claudeManager?.logout();
  await pushState();
  return status ?? null;
});

ipcMain.handle("claude:resetusage", async () => {
  claudeManager?.resetUsage();
  await pushState();
});

// --- provider / bridge -----------------------------------------------------

ipcMain.handle("provider:set", async (_event, kind: ProviderKind) => {
  await providerManager?.setKind(kind === "bridge" ? "bridge" : "direct");
  await pushState();
});

ipcMain.handle("provider:fallback", async (_event, enabled: boolean) => {
  store.setBridgeFallbackToDirect(enabled === true);
  await pushState();
});

ipcMain.handle("provider:autostart", async (_event, enabled: boolean) => {
  store.setBridgeAutoStart(enabled === true);
  await pushState();
});

ipcMain.handle(
  "bridge:config",
  async (_event, port: number, model: string, idleMinutes: number) => {
    store.setBridgePort(port);
    store.setBridgeModel(model);
    store.setBridgeIdleMinutes(idleMinutes);
    bridgeProvider?.setPort(store.bridgePort);
    bridgeProvider?.setModel(store.bridgeModel);
    bridgeProvider?.setIdleMinutes(store.bridgeIdleMinutes);
    await pushState();
  },
);

/**
 * Managed means the app owns the bridge and its secret; manual means someone
 * runs it themselves and pairs the app with the token it printed.
 */
ipcMain.handle("bridge:launchmode", async (_event, mode: BridgeLaunchMode) => {
  const next: BridgeLaunchMode = mode === "manual" ? "manual" : "managed";
  store.setBridgeLaunchMode(next);
  if (next === "managed") {
    // Switching away from manual leaves nothing behind to protect.
    store.setBridgeManualTokenEncrypted(null);
  }
  await bridgeProvider?.setLaunchMode(
    next,
    next === "manual" ? revealToken(store.bridgeManualTokenEncrypted) : null,
  );
  await pushState();
  return bridgeProvider?.getStatus() ?? null;
});

/**
 * Pairs with a manually launched bridge.
 *
 * Stored only if the OS can encrypt it. With no keystore — a Linux box with no
 * Secret Service, typically — the token is kept for this run only and has to be
 * pasted again next time, which is the honest trade: a bridge secret sitting in
 * a plaintext config file is worse than re-pairing.
 */
ipcMain.handle("bridge:pair", async (_event, token: string) => {
  if (!bridgeProvider) return null;
  const outcome = bridgeProvider.setManualToken(token);
  store.setBridgeManualTokenEncrypted(outcome.stored ? protectToken(token) : null);
  const status = await bridgeProvider.check();
  await pushState();
  return { ...outcome, status };
});

ipcMain.handle("bridge:start", async () => {
  const status = await bridgeProvider?.start();
  await pushState();
  return status ?? null;
});

ipcMain.handle("bridge:stop", async () => {
  const status = await bridgeProvider?.stop();
  await pushState();
  return status ?? null;
});

ipcMain.handle("bridge:restart", async () => {
  const status = await bridgeProvider?.restart();
  await pushState();
  return status ?? null;
});

/** Health check only — never sends a prompt, never spends allowance. */
ipcMain.handle("bridge:check", async () => {
  const status = await bridgeProvider?.check();
  await providerManager?.refreshBridgeMetrics();
  await pushState();
  return status ?? null;
});

/** Recycles the warm Claude process without restarting the bridge itself. */
ipcMain.handle("bridge:restartworker", async () => {
  const status = await bridgeProvider?.restartWorker();
  await pushState();
  return status ?? null;
});

/**
 * Starts Claude Code's own sign-in.
 *
 * The app never sees a credential: the bridge opens a terminal running
 * `claude auth login`, the user completes the normal flow there, and both
 * processes learn the outcome by asking `claude auth status` again.
 */
ipcMain.handle("bridge:authenticate", async () => {
  const outcome = await bridgeProvider?.authenticate();
  await pushState();
  return outcome ?? null;
});

ipcMain.handle("bridge:recheckauth", async () => {
  const status = await bridgeProvider?.recheckAuth();
  await pushState();
  return status ?? null;
});

ipcMain.handle("bridge:metrics", async () => {
  await providerManager?.refreshBridgeMetrics();
  await pushState();
  return bridgeProvider?.getStatus().metrics ?? null;
});

/** End-to-end probe: one tiny real generation, so failures surface honestly. */
ipcMain.handle("bridge:test", async () => {
  if (!bridgeProvider) return null;
  const result = await bridgeProvider.generate({
    requestId: "ui-test",
    prompt: "Reply with the single word: ok",
  });
  await pushState();
  return {
    ok: result.ok,
    text: result.text ?? null,
    error: result.error ?? null,
    message: result.message ?? null,
    latencyMs: result.latencyMs,
  };
});

ipcMain.handle("bridge:resetusage", async () => {
  providerManager?.resetBridgeUsage();
  await pushState();
});

/** Live count of distinct non-bot chatters, for the auto mode settings panel. */
ipcMain.handle("chat:activechatters", () => botManager?.activeChatters() ?? 0);

ipcMain.handle("overlay:set", (_event, open: boolean) => raiseChrome(open));

/** The Auto Mode history panel's initial fill; updates arrive on the push channel. */
ipcMain.handle("automode:history", () => botManager?.getHistory() ?? emptyAutoModeHistory());

ipcMain.handle("layout:get", () => LAYOUT);
ipcMain.handle("limits:get", () => ({ maxSlots: MAX_SLOTS }));

// --- Lifecycle -------------------------------------------------------------

app.whenReady().then(() => {
  store = new Store();

  // Anything the pages try to open externally goes to the real browser rather
  // than spawning unmanaged windows inside the app.
  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("https://")) void shell.openExternal(url);
      return { action: "deny" };
    });
  });

  createWindow();

  app.on("activate", () => {
    if (window === null) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
