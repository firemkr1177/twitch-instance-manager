import { contextBridge, ipcRenderer } from "electron";
import type {
  AppState,
  AutoModeHistory,
  BridgeLaunchMode,
  BridgeMetrics,
  BridgeStatus,
  BridgeTokenStorage,
  ClaudeStatus,
  ProviderKind,
} from "../shared/types";

const api = {
  getState: (): Promise<AppState> => ipcRenderer.invoke("state:get"),
  select: (slot: number) => ipcRenderer.invoke("account:select", slot),
  step: (delta: number) => ipcRenderer.invoke("account:step", delta),
  add: (): Promise<number | null> => ipcRenderer.invoke("account:add"),
  enable: (slot: number): Promise<boolean> =>
    ipcRenderer.invoke("account:enable", slot),
  remove: (slot: number) => ipcRenderer.invoke("account:remove", slot),
  rename: (slot: number, label: string) =>
    ipcRenderer.invoke("account:rename", slot, label),
  login: (slot: number) => ipcRenderer.invoke("account:login", slot),
  signOut: (slot: number) => ipcRenderer.invoke("account:signout", slot),
  setChannel: (channel: string) => ipcRenderer.invoke("channel:set", channel),
  setOverlay: (open: boolean) => ipcRenderer.invoke("overlay:set", open),
  setAutoModeEnabled: (enabled: boolean) => ipcRenderer.invoke("automode:set", enabled),
  setAutoModeIntervals: (min: number, max: number) =>
    ipcRenderer.invoke("automode:intervals", min, max),
  setMinChatters: (value: number) => ipcRenderer.invoke("automode:minchatters", value),
  setCadenceMode: (mode: "adaptive" | "strict") => ipcRenderer.invoke("automode:cadence", mode),
  setReviewFirst: (enabled: boolean) => ipcRenderer.invoke("review:enabled", enabled),
  setReviewConfig: (url: string, key: string | null, waitSeconds: number): Promise<boolean> =>
    ipcRenderer.invoke("review:config", url, key, waitSeconds),
  loginClaude: (): Promise<ClaudeStatus | null> => ipcRenderer.invoke("claude:login"),
  verifyClaude: (): Promise<ClaudeStatus | null> => ipcRenderer.invoke("claude:verify"),
  logoutClaude: (): Promise<ClaudeStatus | null> => ipcRenderer.invoke("claude:logout"),
  resetClaudeUsage: () => ipcRenderer.invoke("claude:resetusage"),
  getActiveChatters: (): Promise<number> => ipcRenderer.invoke("chat:activechatters"),
  setProvider: (kind: ProviderKind) => ipcRenderer.invoke("provider:set", kind),
  setBridgeFallback: (enabled: boolean) => ipcRenderer.invoke("provider:fallback", enabled),
  setBridgeAutoStart: (enabled: boolean) => ipcRenderer.invoke("provider:autostart", enabled),
  setBridgeConfig: (port: number, model: string, idleMinutes: number) =>
    ipcRenderer.invoke("bridge:config", port, model, idleMinutes),
  setBridgeLaunchMode: (mode: BridgeLaunchMode): Promise<BridgeStatus | null> =>
    ipcRenderer.invoke("bridge:launchmode", mode),
  pairBridge: (
    token: string,
  ): Promise<{ stored: boolean; storage: BridgeTokenStorage; status: BridgeStatus } | null> =>
    ipcRenderer.invoke("bridge:pair", token),
  startBridge: (): Promise<BridgeStatus | null> => ipcRenderer.invoke("bridge:start"),
  stopBridge: (): Promise<BridgeStatus | null> => ipcRenderer.invoke("bridge:stop"),
  restartBridge: (): Promise<BridgeStatus | null> => ipcRenderer.invoke("bridge:restart"),
  restartBridgeWorker: (): Promise<BridgeStatus | null> =>
    ipcRenderer.invoke("bridge:restartworker"),
  checkBridge: (): Promise<BridgeStatus | null> => ipcRenderer.invoke("bridge:check"),
  authenticateClaudeCode: (): Promise<{
    launched: boolean;
    command: string;
    message: string;
    authenticated: boolean;
  } | null> => ipcRenderer.invoke("bridge:authenticate"),
  recheckBridgeAuth: (): Promise<BridgeStatus | null> => ipcRenderer.invoke("bridge:recheckauth"),
  refreshBridgeMetrics: (): Promise<BridgeMetrics | null> => ipcRenderer.invoke("bridge:metrics"),
  testBridge: (): Promise<{
    ok: boolean;
    text: string | null;
    error: string | null;
    message: string | null;
    latencyMs: number;
  } | null> => ipcRenderer.invoke("bridge:test"),
  resetBridgeUsage: () => ipcRenderer.invoke("bridge:resetusage"),
  getAutoModeHistory: (): Promise<AutoModeHistory> => ipcRenderer.invoke("automode:history"),
  onState: (handler: (state: AppState) => void) => {
    ipcRenderer.on("state:changed", (_event, state: AppState) => handler(state));
  },
  onAutoModeHistory: (handler: (history: AutoModeHistory) => void) => {
    ipcRenderer.on("automode:history", (_event, history: AutoModeHistory) => handler(history));
  },
};

contextBridge.exposeInMainWorld("electronApi", api);

export type Api = typeof api;
