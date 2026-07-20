export const MAX_SLOTS = 12;

export interface AccountSlot {
  slot: number;
  /** User-set name, or the Twitch login auto-detected from the session. */
  label: string;
  /** Twitch username read from the partition's `login` cookie, if signed in. */
  login: string | null;
  signedIn: boolean;
}

export interface AppState {
  channel: string;
  selectedSlot: number | null;
  accounts: AccountSlot[];
}

/** Persisted to disk. Session cookies live in Electron's partition stores. */
export interface StoredConfig {
  channel: string;
  labels: Record<string, string>;
  slots: number[];
}

export const partitionFor = (slot: number) => `persist:tim-account-${slot}`;
export const VIEWER_PARTITION = "persist:tim-viewer";

/** Layout, in CSS pixels. The renderer draws the header and the switcher
 *  panel; the main process positions the native views into the gaps. */
export const LAYOUT = {
  headerHeight: 52,
  railWidth: 360,
  switcherHeight: 112,
} as const;
