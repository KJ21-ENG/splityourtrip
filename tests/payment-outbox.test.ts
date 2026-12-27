import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { activateAccount } from '../src/lib/accountScope';
import { chatOutbox, type OutboxMessageItem } from '../src/services/chatOutboxService';

const mockStored: Record<string,string>[] = [];
const mockRows: { table: string; row: Record<string,string> }[] = [];
const mockStorage = new Map<string,string>();
const mockUpload = jest.fn(async () => 'https://fixture.invalid/proof.jpg');
const mockPush = jest.fn(async () => {});
const mockInsert = jest.fn(async (table: string, row: Record<string,string>): Promise<{error: {message: string; code?: string} | null}> => {
  mockRows.push({ table, row });
  return { error: null };
});

jest.mock('react-native', () => ({ Platform: { OS: 'web' } }));
jest.mock('../src/lib/storage', () => ({ AppStorage: {
  getItem: async (key: string) => mockStorage.get(key) ?? null,
  setItem: async (key: string, value: string) => { mockStorage.set(key, value); },
} }));
jest.mock('../src/lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: { from: (table: string) => {
    const filters: Record<string,string> = {};
    return {
      insert: (row: Record<string,string>) => mockInsert(table, row),
      select() { return this; },
      eq(field: string, value: string) { filters[field] = value; return this; },
      async maybeSingle() {
        return { data: mockStored.find(row => Object.keys(filters).every(key => row[key] === filters[key])), error: null };
      },
    };
  } },
}));
jest.mock('../src/services/imageUpload', () => ({ uploadImageToSupabase: (...args: []) => mockUpload(...args) }));
jest.mock('../src/services/pushNotificationService', () => ({ sendPushNotificationToMembers: () => mockPush() }));

const item: OutboxMessageItem = {
  id: 'card', tripId: 'fixture', senderId: 'alex', senderName: 'Alex', chatType: 'group',
  type: 'payment_claim', text: 'Sent a payment', createdAt: '2026-12-27T00:00:00Z', status: 'queued', retryCount: 0,
  payload: {
    type: 'payment_claim', tripId: 'fixture', payerId: 'alex', receiverId: 'bea', amountPaise: 10001,
    status: 'pending', claimId: 'one', note: 'Dinner', paymentMode: 'upi',
  },
};

async function send(data: OutboxMessageItem) {
  await chatOutbox.enqueue({ ...data });
  await jest.advanceTimersByTimeAsync(0);
}

beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockStorage.clear();
  mockRows.length = 0;
  mockStored.length = 0;
  activateAccount('alex');
  await jest.advanceTimersByTimeAsync(0);
});

afterEach(() => {
  activateAccount(null);
  jest.useRealTimers();
});

describe('payment proof in the chat outbox', () => {
  test.each(['payment_claim','payment_settlement'] as const)('keeps a %s actionable in both message formats', async type => {
    const payload = { ...item.payload, type, ...(type === 'payment_settlement' ? { status: 'accepted', expense_id: 'expense' } : {}) };
    const remoteUrl = 'https://fixture.invalid/already-uploaded.jpg';
    await send({ ...item, type, payload, mediaData: {type: 'image', remoteUrl, name: 'proof.jpg'} });
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockRows.map(r => r.table)).toEqual(['trip_messages', 'messages']);
    for (const {row} of mockRows) {
      expect(JSON.parse(row.message || row.content)).toMatchObject({
        ...payload, mediaUrl: remoteUrl, screenshotUrl: remoteUrl, chat_type: 'group',
      });
    }
    expect(chatOutbox.getQueue()).toHaveLength(0);
  });

  test('a delayed upload replaces local proof paths before sending', async () => {
    const localUri = 'file:///private/fixture.jpg';
    await send({
      ...item, payload: { ...item.payload, mediaUrl: localUri, screenshotUrl: localUri, screenshot_url: localUri },
      mediaData: { type: 'image', localUri },
    });
    expect(mockUpload).toHaveBeenCalledTimes(1);
    expect(mockRows).toHaveLength(2);
    expect(JSON.stringify(mockRows)).not.toContain(localUri);
    expect(JSON.parse(mockRows[0].row.message)).toMatchObject({ ...item.payload, screenshotUrl: 'https://fixture.invalid/proof.jpg' });
  });

  test('plain photos keep their image type and claims without a proof keep their fields', async () => {
    await send({ ...item, type: 'image', payload: undefined, mediaData: { type: 'image', remoteUrl: 'https://fixture.invalid/photo.jpg' } });
    await send({ ...item, id: 'no-proof' });
    expect(JSON.parse(mockRows[0].row.message)).toMatchObject({ type: 'image', media_url: 'https://fixture.invalid/photo.jpg' });
    expect(JSON.parse(mockRows[2].row.message)).toMatchObject(item.payload);
  });
});

describe('payment delivery acknowledgements', () => {
  test('both writes rejected keeps the claim queued and withholds success until retry', async () => {
    const sent = jest.fn();
    const unsubscribe = chatOutbox.onMessageSent(sent);
    const denied = { error: { message: 'write rejected', code: '42501' } };
    mockInsert.mockResolvedValueOnce(denied).mockResolvedValueOnce(denied);
    try {
      await send(item);
      expect(sent).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalled();
      expect(chatOutbox.getItem(item.id)).toMatchObject({ status: 'queued', retryCount: 1 });
      expect(JSON.parse(mockStorage.get('@splityourtrip_chat_outbox_queue_v1')!)[0].id).toBe(item.id);
      chatOutbox.retryNow(item.id);
      await jest.advanceTimersByTimeAsync(0);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(chatOutbox.getQueue()).toHaveLength(0);
    } finally { unsubscribe(); }
  });

  test('a failed fallback does not drop a payment or prevent an unrelated message', async () => {
    mockInsert.mockResolvedValueOnce({ error: {message: 'write rejected'} }).mockRejectedValueOnce(new Error('unavailable'));
    await send(item);
    expect(chatOutbox.getItem(item.id)?.status).toBe('queued');
    mockInsert.mockResolvedValueOnce({ error: {message: 'still denied'} }).mockRejectedValueOnce(new Error('unavailable'));
    await send({ ...item, id: 'next', text: 'hello', type: 'text', payload: undefined });
    expect(chatOutbox.getQueue().map(row => row.id)).toEqual(['card']);
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  test('either successful write is sufficient to acknowledge once', async () => {
    mockInsert.mockResolvedValueOnce({error: null}).mockRejectedValueOnce(new Error('no legacy table'));
    await send(item);
    mockInsert.mockResolvedValueOnce({error: {message: 'missing primary table'}}).mockResolvedValueOnce({error: null});
    await send({ ...item, id: 'other' });
    expect(mockPush).toHaveBeenCalledTimes(2);
    expect(chatOutbox.getQueue()).toHaveLength(0);
  });
});

test.each(['alex', 'other'])('a duplicate ID is acknowledged only for the same sender and trip (%s)', async sender => {
  const duplicate = { error: { message: 'duplicate', code: '23505' } };
  mockInsert.mockResolvedValueOnce(duplicate).mockResolvedValueOnce(duplicate);
  mockStored.push({ id: item.id, sender_id: sender, trip_id: 'fixture' },
    { id: item.id, sender_id: 'alex', trip_id: 'other-trip' });
  await send(item);
  expect(chatOutbox.getQueue()).toHaveLength(sender === 'alex' ? 0 : 1);
  expect(mockPush).not.toHaveBeenCalled();
});

test('a cancelled payment cannot be sent after its proof finishes uploading', async () => {
  let complete!: (url: string) => void;
  mockUpload.mockImplementationOnce(() => new Promise<string>(resolve => { complete = resolve; }));
  await send({ ...item, mediaData: { type: 'image', localUri: 'file:///proof.jpg' } });
  expect(chatOutbox.getItem(item.id)?.status).toBe('uploading');
  await chatOutbox.remove(item.id);
  complete('https://fixture.invalid/proof.jpg');
  await jest.advanceTimersByTimeAsync(0);
  expect(mockInsert).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
  expect(chatOutbox.getQueue()).toHaveLength(0);
});
