// Compiled with `module: none`, so this file must stay import-free: the
// output is a classic script, which is the only kind Chromium will load from
// a file:// page.

interface AccountSlot {
  slot: number;
  label: string;
  login: string | null;
  signedIn: boolean;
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
  remove(slot: number): Promise<void>;
  rename(slot: number, label: string): Promise<void>;
  login(slot: number): Promise<void>;
  signOut(slot: number): Promise<void>;
  setChannel(channel: string): Promise<void>;
  onState(handler: (state: AppState) => void): void;
}

const api = (window as unknown as { api: Api }).api;

const chips = document.getElementById("chips") as HTMLDivElement;
const active = document.getElementById("active") as HTMLDivElement;
const channelInput = document.getElementById("channel-input") as HTMLInputElement;
const channelForm = document.getElementById("channel-form") as HTMLFormElement;
const prevButton = document.getElementById("prev") as HTMLButtonElement;
const nextButton = document.getElementById("next") as HTMLButtonElement;

const MAX_SLOTS = 12;

/** Slots 1–9 use their digit; 10, 11, 12 use 0, -, = . */
function keyLabel(slot: number): string {
  if (slot <= 9) return String(slot);
  if (slot === 10) return "0";
  if (slot === 11) return "-";
  return "=";
}

function renderActive(state: AppState): void {
  active.innerHTML = "";
  const account = state.accounts.find((a) => a.slot === state.selectedSlot);

  if (!account) {
    const empty = document.createElement("span");
    empty.className = "empty";
    empty.textContent =
      state.accounts.length === 0 ? "No accounts yet — add one" : "No account selected";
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

function renderChips(state: AppState): void {
  chips.innerHTML = "";

  for (const account of state.accounts) {
    const chip = document.createElement("button");
    chip.className = "chip" + (account.slot === state.selectedSlot ? " active" : "");
    chip.title = `${account.label} — Alt+${keyLabel(account.slot)}`;

    const key = document.createElement("span");
    key.className = "key";
    key.textContent = keyLabel(account.slot);

    const name = document.createElement("span");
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

  if (state.accounts.length < MAX_SLOTS) {
    const add = document.createElement("button");
    add.className = "chip add";
    add.textContent = "+ account";
    add.addEventListener("click", () => void api.add());
    chips.appendChild(add);
  }
}

function render(state: AppState): void {
  if (document.activeElement !== channelInput) channelInput.value = state.channel;
  renderActive(state);
  renderChips(state);
}

channelForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = channelInput.value.trim();
  if (value) void api.setChannel(value);
});

prevButton.addEventListener("click", () => void api.step(-1));
nextButton.addEventListener("click", () => void api.step(1));

api.onState(render);
void api.getState().then(render);
