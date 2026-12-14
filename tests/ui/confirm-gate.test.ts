// The waiting half of the confirmation box.
//
// What is being protected here is not the look of the box. Every caller of `useConfirm()` is a
// guard at the top of a handler that voids a pass, admits somebody through a gate, deletes a
// guest's complimentary seats or wipes a drafted mailout:
//
//     if (!(await confirm({ ... }))) return;
//
// If that promise never settles the handler stops dead, with nothing on screen to say why — a
// till that goes quiet mid-queue. So these tests are about one question: can a promise handed
// out here ever fail to settle, and does it ever settle to the wrong answer?

import { describe, it, expect } from 'vitest';
import { createConfirmGate } from '@/lib/confirm-gate';

/** Did this promise settle, and to what? Never await a promise that may hang. */
async function settled<T>(p: Promise<T>): Promise<{ done: boolean; value?: T }> {
  const pending = Symbol('pending');
  const value = await Promise.race([p, Promise.resolve(pending)]);
  return value === pending ? { done: false } : { done: true, value: value as T };
}

describe('the confirmation gate', () => {
  it('starts with nothing waiting', () => {
    expect(createConfirmGate().waiting).toBe(false);
  });

  it('hands back a promise that does not settle on its own', async () => {
    const gate = createConfirmGate();
    const answer = gate.open();
    expect(gate.waiting).toBe(true);
    expect((await settled(answer)).done).toBe(false);
  });

  it('resolves true when they go ahead', async () => {
    const gate = createConfirmGate();
    const answer = gate.open();
    gate.settle(true);
    await expect(answer).resolves.toBe(true);
    expect(gate.waiting).toBe(false);
  });

  it('resolves false when they cancel', async () => {
    const gate = createConfirmGate();
    const answer = gate.open();
    gate.settle(false);
    await expect(answer).resolves.toBe(false);
  });

  // The one that matters: only one box can be on screen, so an earlier promise could never be
  // answered by a button again. Left alone it would hang for the life of the page.
  it('answers an abandoned question rather than leaving it hanging', async () => {
    const gate = createConfirmGate();
    const first = gate.open();
    const second = gate.open();

    await expect(first).resolves.toBe(false);
    expect((await settled(second)).done).toBe(false);

    gate.settle(true);
    await expect(second).resolves.toBe(true);
  });

  it('never leaves a promise unsettled, however many are abandoned', async () => {
    const gate = createConfirmGate();
    const asked = [gate.open(), gate.open(), gate.open(), gate.open()];
    gate.settle(true);

    const results = await Promise.all(asked.map(settled));
    expect(results.every((r) => r.done)).toBe(true);
    // Only the last one was on screen, so only it can have been agreed to.
    expect(results.map((r) => r.value)).toEqual([false, false, false, true]);
  });

  it('ignores a settle with no question waiting, so a stray click is harmless', () => {
    const gate = createConfirmGate();
    expect(() => gate.settle(true)).not.toThrow();
    expect(() => gate.settle(false)).not.toThrow();
    expect(gate.waiting).toBe(false);
  });

  it('cannot answer the same question twice', async () => {
    const gate = createConfirmGate();
    const answer = gate.open();
    gate.settle(false);
    // A second press after the box has gone must not flip a decision already acted on.
    gate.settle(true);
    await expect(answer).resolves.toBe(false);
  });

  it('is reusable: the box is asked again and again over a shift', async () => {
    const gate = createConfirmGate();
    for (const expected of [true, false, true, true, false]) {
      const answer = gate.open();
      gate.settle(expected);
      await expect(answer).resolves.toBe(expected);
      expect(gate.waiting).toBe(false);
    }
  });

  it('keeps two gates independent, so one screen cannot answer another', async () => {
    const a = createConfirmGate();
    const b = createConfirmGate();
    const answerA = a.open();
    const answerB = b.open();

    a.settle(true);
    await expect(answerA).resolves.toBe(true);
    expect((await settled(answerB)).done).toBe(false);

    b.settle(false);
    await expect(answerB).resolves.toBe(false);
  });
});
