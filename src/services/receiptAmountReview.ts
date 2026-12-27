import type { ParsedPayment } from './upiParser';
import { inputPaise } from './split';

export type AmountChoices = NonNullable<ParsedPayment['amountChoicesPaise']>;

export interface ReceiptAmountDraft {
  amount: string;
  amountChoicesPaise?: AmountChoices;
  allowAutoSend?: boolean;
}

// Exact editable decimal text, without grouping or a currency symbol.
export function amountInput(paise?: number): string {
  if (!paise || !Number.isSafeInteger(paise) || paise < 0) return '';
  const digits = String(paise).padStart(3, '0');
  return digits.endsWith('00') ? digits.slice(0, -2) : digits.slice(0, -2) + '.' + digits.slice(-2);
}

export function scannedAmount(parsed: ParsedPayment): ReceiptAmountDraft {
  if (parsed.amountChoicesPaise) {
    return { amount: '', amountChoicesPaise: parsed.amountChoicesPaise };
  }
  return { amount: amountInput(parsed.amountPaise), allowAutoSend: parsed.confidence.amount >= 0.85 };
}

// Router params are strings. Never accept an old prefill alongside unresolved choices.
export function routedAmount(amount?: string, choices?: string): ReceiptAmountDraft {
  if (choices === undefined) return { amount: amount || '' };
  if (typeof choices === 'string' && /^\d+,\d+$/.test(choices)) {
    const [first, second] = choices.split(',').map(Number);
    if (first !== second && amountInput(first) && amountInput(second)) {
      return { amount: '', amountChoicesPaise: [first, second] };
    }
  }
  return { amount: '' };
}

export function editAmount(draft: ReceiptAmountDraft, amount: string): ReceiptAmountDraft {
  // Editing, including picking a suggestion, must never trigger a shortcut on the first keystroke.
  return { amount, amountChoicesPaise: draft.amountChoicesPaise };
}

export function reviewAmount(draft: ReceiptAmountDraft) {
  const paise = inputPaise(draft.amount);
  const valid = paise > 0 && Number.isSafeInteger(paise);
  return {
    amountPaise: valid ? paise : undefined,
    needsChoice: !!draft.amountChoicesPaise && !valid,
    canAutoSend: valid && !!draft.allowAutoSend && !draft.amountChoicesPaise,
  };
}
