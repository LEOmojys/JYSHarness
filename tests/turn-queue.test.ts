import assert from "node:assert/strict";
import test from "node:test";
import { TurnQueue } from "../src/server/turnQueue.ts";

test("turn queue: releases in FIFO order, skipping cancelled requests", async () => {
  const queue = new TurnQueue(1);
  const reserve = () => queue.reserve(new AbortController().signal, 1)!;
  assert.equal(reserve().queued, false);
  const first = reserve();
  const cancel = new AbortController();
  const pending = queue.reserve(cancel.signal, 1)!;
  const second = reserve();
  cancel.abort();
  assert.equal(await pending.ready, false);
  assert.equal(queue.reserve(cancel.signal, 1), null);
  const order: number[] = [];
  void first.ready.then(() => order.push(1));
  void second.ready.then(() => order.push(2));
  queue.release();
  await Promise.resolve();
  assert.deepEqual(order, [1]);
  queue.release();
  await Promise.resolve();
  assert.deepEqual(order, [1, 2]);
  queue.release();
  assert.equal(reserve().queued, false);
  queue.release();
});

test("turn queue: both payload and count limits recover after cancellation", async () => {
  const queue = new TurnQueue(1);
  queue.reserve(new AbortController().signal, 1);
  const large = new AbortController();
  const ticket = queue.reserve(large.signal, 64 * 1024 * 1024)!;
  assert.equal(queue.reserve(new AbortController().signal, 1), null);
  large.abort();
  assert.equal(await ticket.ready, false);
  const waiting = Array.from({ length: 32 }, () => new AbortController());
  for (const c of waiting) assert.equal(queue.reserve(c.signal, 1)?.queued, true);
  assert.equal(queue.reserve(new AbortController().signal, 1), null);
  for (const c of waiting) c.abort();
  const next = queue.reserve(new AbortController().signal, 1)!;
  queue.release();
  assert.equal(await next.ready, true);
  queue.release();
});
