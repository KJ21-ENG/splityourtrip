import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { useTripStore } from '../src/features/trips/useTripStore';
import { parseUpiReceipt } from '../src/services/upiParser';
import { amountInput, editAmount, reviewAmount, routedAmount, scannedAmount } from '../src/services/receiptAmountReview';

const mockStorage = new Map<string, string>();
jest.mock('react-native', () => ({ Platform: { OS: 'ios' }, Linking: {} }));
jest.mock('expo-location', () => ({}));
jest.mock('../src/lib/storage', () => ({ AppStorage: {
  getItem: async (key: string) => mockStorage.get(key) ?? null,
  setItem: async (key: string, value: string) => { mockStorage.set(key, value); },
} }));
jest.mock('../src/lib/supabase', () => ({ isSupabaseConfigured: false }));
jest.mock('../src/features/auth/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u1' } }) },
}));
jest.mock('../src/features/contacts/useContactsStore', () => ({}));
jest.mock('../src/services/imageUpload', () => ({ persistLocalAttachment: async () => null }));
jest.mock('../src/services/chatOutboxService', () => ({ chatOutbox: { onMessageSent: jest.fn() } }));
jest.mock('../src/services/pushNotificationService', () => ({ sendPushNotificationToMembers: async () => {} }));

const initial = useTripStore.getState();
afterEach(() => {
  useTripStore.setState(initial, true);
  mockStorage.clear();
});

const scan = (token: string) => scannedAmount(parseUpiReceipt('Payment successful\nPaid to Cafe\n' + token));

describe('QA-09 shared and in-trip receipt review', () => {
  test.each(['2500', '7500'])('a replacement scan of %s clears the old amount on both paths', token => {
    const parsed = parseUpiReceipt(token);
    expect(parsed.amountChoicesPaise).toEqual([Number(token) * 100, 50000]);
    const direct = scan(token);
    const routed = routedAmount('123.45', direct.amountChoicesPaise?.join(','));
    for (const draft of [direct, routed]) {
      expect(draft.amount).toBe('');
      expect(draft.amountChoicesPaise).toEqual(parsed.amountChoicesPaise);
      expect(reviewAmount(draft)).toEqual({ amountPaise: undefined, needsChoice: true, canAutoSend: false });
    }
  });

  test('only a confident unedited shortcut can auto-send', () => {
    expect(reviewAmount(scan('₹7500'))).toEqual({ amountPaise: 750000, needsChoice: false, canAutoSend: true });
    expect(reviewAmount(scan('2 500')).amountPaise).toBe(50000);
    for (const text of ['5', '50', '500', '500.25']) {
      expect(reviewAmount(editAmount(scan('7500'), text)).canAutoSend).toBe(false);
      expect(reviewAmount(editAmount(scan('₹7500'), text)).canAutoSend).toBe(false);
    }
    expect(reviewAmount(editAmount(scan('2500'), '23.05')).amountPaise).toBe(2305);
  });

  test.each(['', '0', '-5', '500.123', '5e2', '500xyz', '9007199254740992'])('rejects invalid edit "%s"', value => {
    expect(reviewAmount(editAmount(scan('2500'), value))).toEqual({
      amountPaise: undefined, needsChoice: true, canAutoSend: false,
    });
  });

  test('a malformed route does not revive a previous value', () => {
    for (const choices of ['-50,200', '50000', '1,2,3', '500,500', '50000,abc']) {
      expect(reviewAmount(routedAmount('500', choices)).amountPaise).toBeUndefined();
    }
  });

  test.each([
    ['2500', 0, 250000], ['7500', 1, 50000], ['21,200.51', 0, 2120051], ['21,200.51', 1, 120051],
  ] as [string, number, number][])('saves %s choice %i to the local ledger and split', async (token, index, expected) => {
    const sendMessage = jest.fn(async () => true);
    useTripStore.setState({
      members: [
        { id: 'a', trip_id: 'test', profile_id: 'u1', display_name: 'Alex', role: 'member' },
        { id: 'b', trip_id: 'test', profile_id: 'u2', display_name: 'Bea', role: 'admin' },
      ],
      sendMessage,
    });
    const draft = scan(token);
    const selected = editAmount(draft, amountInput(draft.amountChoicesPaise?.[index]));
    const { amountPaise, canAutoSend } = reviewAmount(selected);
    expect(canAutoSend).toBe(false);
    expect(amountPaise).toBe(expected);
    if (!amountPaise) throw new Error('Expected a reviewed amount');
    const saved = await useTripStore.getState().addExpense({
      tripId: 'test', paidByMemberId: 'a', amountPaise, userId: 'u1', description: 'Cafe',
      paymentMode: 'upi', splitType: 'equal', participantMemberIds: ['a', 'b'],
    });
    expect(saved).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(mockStorage.get('@splityourtrip_local_details_test') || '{}');
    expect(stored.expenses).toHaveLength(1);
    expect(stored.expenses[0]).toMatchObject({
      amount: expected, paid_by: 'a',
      splits: [{ member_id: 'a', amount: Math.ceil(expected / 2) }, { member_id: 'b', amount: Math.floor(expected / 2) }],
    });
  });
});
