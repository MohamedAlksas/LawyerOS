import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  isUncertainMutationOutcome,
  useAccessibleModal,
} from '@/components/productivity/productivity-ui-types';

export function hearingDraftOwner(actorId: string, command: 'cancel' | 'reschedule', hearingId: string) {
  return `${actorId}:${command}-hearing${hearingId}`;
}

export function isUncertainHearingOutcome(code?: string): boolean {
  return isUncertainMutationOutcome(code);
}

/**
 * Shared modal lifecycle: initial focus, locking #app-shell-content via inert/aria-hidden,
 * Escape close, and focus trapping including anchor recovery links.
 */
export function useHearingModalEffects(options: {
  isOpen: boolean;
  isSubmitting?: boolean;
  hasPending: boolean;
  onClose: () => void;
  dialogRef: RefObject<HTMLDivElement | null>;
  initialFocusRef: RefObject<HTMLElement | null>;
}) {
  useAccessibleModal(options);
}

export function renderHearingModalPortal(node: ReactNode) {
  if (typeof document === 'undefined') return null;
  return createPortal(node, document.getElementById('app-shell-modal-root') ?? document.body);
}
