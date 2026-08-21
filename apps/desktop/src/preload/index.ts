import { contextBridge, ipcRenderer } from "electron";
import type { AppState } from "../shared/types";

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
  setAutoModeIntervals: (min: number, max: number) => ipcRenderer.invoke("automode:intervals", min, max),
  loginClaude: () => ipcRenderer.invoke("claude:login"),
  onState: (handler: (state: AppState) => void) => {
    ipcRenderer.on("state:changed", (_event, state: AppState) => handler(state));
  },
};

contextBridge.exposeInMainWorld("electronApi", api);

export type Api = typeof api;
