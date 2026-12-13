import { Redis } from "@upstash/redis";
import { LIMITS, type Action, type Decision, type LogEntry, type ReviewItem } from "./types.ts";

/**
 * Where waiting messages live between the desktop app and the reviewers.
 *
 * Production is Upstash Redis (Vercel Marketplace). Without its environment
 * variables, local development falls back to memory so the page can be tried
 * with `npm run dev` and nothing else. Production refuses to start without it:
 * memory on a serverless platform is per instance, and messages would vanish.
 *
 * Every change bumps one counter, `ver`. Both the desktop app and the page send
 * the last value they saw, so an idle poll costs one read.
 */
export interface Store {
  version(): Promise<number>;
  /** Adds items up to the waiting limit. Returns the ids it took. */
  push(items: ReviewItem[]): Promise<string[]>;
  withdraw(ids: string[]): Promise<void>;
  pending(now: number): Promise<ReviewItem[]>;
  /** First decision wins. Null when the item was already decided, withdrawn or expired. */
  decide(id: string, action: Action, text: string, by: string, now: number): Promise<ReviewItem | null>;
  /** Decisions the desktop app has not collected yet. Collecting removes them. */
  takeDecisions(): Promise<Decision[]>;
  log(): Promise<LogEntry[]>;
  beat(name: string, now: number): Promise<void>;
  reviewers(now: number): Promise<string[]>;
  /** Counts a failed sign-in and returns the count in the current window. */
  failedLogin(ip: string): Promise<number>;
  failedLogins(ip: string): Promise<number>;
}

const K = {
  ver: "tim:ver",
  pending: "tim:pending",
  item: (id: string) => `tim:item:${id}`,
  decisions: "tim:decisions",
  log: "tim:log",
  reviewers: "tim:reviewers",
  fail: (ip: string) => `tim:fail:${ip}`,
};

/** Kept a minute past expiry so a late decision still finds the text. */
const ITEM_GRACE_MS = 60_000;

function logEntry(item: ReviewItem, decision: Decision): LogEntry {
  return { id: item.id, login: item.login, action: decision.action, original: item.text, text: decision.text, by: decision.by, at: decision.at };
}

/**
 * HGETALL's answer as [field, value] pairs. With automatic parsing off the
 * client hands back Redis's flat [field, value, field, value] list instead of
 * an object; accept either.
 */
export function hashPairs(raw: unknown): [string, string][] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    const out: [string, string][] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) out.push([String(raw[i]), String(raw[i + 1])]);
    return out;
  }
  return Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
}

class RedisStore implements Store {
  // JSON is handled here, not by the client: its automatic parsing turns a
  // reviewer called "007" into the number 7.
  private r: Redis;
  constructor(r: Redis) {
    this.r = r;
  }

  async version(): Promise<number> {
    return Number((await this.r.get<string>(K.ver)) ?? 0);
  }

  async push(items: ReviewItem[]): Promise<string[]> {
    if (items.length === 0) return [];
    const room = LIMITS.waitingMax - (await this.r.zcard(K.pending));
    const accepted = items.slice(0, Math.max(0, room));
    if (accepted.length === 0) return [];
    const p = this.r.pipeline();
    for (const item of accepted) {
      p.set(K.item(item.id), JSON.stringify(item), { px: Math.max(1_000, item.expiresAt - Date.now()) + ITEM_GRACE_MS });
      p.zadd(K.pending, { score: item.expiresAt, member: item.id });
    }
    p.incr(K.ver);
    await p.exec();
    return accepted.map((item) => item.id);
  }

  async withdraw(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const removed = await this.r.zrem(K.pending, ...ids);
    if (removed === 0) return;
    const p = this.r.pipeline();
    p.del(...ids.map(K.item));
    p.incr(K.ver);
    await p.exec();
  }

  async pending(now: number): Promise<ReviewItem[]> {
    await this.r.zremrangebyscore(K.pending, "-inf", now);
    const ids = await this.r.zrange<string[]>(K.pending, 0, -1);
    if (ids.length === 0) return [];
    const raw = await this.r.mget<(string | null)[]>(...ids.map(K.item));
    return raw.filter((v): v is string => v !== null).map((v) => JSON.parse(v) as ReviewItem);
  }

  async decide(id: string, action: Action, text: string, by: string, now: number): Promise<ReviewItem | null> {
    // ZREM is the lock: with several reviewers, exactly one of them removes it.
    if ((await this.r.zrem(K.pending, id)) === 0) return null;
    const raw = await this.r.get<string>(K.item(id));
    if (raw === null) return null;
    const item = JSON.parse(raw) as ReviewItem;
    const decision: Decision = { id, action, text, by, at: now };
    const p = this.r.pipeline();
    // Written before the counter moves, so anyone who sees the new version can read it.
    p.hset(K.decisions, { [id]: JSON.stringify(decision) });
    p.lpush(K.log, JSON.stringify(logEntry(item, decision)));
    p.ltrim(K.log, 0, LIMITS.logSize - 1);
    p.del(K.item(id));
    p.incr(K.ver);
    await p.exec();
    return item;
  }

  async takeDecisions(): Promise<Decision[]> {
    const pairs = hashPairs(await this.r.hgetall(K.decisions));
    if (pairs.length === 0) return [];
    await this.r.hdel(K.decisions, ...pairs.map(([id]) => id));
    return pairs.map(([, value]) => JSON.parse(value) as Decision);
  }

  async log(): Promise<LogEntry[]> {
    const raw = await this.r.lrange<string>(K.log, 0, LIMITS.logSize - 1);
    return raw.map((v) => JSON.parse(v) as LogEntry);
  }

  async beat(name: string, now: number): Promise<void> {
    const p = this.r.pipeline();
    p.zadd(K.reviewers, { score: now, member: name });
    p.zremrangebyscore(K.reviewers, "-inf", now - 10 * 60_000);
    await p.exec();
  }

  async reviewers(now: number): Promise<string[]> {
    return this.r.zrange<string[]>(K.reviewers, now - LIMITS.onlineMs, "+inf", { byScore: true });
  }

  async failedLogin(ip: string): Promise<number> {
    const count = await this.r.incr(K.fail(ip));
    if (count === 1) await this.r.expire(K.fail(ip), LIMITS.failedLoginWindowS);
    return count;
  }

  async failedLogins(ip: string): Promise<number> {
    return Number((await this.r.get<string>(K.fail(ip))) ?? 0);
  }
}

/** Development only. Same behaviour as RedisStore, one process. */
export class MemoryStore implements Store {
  private ver = 0;
  private items = new Map<string, ReviewItem>();
  private decisions = new Map<string, Decision>();
  private entries: LogEntry[] = [];
  private seen = new Map<string, number>();
  private fails = new Map<string, { count: number; until: number }>();

  async version(): Promise<number> {
    return this.ver;
  }

  async push(items: ReviewItem[]): Promise<string[]> {
    const room = LIMITS.waitingMax - this.items.size;
    const accepted = items.slice(0, Math.max(0, room));
    if (accepted.length === 0) return [];
    for (const item of accepted) this.items.set(item.id, item);
    this.ver += 1;
    return accepted.map((item) => item.id);
  }

  async withdraw(ids: string[]): Promise<void> {
    let removed = 0;
    for (const id of ids) if (this.items.delete(id)) removed += 1;
    if (removed > 0) this.ver += 1;
  }

  async pending(now: number): Promise<ReviewItem[]> {
    for (const [id, item] of this.items) if (item.expiresAt <= now) this.items.delete(id);
    return [...this.items.values()].sort((a, b) => a.expiresAt - b.expiresAt);
  }

  async decide(id: string, action: Action, text: string, by: string, now: number): Promise<ReviewItem | null> {
    const item = this.items.get(id);
    if (!item || item.expiresAt <= now) return null;
    this.items.delete(id);
    const decision: Decision = { id, action, text, by, at: now };
    this.decisions.set(id, decision);
    this.entries = [logEntry(item, decision), ...this.entries].slice(0, LIMITS.logSize);
    this.ver += 1;
    return item;
  }

  async takeDecisions(): Promise<Decision[]> {
    const out = [...this.decisions.values()];
    this.decisions.clear();
    return out;
  }

  async log(): Promise<LogEntry[]> {
    return [...this.entries];
  }

  async beat(name: string, now: number): Promise<void> {
    this.seen.set(name, now);
  }

  async reviewers(now: number): Promise<string[]> {
    return [...this.seen].filter(([, at]) => at >= now - LIMITS.onlineMs).map(([name]) => name);
  }

  async failedLogin(ip: string): Promise<number> {
    const now = Date.now();
    const entry = this.fails.get(ip);
    const next = entry && entry.until > now ? { count: entry.count + 1, until: entry.until } : { count: 1, until: now + LIMITS.failedLoginWindowS * 1000 };
    this.fails.set(ip, next);
    return next.count;
  }

  async failedLogins(ip: string): Promise<number> {
    const entry = this.fails.get(ip);
    return entry && entry.until > Date.now() ? entry.count : 0;
  }
}

const globalStore = globalThis as unknown as { __timStore?: Store };

/** The configured store. Throws in production when Redis is not connected. */
export function getStore(): Store {
  if (globalStore.__timStore) return globalStore.__timStore;
  // The Vercel Marketplace integration names them KV_*; a hand-made Upstash database UPSTASH_*.
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (url && token) {
    globalStore.__timStore = new RedisStore(new Redis({ url, token, automaticDeserialization: false }));
  } else if (process.env.NODE_ENV === "production") {
    throw new Error("Redis is not connected. Add Upstash for Redis to this Vercel project.");
  } else {
    globalStore.__timStore = new MemoryStore();
  }
  return globalStore.__timStore;
}
