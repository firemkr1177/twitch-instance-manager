import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore, hashPairs } from "./store.ts";
import { LIMITS, type ReviewItem } from "./types.ts";

const item = (id: string, expiresAt: number): ReviewItem => ({
  id, login: "acct", text: `text ${id}`, act: "reply", replyTo: null, context: [], title: null, category: null, createdAt: 0, expiresAt,
});

test("first decision wins and is collected once", async () => {
  const s = new MemoryStore();
  await s.push([item("a", 10_000)]);
  assert.ok(await s.decide("a", "approve", "edited", "sam", 1));
  assert.equal(await s.decide("a", "reject", "", "ali", 2), null);
  const taken = await s.takeDecisions();
  assert.deepEqual(taken.map((d) => [d.id, d.action, d.text, d.by]), [["a", "approve", "edited", "sam"]]);
  assert.deepEqual(await s.takeDecisions(), []);
  assert.equal((await s.log())[0].original, "text a");
});

test("expired and withdrawn items cannot be decided", async () => {
  const s = new MemoryStore();
  await s.push([item("old", 5), item("gone", 10_000)]);
  await s.withdraw(["gone"]);
  assert.deepEqual(await s.pending(10), []);
  assert.equal(await s.decide("old", "approve", "x", "sam", 10), null);
  assert.equal(await s.decide("gone", "approve", "x", "sam", 10), null);
});

test("waiting limit and version", async () => {
  const s = new MemoryStore();
  const v0 = await s.version();
  const ids = Array.from({ length: LIMITS.waitingMax + 3 }, (_, i) => item(`i${i}`, 10_000));
  assert.equal((await s.push(ids)).length, LIMITS.waitingMax);
  assert.ok((await s.version()) > v0);
  assert.deepEqual(await s.push([item("extra", 10_000)]), []);
});

test("reviewers drop off after the online window", async () => {
  const s = new MemoryStore();
  await s.beat("sam", 0);
  assert.deepEqual(await s.reviewers(LIMITS.onlineMs), ["sam"]);
  assert.deepEqual(await s.reviewers(LIMITS.onlineMs + 1), []);
});

test("hash replies read the same in either shape", () => {
  const flat = ["a", '{"x":1}', "b", '{"x":2}'];
  assert.deepEqual(hashPairs(flat), [["a", '{"x":1}'], ["b", '{"x":2}']]);
  assert.deepEqual(hashPairs({ a: '{"x":1}' }), [["a", '{"x":1}']]);
  assert.deepEqual(hashPairs(null), []);
});
