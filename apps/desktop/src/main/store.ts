import { app } from "electron";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_SLOTS, type StoredConfig } from "../shared/types";

const DEFAULTS: StoredConfig = { channel: "firemkr", labels: {}, slots: [], autoModeEnabled: false, minInterval: 10, maxInterval: 30 };

export class Store {
  private data: StoredConfig;
  private readonly file: string;

  constructor() {
    this.file = join(app.getPath("userData"), "config.json");
    this.data = this.read();
  }

  private read(): StoredConfig {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<StoredConfig>;
      return {
        channel: typeof raw.channel === "string" ? raw.channel : DEFAULTS.channel,
        labels: raw.labels ?? {},
        // Drop anything out of range rather than trusting the file blindly.
        slots: (raw.slots ?? []).filter(
          (slot) => Number.isInteger(slot) && slot >= 1 && slot <= MAX_SLOTS,
        ),
        autoModeEnabled: typeof raw.autoModeEnabled === "boolean" ? raw.autoModeEnabled : DEFAULTS.autoModeEnabled,
        minInterval: typeof raw.minInterval === "number" ? raw.minInterval : DEFAULTS.minInterval,
        maxInterval: typeof raw.maxInterval === "number" ? raw.maxInterval : DEFAULTS.maxInterval,
      };
    } catch {
      return { ...DEFAULTS };
    }
  }

  private write(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data, null, 2), "utf8");
  }

  get channel(): string {
    return this.data.channel;
  }

  setChannel(channel: string): void {
    this.data.channel = channel.trim().toLowerCase().replace(/^@/, "");
    this.write();
  }

  get autoModeEnabled(): boolean {
    return this.data.autoModeEnabled;
  }

  setAutoModeEnabled(enabled: boolean): void {
    this.data.autoModeEnabled = enabled;
    this.write();
  }

  get minInterval(): number {
    return this.data.minInterval;
  }

  setMinInterval(value: number): void {
    this.data.minInterval = value;
    this.write();
  }

  get maxInterval(): number {
    return this.data.maxInterval;
  }

  setMaxInterval(value: number): void {
    this.data.maxInterval = value;
    this.write();
  }

  get slots(): number[] {
    return [...this.data.slots].sort((a, b) => a - b);
  }

  labelFor(slot: number): string | undefined {
    return this.data.labels[String(slot)];
  }

  setLabel(slot: number, label: string): void {
    this.data.labels[String(slot)] = label;
    this.write();
  }

  /** Claims one specific slot. Returns false if it is taken or out of range. */
  addSlotAt(slot: number): boolean {
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) return false;
    if (this.data.slots.includes(slot)) return false;
    this.data.slots.push(slot);
    this.write();
    return true;
  }

  /** Claims the lowest free slot so removing #3 refills 3, not 13. */
  addSlot(): number | null {
    const taken = new Set(this.data.slots);
    for (let slot = 1; slot <= MAX_SLOTS; slot += 1) {
      if (!taken.has(slot)) {
        this.data.slots.push(slot);
        this.write();
        return slot;
      }
    }
    return null;
  }

  removeSlot(slot: number): void {
    this.data.slots = this.data.slots.filter((candidate) => candidate !== slot);
    delete this.data.labels[String(slot)];
    this.write();
  }
}
