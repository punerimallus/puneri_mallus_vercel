// The waiting half of a confirmation box, with no React in it.
//
// `useConfirm()` hands a caller a promise and settles it when a button is pressed. That is the
// one part of the box with a way to go badly wrong: a promise that never settles leaves an
// `await` hanging forever, and the handlers that await this one void passes, admit people
// through a gate and delete someone's complimentary seats. A hung await there is a till that
// stops working mid-queue with no error on screen to explain it.
//
// So the settling lives here, as plain functions over a single slot, and is tested directly.
// The provider keeps one of these in a ref and does nothing else clever.

export interface ConfirmGate {
  /**
   * Begin waiting for an answer.
   *
   * Any question still waiting is answered `false` first. Two boxes cannot be on screen at
   * once, so an unanswered earlier promise could never be settled by a button again — this is
   * what stops it hanging for the life of the page.
   */
  open(): Promise<boolean>;
  /** Answer the current question. Does nothing if there is none, so a stray click is harmless. */
  settle(answer: boolean): void;
  /** Is a question waiting on an answer right now? */
  readonly waiting: boolean;
}

export function createConfirmGate(): ConfirmGate {
  let resolve: ((answer: boolean) => void) | null = null;

  return {
    open(): Promise<boolean> {
      resolve?.(false);
      resolve = null;
      return new Promise<boolean>((r) => {
        resolve = r;
      });
    },
    settle(answer: boolean): void {
      const r = resolve;
      resolve = null;
      r?.(answer);
    },
    get waiting(): boolean {
      return resolve !== null;
    },
  };
}
