import { describe, expect, test } from '@jest/globals';
import { paymentAmount, paymentClaimFields, paymentParties, pendingClaimForReceiver, reserveClaimResponse } from '../src/services/paymentClaim';
import type { TripMember, TripMessage } from '../src/types/database';

const members: TripMember[] = ['Alex', 'Pat', 'Pat'].map((display_name, i) => ({
  trip_id: 'trip', id: 'm' + i, profile_id: 'p' + i, display_name, status: 'accepted', role: i === 2 ? 'admin' : 'member',
  phone_number: i ? '0000000001' : '0000000002',
}));
const data = { ...paymentClaimFields(members[0], members[1], 10001, 'claim1'), receiverName: 'Pat', receiverPhone: '0000000001' };
const card = (override: Record<string, unknown> = {}): TripMessage => ({
  id: 'message', trip_id: 'trip', sender_id: 'p0', created_at: '2026-12-27',
  content: JSON.stringify({ ...data, ...override }),
});

describe('claim routing and receiver identity', () => {
  test('uses the Requests message type and the intended ledger and participant IDs', () => {
    expect(data).toMatchObject({
      type: 'payment_claim', tripId: 'trip', payerId: 'p0', payerMemberId: 'm0',
      receiverId: 'p1', receiverMemberId: 'm1', amountPaise: 10001, status: 'pending',
    });
    expect(paymentParties(members, 'trip', 'p0', 'm1')).toEqual({ payer: members[0], receiver: members[1] });
  });

  test('a matching name, phone or admin role does not permit decisions', () => {
    expect(pendingClaimForReceiver(card(), 'trip', members, 'p1')?.amountPaise).toBe(10001);
    for (const viewer of ['p0', 'p2', 'outsider']) {
      expect(pendingClaimForReceiver(card(), 'trip', members, viewer)).toBeUndefined();
    }
    expect(pendingClaimForReceiver(card({ type: 'payment_settlement' }), 'trip', members, 'p1')).toBeDefined();
  });

  test.each([
    { tripId: 'personal' }, { payerId: 'p2' }, { payerMemberId: 'm2' }, { receiverMemberId: 'm2' },
    { receiverId: 'p2' }, { receiverId: undefined, receiverMemberId: undefined },
    { status: 'accepted' }, { status: 'rejected' }, { expense_id: 'already-linked' },
    { amountPaise: 0 }, { amountPaise: 100.5 }, { amountPaise: '100' },
  ])('rejects a conflicting or invalid claim %j', override => {
    expect(pendingClaimForReceiver(card(override), 'trip', members, 'p1')).toBeUndefined();
  });

  test('a forwarded copy cannot change a different ledger', () => {
    expect(pendingClaimForReceiver({ ...card(), trip_id: 'personal' }, 'personal', members, 'p1')).toBeUndefined();
    expect(pendingClaimForReceiver({ ...card(), sender_id: 'p2' }, 'trip', members, 'p1')).toBeUndefined();
    expect(pendingClaimForReceiver(card(), 'trip', [...members, members[1]], 'p1')).toBeUndefined();
  });

  test('does not guess the first person in the trip, including stale selections', () => {
    expect(paymentParties(members, 'trip', 'p0', 'missing')).toBeUndefined();
    expect(paymentParties(members, 'trip', 'p0', 'm0')).toBeUndefined();
    expect(paymentParties(members, 'trip', 'p0', undefined, true)).toBeUndefined();
    expect(paymentParties(members.slice(1), 'trip', 'p0', 'm1')).toBeUndefined();
    expect(paymentParties(members.slice(0, 2), 'trip', 'p0', undefined, true)?.receiver).toEqual(members[1]);
  });

  test('double taps and stale confirmations cannot post the same decision twice', () => {
    const current = { members, messages: [card()] };
    const reserve = () => reserveClaimResponse(card(), current, 'trip', 'p1');
    const decision = reserve();
    expect(decision).toBeDefined();
    expect(reserve()).toBeUndefined();
    decision?.release();
    for (const changed of [{ status: 'accepted' }, { amountPaise: 30000 }, { claimId: 'claim2' }]) {
      current.messages = [card(changed)];
      expect(reserve()).toBeUndefined();
    }
  });

  test('preserves paise and rejects malformed or fractional-paise text', () => {
    expect(paymentAmount('100.01')).toBe(10001);
    expect(paymentAmount('0.01')).toBe(1);
    for (const input of ['100.019', '100xyz', '-20', '1e3', '0', 'Infinity']) {
      expect(paymentAmount(input)).toBeUndefined();
    }
  });
});
