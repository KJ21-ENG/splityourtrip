import { beforeEach, expect, jest, test } from '@jest/globals';
import { activateAccount, storageKey } from '../src/lib/accountScope';
import { AppStorage } from '../src/lib/storage';
import { deletedExpenseIdsSet, useTripStore } from '../src/features/trips/useTripStore';
import type { Expense, TripMember } from '../src/types/database';

jest.mock('react-native', () => ({ Platform: { OS: 'ios' }, Linking: {} }));
jest.mock('expo-location', () => ({}));
jest.mock('../src/features/auth/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: mockOwner } }) },
}));
jest.mock('../src/features/contacts/useContactsStore', () => ({}));
jest.mock('../src/services/imageUpload', () => ({ persistLocalAttachment: async () => null }));
jest.mock('../src/services/chatOutboxService', () => ({ chatOutbox: { onMessageSent: jest.fn() } }));
jest.mock('../src/services/pushNotificationService', () => ({ sendPushNotificationToMembers: async () => {} }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: async (k: string) => mockDisk.get(k) ?? null,
  removeItem: async (k: string) => { mockDisk.delete(k); },
  setItem: async (k: string, v: string) => {
    if (mockWriteBlocked?.(k)) throw Error('simulated disk failure');
    mockDisk.set(k,v);
  },
}));
jest.mock('../src/lib/supabase', () => ({
  get isSupabaseConfigured() { return mockOnline; },
  supabase: {
    auth: { getSession: async () => ({ data: { session: { user: { id: mockOwner } } } }) },
    from: (table:string) => mockQuery(table),
  },
}));

const mockDisk = new Map<string,string>();
let mockWriteBlocked: ((key:string)=>boolean) | undefined;
let mockOnline = false;
const uuid = (n:number) => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
let mockOwner = uuid(1);
const from = uuid(2), to = uuid(3), original = uuid(4);
type Row = Record<string,unknown>;
const db: Record<string,Row[]> = {};
let failure = '';
const inserted: Row[] = [];
function mockQuery(table:string) {
  const matches: Array<(r:Row)=>boolean> = [];
  let remove = false;
  function read() { return db[table].filter(r=>matches.every(fn=>fn(r))); }
  const query = {
    select() {return this;},
    eq(key:string,value:string) {matches.push(r=>r[key]===value);return this;},
    in(key:string,values:string[]) {matches.push(r=>values.includes(String(r[key])));return this;},
    ilike() { return this; },
    maybeSingle: async () => ({data:read()[0] || null,error:null}),
    async insert(row:Row) {
      inserted.push(row);
      if (failure==='insert') return {error:{code:'denied'}};
      if (db[table].some(r=>r.id===row.id)) return {error:{code:'23505'}};
      db[table].push(row);
      if (failure==='lost-reply') throw Error('lost insert acknowledgement');
      return {error:null};
    },
    async upsert(rows:Row[]) {
      if (failure==='splits') return {error:{code:'denied'}};
      for(const row of rows) if(!db[table].some(r=>r.id===row.id)) db[table].push(row);
      return {error:null};
    },
    delete(){remove=true;return this;},
    then(done:(value:unknown)=>void) {
      const data=read();
      if (remove && table==='expenses' && failure==='delete') return done({error:{message:'refused'}});
      if (remove && table==='expenses' && failure==='no-rows') return done({data:[],error:null});
      if (remove) {
        db[table]=db[table].filter(r=>!data.includes(r));
        if(table==='expenses') db.expense_splits=db.expense_splits.filter(s=>!data.some(e=>e.id===s.expense_id));
        if(table==='expenses' && failure==='lost-delete-reply') throw Error('lost delete acknowledgement');
      }
      done({data,count:data.length,error:null});
    },
  };
  return query;
}

const members = (trip_id:string):TripMember[] => [
  {id:trip_id===from?uuid(5):uuid(6),trip_id,profile_id:mockOwner,display_name:'Alex',role:'member'},
  {id:trip_id===from?uuid(7):uuid(8),trip_id,profile_id:uuid(9),display_name:'Bea',role:'admin'},
];
const bill:Expense = {
  id:original,trip_id:from,amount:10001,paid_by:uuid(5),description:'Lunch',category:'Food',
  created_at:'2026-12-27',created_by:mockOwner,syncState:'confirmed',
  splits:[{id:uuid(10),expense_id:original,member_id:uuid(7),amount:10001}],
};
const move = {fromTripId:from,toTripId:to,expenseId:original,userId:mockOwner};
const state = useTripStore.getState;
const base = state();
const send = jest.fn(async()=>true);
const key=(trip:string)=>'@splityourtrip_local_details_'+trip;
const disk=(trip:string)=>JSON.parse(mockDisk.get(storageKey(key(trip))!)!) as {expenses:Expense[]};
const retry=()=>state().moveExpenseToTrip(move);
function reopen() {
  // Drop all AppStorage memory fallbacks and restore only persisted rows.
  activateAccount(null);
  activateAccount(mockOwner);
  useTripStore.setState({
    ...base,trips:[from,to].map(id=>({id,name:id,created_by:mockOwner,created_at:'2026-12-27'})),
    expenses:disk(from).expenses,members:members(from),sendMessage:send,fetchTrips:async()=>{},
  },true);
}
beforeEach(async()=>{
  mockOwner=uuid(1);
  activateAccount(mockOwner);
  mockOnline=false;
  failure='';
  mockWriteBlocked=undefined;
  mockDisk.clear();
  send.mockClear();
  inserted.length=0;
  deletedExpenseIdsSet.clear();
  Object.assign(db,{trips:[{id:from},{id:to}],expenses:[{...bill}],expense_splits:[...bill.splits!],trip_messages:[],messages:[]});
  for (const id of [from,to]) await AppStorage.setItem(key(id),JSON.stringify({
    members:members(id),expenses:id===from?[bill]:[],messages:[],
  }));
  reopen();
});

test('restart after destination persistence reuses one charge and one chat card',async()=>{
  useTripStore.setState({deleteExpense:async()=>false});
  expect(await retry()).toBe(false);
  const saved = disk(to).expenses[0];
  expect(saved).toBeDefined();
  reopen();
  expect(await retry()).toBe(true);
  expect(disk(to).expenses.map(e=>e.id)).toEqual([saved.id]);
  expect(disk(from).expenses).toEqual([]);
  expect(send).toHaveBeenCalledTimes(1);
});

test('a failed source write is reported and can be retried without another destination',async()=>{
  mockWriteBlocked=k=>k.endsWith(key(from));
  expect(await retry()).toBe(false);
  expect(disk(from).expenses).toHaveLength(1);
  expect(deletedExpenseIdsSet.has(original)).toBe(false);
  mockWriteBlocked=undefined;
  reopen();
  expect(await retry()).toBe(true);
  expect(disk(to).expenses).toHaveLength(1);
  expect(disk(from).expenses).toEqual([]);
});

test.each(['insert','lost-reply','splits','delete','no-rows'])('cloud failure at %s keeps the source and resumes the same operation',async at=>{
  mockOnline=true;
  failure=at;
  expect(await retry()).toBe(false);
  expect(db.expenses.some(row=>row.id===original)).toBe(true);
  expect(db.expense_splits.some(row=>row.expense_id===original)).toBe(true);
  expect(deletedExpenseIdsSet.has(original)).toBe(false);
  expect(disk(from).expenses).toHaveLength(1);
  failure='';
  reopen();
  expect(await retry()).toBe(true);
  expect(new Set(inserted.map(r=>r.id)).size).toBe(1);
  expect(db.expenses.map(r=>r.id)).toEqual([inserted[0].id]);
  expect(db.expense_splits.map(r=>r.amount).sort()).toEqual([5000,5001]);
  expect(disk(to).expenses.map(e=>e.id)).toEqual([inserted[0].id]);
  expect(disk(from).expenses).toEqual([]);
  expect(send).toHaveBeenCalledTimes(1);
});

test('no write is attempted when recovery IDs cannot be saved',async()=>{
  mockOnline=true;
  mockWriteBlocked=k=>k.includes('expense_move_');
  expect(await retry()).toBe(false);
  expect(inserted).toEqual([]);
  expect(disk(from).expenses).toEqual([bill]);
  expect(disk(to).expenses).toEqual([]);
});

test('after the destination write fails on disk, retry reuses the accepted server IDs',async()=>{
  mockOnline=true;
  mockWriteBlocked=k=>k.endsWith(key(to));
  expect(await retry()).toBe(false);
  expect(db.expenses).toHaveLength(2);
  expect(send).not.toHaveBeenCalled();
  expect(disk(from).expenses).toEqual([bill]);
  mockWriteBlocked=undefined;
  reopen();
  expect(await retry()).toBe(true);
  expect(db.expenses).toHaveLength(1);
  expect(db.expenses[0].id).toBe(inserted[0].id);
  expect(send).toHaveBeenCalledTimes(1);
});

test('a local source write can resume after the server confirmed removal',async()=>{
  mockOnline=true;
  mockWriteBlocked=k=>k.endsWith(key(from));
  expect(await retry()).toBe(false);
  expect(db.expenses.map(e=>e.id)).toEqual([inserted[0].id]);
  expect(disk(from).expenses).toHaveLength(1);
  mockWriteBlocked=undefined;
  reopen();
  expect(await retry()).toBe(true);
  expect(inserted).toHaveLength(1);
  expect(disk(to).expenses).toHaveLength(1);
  expect(disk(from).expenses).toHaveLength(0);
});

test('a changed request or altered destination cannot retire the original',async()=>{
  useTripStore.setState({deleteExpense:async()=>false});
  expect(await retry()).toBe(false);
  reopen();
  expect(await state().moveExpenseToTrip({...move, edits:{
    amountPaise:999,description:'Revised',splitType:'equal',paymentMode:'upi',
    paidByMemberId:uuid(6),participantMemberIds:[uuid(6)],
  }})).toBe(false);
  const target=disk(to);
  target.expenses[0].createToken=uuid(99);
  await AppStorage.setItem(key(to),JSON.stringify(target));
  expect(await retry()).toBe(false);
  expect(disk(from).expenses).toEqual([bill]);
  expect(disk(to).expenses).toHaveLength(1);
});

test('a refresh of the partially created parent can still resume its exact missing splits',async()=>{
  mockOnline=true;
  failure='splits';
  expect(await retry()).toBe(false);
  const parent=inserted[0];
  const meta=JSON.parse(String(parent.merchant_name));
  await AppStorage.setItem(key(to),JSON.stringify({
    members:members(to),expenses:[{...parent,paid_by:meta.payer_id,splits:meta.splits,syncState:'missingSplits'}],
  }));
  failure='';
  reopen();
  expect(await retry()).toBe(true);
  expect(db.expenses.map(e=>e.id)).toEqual([parent.id]);
  expect(db.expense_splits).toHaveLength(2);
});

test('a concurrent source edit cannot be deleted by a retry',async()=>{
  mockOnline=true;
  failure='delete';
  expect(await retry()).toBe(false);
  db.expenses.find(e=>e.id===original)!.amount=50000;
  failure='';
  reopen();
  expect(await retry()).toBe(false);
  expect(db.expenses.find(e=>e.id===original)?.amount).toBe(50000);
  expect(disk(from).expenses).toHaveLength(1);
});

test.each(['original','destination'])('a new dispute on the %s blocks completion on retry',async side=>{
  mockOnline=true;
  failure='delete';
  expect(await retry()).toBe(false);
  const id=side==='original' ? original : inserted[0].id;
  const row=db.expenses.find(e=>e.id===id)!;
  // Older schemas can save dispute state only in merchant metadata.
  row.merchant_name=JSON.stringify({...JSON.parse(String(row.merchant_name ?? '{}')),is_paused:true});
  failure='';
  reopen();
  expect(await retry()).toBe(false);
  expect(db.expenses.some(e=>e.id===original)).toBe(true);
  expect(disk(from).expenses).toEqual([bill]);
  expect(inserted).toHaveLength(1);
});

test('an already disputed cloud original prevents the first insert',async()=>{
  mockOnline=true;
  db.expenses[0].status='disputed';
  expect(await retry()).toBe(false);
  expect(inserted).toEqual([]);
  expect(disk(from).expenses).toEqual([bill]);
});

test('an unavailable cloud original prevents the first destination charge',async()=>{
  mockOnline=true;
  db.expenses=[];
  expect(await retry()).toBe(false);
  expect(inserted).toEqual([]);
  expect(disk(from).expenses).toEqual([bill]);
  expect(disk(to).expenses).toEqual([]);
});

test.each(['deleted','edited split'])('a destination with a %s row cannot replace the original',async change=>{
  mockOnline=true;
  failure='delete';
  expect(await retry()).toBe(false);
  const targetId=inserted[0].id;
  if(change==='deleted') db.expenses=db.expenses.filter(e=>e.id!==targetId);
  else db.expense_splits.find(s=>s.expense_id===targetId)!.amount=123;
  failure='';
  reopen();
  expect(await retry()).toBe(false);
  expect(inserted).toHaveLength(1);
  expect(db.expenses.some(e=>e.id===original)).toBe(true);
  expect(disk(from).expenses).toEqual([bill]);
});

test('a lost delete response leaves the move unresolved without another insert',async()=>{
  mockOnline=true;
  failure='lost-delete-reply';
  expect(await retry()).toBe(false);
  expect(db.expenses.map(e=>e.id)).toEqual([inserted[0].id]);
  failure='';
  reopen();
  expect(await retry()).toBe(false);
  expect(inserted).toHaveLength(1);
  expect(disk(from).expenses).toEqual([bill]);
  expect(disk(to).expenses).toHaveLength(1);
  expect(deletedExpenseIdsSet.has(original)).toBe(false);
});

test('abandoning a different account cannot complete an unfinished move',async()=>{
  mockOnline=true;
  failure='delete';
  expect(await retry()).toBe(false);
  mockOwner=uuid(77);
  activateAccount(mockOwner);
  failure='';
  expect(await retry()).toBe(false);
  expect(db.expenses.some(e=>e.id===original)).toBe(true);
  expect(mockDisk.has(storageKey(key(to))!)).toBe(false);
  expect(inserted).toHaveLength(1);
});
