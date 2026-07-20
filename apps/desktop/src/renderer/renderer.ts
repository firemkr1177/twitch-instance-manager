// Compiled with `module: none`, so this file must stay import-free: the
// output is a classic script, which is the only kind Chromium will load from
// a file:// page.

interface AccountSlot {
  slot: number;
  label: string;
  login: string | null;
  signedIn: boolean;
  configured: boolean;
}

interface AppState {
  channel: string;
  selectedSlot: number | null;
  accounts: AccountSlot[];
}

interface Api {
  getState(): Promise<AppState>;
  select(slot: number): Promise<void>;
  step(delta: number): Promise<void>;
  add(): Promise<number | null>;
  enable(slot: number): Promise<boolean>;
  remove(slot: number): Promise<void>;
  rename(slot: number, label: string): Promise<void>;
  login(slot: number): Promise<void>;
  signOut(slot: number): Promise<void>;
  setChannel(channel: string): Promise<void>;
  setOverlay(open: boolean): Promise<void>;
  onState(handler: (state: AppState) => void): void;
}

const api = (window as unknown as { api: Api }).api;

const chips = document.getElementById("chips") as HTMLDivElement;
const active = document.getElementById("active") as HTMLDivElement;
const count = document.getElementById("count") as HTMLSpanElement;
const channelName = document.getElementById("channel-name") as HTMLSpanElement;
const openSettings = document.getElementById("open-settings") as HTMLButtonElement;
const prevButton = document.getElementById("prev") as HTMLButtonElement;
const nextButton = document.getElementById("next") as HTMLButtonElement;

const settings = document.getElementById("settings") as HTMLDivElement;
const streamerInput = document.getElementById("streamer-input") as HTMLInputElement;
const settingsError = document.getElementById("settings-error") as HTMLParagraphElement;
const settingsSave = document.getElementById("settings-save") as HTMLButtonElement;
const settingsCancel = document.getElementById("settings-cancel") as HTMLButtonElement;

let current: AppState | null = null;

/** Slots 1–9 use their digit; 10, 11, 12 use 0, -, = . */
function keyLabel(slot: number): string {
  if (slot <= 9) return String(slot);
  if (slot === 10) return "0";
  if (slot === 11) return "-";
  return "=";
}

// --- Active account banner -------------------------------------------------

function renderActive(state: AppState): void {
  active.innerHTML = "";
  const account = state.accounts.find(
    (a) => a.slot === state.selectedSlot && a.configured,
  );

  if (!account) {
    const empty = document.createElement("span");
    empty.className = "empty";
    empty.textContent = state.accounts.some((a) => a.configured)
      ? "No account selected"
      : "No accounts yet — click a slot below";
    active.appendChild(empty);
    return;
  }

  const slot = document.createElement("span");
  slot.className = "slot";
  slot.textContent = keyLabel(account.slot);

  const name = document.createElement("span");
  name.className = "name";
  name.textContent = account.label;
  name.title = "Double-click to rename";
  name.addEventListener("dblclick", () => {
    const next = prompt("Name this slot", account.label);
    if (next !== null) void api.rename(account.slot, next);
  });

  const status = document.createElement("button");
  status.className = "state " + (account.signedIn ? "in" : "out");
  status.textContent = account.signedIn ? "sign out" : "sign in";
  status.style.background = "transparent";
  status.style.border = "none";
  status.style.padding = "0";
  status.addEventListener("click", () => {
    if (account.signedIn) {
      if (confirm(`Sign out of slot ${account.slot} (${account.label})?`)) {
        void api.signOut(account.slot);
      }
    } else {
      void api.login(account.slot);
    }
  });

  active.appendChild(slot);
  active.appendChild(name);
  active.appendChild(status);
}

// --- Slot grid -------------------------------------------------------------

function renderChips(state: AppState): void {
  chips.innerHTML = "";

  for (const account of state.accounts) {
    const chip = document.createElement("button");

    if (!account.configured) {
      chip.className = "chip empty-slot";
      chip.textContent = keyLabel(account.slot);
      chip.title = `Add an account in slot ${account.slot}`;
      chip.addEventListener("click", () => void api.enable(account.slot));
      chips.appendChild(chip);
      continue;
    }

    chip.className = "chip" + (account.slot === state.selectedSlot ? " active" : "");
    chip.title = `${account.label} — Alt+${keyLabel(account.slot)}`;

    const key = document.createElement("span");
    key.className = "key";
    key.textContent = keyLabel(account.slot);

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = account.label;

    chip.appendChild(key);
    chip.appendChild(name);

    if (!account.signedIn) {
      const warn = document.createElement("span");
      warn.className = "warn";
      warn.textContent = "!";
      warn.title = "Not signed in";
      chip.appendChild(warn);
    }

    chip.addEventListener("click", () => void api.select(account.slot));
    chip.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      if (confirm(`Remove slot ${account.slot}? Its saved Twitch session is deleted.`)) {
        void api.remove(account.slot);
      }
    });

    chips.appendChild(chip);
  }
}

function render(state: AppState): void {
  current = state;
  channelName.textContent = state.channel || "—";
  const configured = state.accounts.filter((a) => a.configured).length;
  count.textContent = `${configured} of ${state.accounts.length} accounts`;
  renderActive(state);
  renderChips(state);
}

// --- Settings --------------------------------------------------------------

function showSettings(): void {
  settingsError.classList.add("hidden");
  streamerInput.value = current?.channel ?? "";
  settings.classList.remove("hidden");
  // Without this the dialog renders behind the native stream view.
  void api.setOverlay(true).then(() => {
    streamerInput.focus();
    streamerInput.select();
  });
}

function hideSettings(): void {
  settings.classList.add("hidden");
  void api.setOverlay(false);
}

function saveSettings(): void {
  const raw = streamerInput.value.trim().replace(/^@/, "");
  // Accept a pasted URL as well as a bare username.
  const value = raw.replace(/^(?:https?:\/\/)?(?:www\.)?twitch\.tv\//i, "").split(/[/?#]/)[0] ?? "";

  // Twitch logins: 4–25 chars, letters/digits/underscore.
  if (!/^[a-zA-Z0-9_]{4,25}$/.test(value)) {
    settingsError.textContent =
      "Enter a valid Twitch username (4–25 letters, numbers or underscores).";
    settingsError.classList.remove("hidden");
    return;
  }

  void api.setChannel(value);
  hideSettings();
}

openSettings.addEventListener("click", showSettings);
settingsCancel.addEventListener("click", hideSettings);
settingsSave.addEventListener("click", saveSettings);

streamerInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") saveSettings();
  if (event.key === "Escape") hideSettings();
});

settings.addEventListener("click", (event) => {
  if (event.target === settings) hideSettings();
});

prevButton.addEventListener("click", () => void api.step(-1));
nextButton.addEventListener("click", () => void api.step(1));

api.onState(render);
void api.getState().then(render);
