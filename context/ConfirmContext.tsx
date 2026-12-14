"use client";

// The app's own confirmation box, available the way native confirm() was.
//
// TribeConfirm has always existed, but it is a controlled component: using it means holding the
// pending item in state, a boolean for the box, and a JSX block, in every screen that asks a
// question. That is why six admin screens never adopted it and kept calling confirm() instead —
// and confirm() renders as "localhost:3000 says" over a box office counter with the guest
// standing at it, which reads as something broken rather than as a decision being made.
//
// So this hands back the shape confirm() had — ask, wait, get a yes or no — and renders the real
// box behind it. A call site keeps its own control flow exactly as it was:
//
//     if (!(await confirm({ title: 'Void this pass?' }))) return;
//
// WHY A PROMISE AND NOT A CALLBACK: every one of these call sites is a guard at the top of a
// handler that returns early on 'no'. A callback would mean inverting each of them into a
// continuation, which is a real change to code that voids tickets and admits people. The promise
// keeps the diff to one line per site and the logic identical.

import React, { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import TribeConfirm from '@/components/TribeConfirm';
import { createConfirmGate } from '@/lib/confirm-gate';

export interface ConfirmRequest {
  title: string;
  /** The one-liner under the title. */
  message?: string;
  /** 'danger' (default) shouts in red; 'action' is calmer, for a constructive step. */
  tone?: 'danger' | 'action';
  confirmLabel?: string;
  cancelLabel?: string;
  /** Rich detail under the message — an address, a breakdown, what will change. */
  detail?: ReactNode;
}

interface ConfirmContextType {
  /** Resolves true if they went ahead, false if they cancelled or dismissed it. */
  confirm: (request: ConfirmRequest) => Promise<boolean>;
}

const ConfirmContext = createContext<ConfirmContextType | undefined>(undefined);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  // The request is deliberately NOT cleared when the box closes: it animates out over a couple
  // of hundred milliseconds, and clearing it would blank the guest's name mid-exit.
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  // The waiting itself is plain functions, tested in tests/ui/confirm-gate.test.ts.
  const gate = useRef(createConfirmGate());

  const confirm = useCallback((next: ConfirmRequest) => {
    setRequest(next);
    setIsOpen(true);
    return gate.current.open();
  }, []);

  const settle = (answer: boolean) => {
    setIsOpen(false);
    gate.current.settle(answer);
  };

  return (
    <ConfirmContext.Provider value={{ confirm }}>
      {children}
      <TribeConfirm
        isOpen={isOpen}
        title={request?.title || ''}
        message={request?.message}
        tone={request?.tone}
        confirmLabel={request?.confirmLabel}
        cancelLabel={request?.cancelLabel}
        onConfirm={() => settle(true)}
        onCancel={() => settle(false)}
      >
        {request?.detail}
      </TribeConfirm>
    </ConfirmContext.Provider>
  );
}

export const useConfirm = () => {
  const context = useContext(ConfirmContext);
  if (!context) throw new Error('useConfirm must be used within a ConfirmProvider');
  return context.confirm;
};
