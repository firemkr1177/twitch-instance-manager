export const MAX_SLOTS = 12;

export interface AccountSlot {
  slot: number;
  /** User-set name, or the Twitch login auto-detected from the session. */
  label: string;
  /** Twitch username read from the partition's `login` cookie, if signed in. */
  login: string | null;
  signedIn: boolean;
  /** False for slots that exist in the UI but have no session yet. All 12 are
   *  always returned so the grid shows what is available, not just what is used. */
  configured: boolean;
}

export interface AppState {
  channel: string;
  selectedSlot: number | null;
  accounts: AccountSlot[];
  autoModeEnabled: boolean;
  minInterval: number;
  maxInterval: number;
}

/** Persisted to disk. Session cookies live in Electron's partition stores. */
export interface StoredConfig {
  channel: string;
  labels: Record<string, string>;
  slots: number[];
  autoModeEnabled: boolean;
  minInterval: number;
  maxInterval: number;
}

export const partitionFor = (slot: number) => `persist:tim-account-${slot}`;
export const VIEWER_PARTITION = "persist:tim-viewer";

/** Layout, in CSS pixels. The renderer draws the header and the switcher
 *  panel; the main process positions the native views into the gaps. */
export const LAYOUT = {
  headerHeight: 52,
  railWidth: 360,
  // Fits three rows of four slot chips with ~20px of headroom. Measured at
  // 168px the grid fit exactly, which clipped on any taller chip, so this
  // carries slack for longer labels and different font metrics.
  // Must stay in sync with --switcher-height in renderer/styles.css.
  switcherHeight: 188,
} as const;
