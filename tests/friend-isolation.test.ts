import { confirmedViewer } from '../src/services/tripIdentity';
import { fetchFriendsSummaryApi, invalidateFriendsSummaryCache } from '../src/services/friendsApi';
import { useTripStore } from '../src/features/trips/useTripStore';
import { contactForMember, expenseContacts, includesContact, searchContacts } from '../src/services/contactSearch';
import { useContactsStore, deviceContactNamesByPhone } from '../src/features/contacts/useContactsStore';
import type { TripMember } from '../src/types/database';

// The trip store imports map services. These ledger tests run without a native device.
jest.mock('expo-location', () => ({}));
jest.mock('react-native',()=>({}));
jest.mock('expo-contacts',()=>({
  Fields: { Name: 'name', PhoneNumbers: 'phone' },
  getPermissionsAsync: async () => ({status:'granted'}),
  getContactsAsync: () => mockAddressBook(),
}));
jest.mock('../src/lib/storage',()=>({AppStorage:{
  getItem:async (k:string)=>mockCache.get(k)||null,
  setItem:async (k:string,v:string)=>{mockCache.set(k,v);}
}}));
jest.mock('../src/lib/supabase',()=>({isSupabaseConfigured:true,supabase:{from:(table:string)=>mockQuery(table)}}));
jest.mock('../src/features/auth/useAuthStore',()=>({useAuthStore:{getState:()=>({
  user:{id:mockViewer},profile:{id:mockViewer,full_name:'Viewer',phone_number:'0000000001'}
})}}));
jest.mock('../src/services/imageUpload',()=>({}));
jest.mock('../src/services/chatOutboxService',()=>({chatOutbox:{onMessageSent:jest.fn()}}));
jest.mock('../src/services/pushNotificationService',()=>({}));
jest.mock('../src/services/blockService',()=>({parseTripBlockMeta:()=>null,getBilateralBlockedSet:async()=>({
  blockedTripIds:new Set(),blockedUserIds:new Set(),blockedPhones:new Set()
})}));

const mockCache = new Map<string,string>();
const photoId='12345678-1234-4567-8123-123456789012';
const photoUrl='https://example.com/friend.jpg';
type Address = {id:string; name:string; phoneNumbers?:{number:string}[]};
const mockAddressBook=jest.fn<Promise<{data:Address[]}>,[]>();
const mockLinkId='44444444-4444-4444-8444-444444444444';
const mockTripId='55555555-5555-4555-8555-555555555555';
let mockLinkRows: Record<string,unknown>[]=[];
let mockLinkWrites:string[]=[];
let mockDirectory = false;
let mockKind='friend_split';
let mockViewer='owner';
let mockPause:Promise<void>|undefined;
const roster:TripMember[]=[
  {id:'a',trip_id:'t',profile_id:'owner',display_name:'Creator',role:'admin'},
  {id:'b',trip_id:'t',profile_id:'actual',display_name:'Participant',role:'member'},
];
function mockQuery(table:string) {
  const tables:Record<string,any[]>={
    profiles:[{id:photoId,full_name:'Participant',avatar_url:photoUrl}],
    trips:[{id:'t',name:'Split with Participant',trip_type:mockKind,created_by:'owner',friend_id:'outsider'}],
    trip_members:roster,
    expenses:[{id:'e',trip_id:'t',amount:50000,paid_by:'a',category:'Food',description:'Meal',created_at:'2026-01-01'}],
    expense_splits:[{id:'s',expense_id:'e',member_id:'b',amount:50000}],
  };
  if (mockDirectory) {
    const data=Array.from({length:21},(_,i)=>({
      trip:'chat-'+i, id:'person-'+i, name:'Person '+(i%18), amount:10001+i,
    }));
    tables.trips=data.map(c=>({id:c.trip,name:'Split with '+c.name,trip_type:'friend_split',created_by:'owner',friend_id:c.id}));
    tables.trip_members=data.flatMap(c=>[
      {id:'me-'+c.id,trip_id:c.trip,profile_id:'owner',display_name:'Viewer',role:'admin'},
      {id:'peer-'+c.id,trip_id:c.trip,profile_id:c.id,display_name:c.name,role:'member'},
    ]);
    tables.expenses=data.map(c=>({id:'bill-'+c.id,trip_id:c.trip,amount:c.amount,paid_by:'me-'+c.id,category:'Food',description:'Meal'}));
    tables.expense_splits=data.map(c=>({id:'s-'+c.id,expense_id:'bill-'+c.id,member_id:'peer-'+c.id,amount:c.amount}));
  }
  let rows=tables[table]||[];
  let changes:Record<string,unknown> | undefined;
  return {
    update(payload:Record<string,unknown>){changes=payload;rows=table==='trip_members' ? mockLinkRows : [];return this},
    is(k:string,v:null){rows=rows.filter(r=>r[k]===v);return this},
    select(){return this},order(){return this},limit(){return this},
    eq(k:string,v:string){rows=rows.filter(r=>r[k]===v);return this},
    in(k:string,v:string[]){rows=rows.filter(r=>v.includes(r[k]));return this},
    or(filter:string){rows=rows.filter(r=>filter.includes('profile_id.eq.'+r.profile_id));return this},
    async then(done:(value:unknown)=>void){await mockPause;
      if(changes) {
        mockLinkWrites.push(table);
        rows.forEach(r=>Object.assign(r,changes));
      }
      done({data:rows,count:rows.length})}
  };
}
beforeEach(()=>{
  mockLinkRows=[];mockLinkWrites=[];
  mockDirectory=false;mockKind='friend_split';mockViewer='owner';mockPause=undefined;mockCache.clear();
  invalidateFriendsSummaryCache();useContactsStore.getState().clearContacts();
  useTripStore.setState({trips:[],members:[]});
});
test.each([['fresh',0,0],['outsider',0,0],['actual',1,-50000],['owner',1,50000]] as const)(
 'QA-21 %s receives only their own balance',async(uid,n,amount)=>{
  mockViewer=uid;
  const result=await fetchFriendsSummaryApi(uid);
  expect(result.friends).toHaveLength(n);
  expect(result.netOverallPaise).toBe(amount);
});
test.each(['profile_id','user_id'])('Expense resolves the correct profile photo via %s',async(field)=>{
  const original=roster[1];
  try {
    roster[1]={...original,profile_id:undefined,[field]:photoId};
    const result=await fetchFriendsSummaryApi('owner');
    expect(result.friends[0]).toMatchObject({profileId:photoId,avatarUrl:photoUrl});
  } finally { roster[1]=original; }
});
test('no role, phone, conflicting identity, duplicate or invitation substitutes for membership',()=>{
  const member=roster[0];
  for(const rows of [[{...member,phone_number:'0000000001'}],[{...member,user_id:'outsider'}],
    [{...member,profile_id:'outsider',status:'invited' as const}],
    [{...member,profile_id:'outsider'},{...roster[1],user_id:'outsider'}]]){
    expect(confirmedViewer(rows,'outsider')).toBeUndefined();
  }
});
test('a legacy cache and a stale local trip cannot create a friend on a fresh login',async()=>{
  mockViewer='outsider';
  mockCache.set('@splityourtrip_friends_summary_outsider',JSON.stringify({friends:[{id:'stale',name:'Former'}]}));
  mockCache.set('@splityourtrip_local_trips_outsider',JSON.stringify([{id:'t',created_by:'owner',friend_id:'outsider'}]));
  const seen:number[]=[];
  const stop=useContactsStore.subscribe(s=>seen.push(s.contacts.length));
  try {await useContactsStore.getState().fetchFriendsSummary('outsider');} finally {stop()}
  expect(seen.some(n=>n>0)).toBe(false);
  expect(useContactsStore.getState().contacts).toHaveLength(0);
});
test('a response arriving after sign-out cannot repopulate the new account',async()=>{
  let release!:()=>void;
  mockPause=new Promise(resolve=>{release=resolve});
  const request=useContactsStore.getState().fetchFriendsSummary('owner');
  for(let i=0;i<10;i++) await Promise.resolve();
  useContactsStore.getState().clearContacts();
  mockViewer='fresh';
  release();await request;
  expect(useContactsStore.getState().contacts).toHaveLength(0);
  expect(useContactsStore.getState().friendsSummary.netOverallPaise).toBe(0);
});
test('same display name never copies an unrelated phone or chat',async()=>{
  useContactsStore.setState({contacts:[{
    id:'unrelated',profileId:'unrelated',name:'Participant',phoneNumber:'0000000022',
    defaultTripId:'foreign',isRegistered:true
  }]});
  await useContactsStore.getState().fetchFriendsSummary('owner');
  const friend=useContactsStore.getState().contacts[0];
  expect(friend.profileId).toBe('actual');
  expect(friend.phoneNumber).toBeFalsy();
  expect(friend.defaultTripId).toBe('t');
});
test('a verified account cache survives offline while a foreign marker is rejected',async()=>{
  const key='@splityourtrip_friends_summary_owner';
  const cached={friends:[{id:'a',name:'Offline'}],netOverallPaise:50000};
  const sb=require('../src/lib/supabase').supabase;
  const previous=sb.from;
  try {
    sb.from=()=>{throw Error('simulated offline')};
    mockCache.set(key,JSON.stringify({...cached,verifiedFor:'different'}));
    expect((await fetchFriendsSummaryApi('owner')).friends).toHaveLength(0);
    mockCache.set(key,JSON.stringify({...cached,directOnly:true,verifiedFor:'owner'}));
    expect((await fetchFriendsSummaryApi('owner',{forceRefresh:true})).friends).toHaveLength(1);
  } finally {sb.from=previous}
});

test.each(['trip','group','personal'])('a two-person %s named Split with Participant contributes no direct debt',async kind=>{
  mockKind=kind;
  const summary=await fetchFriendsSummaryApi('owner');
  expect(summary.friends).toEqual([]);
  expect(summary.netOverallPaise).toBe(0);
});

test('a verified friend with the viewer’s name retains their own name, chat and debt', async()=>{
  const original=roster[1];
  try {
    roster[1]={...original,display_name:'Viewer'};
    await useContactsStore.getState().fetchFriendsSummary('owner');
    expect(useContactsStore.getState().contacts).toMatchObject([
      {id:'actual',name:'Viewer',defaultTripId:'t',netBalancePaise:50000}
    ]);
  } finally { roster[1]=original; }
});

test('a manual contact without a number is not hidden by a namesake in the summary', async()=>{
  const manual = await useContactsStore.getState().addManualFriend('Participant');
  await useContactsStore.getState().fetchFriendsSummary('owner');
  const rows=searchContacts(useContactsStore.getState().contacts,[],'participant');
  expect(rows.map(row=>row.id)).toEqual(['actual', manual.id]);
  expect(rows[1].defaultTripId).toBeUndefined();
  expect(rows[1].netBalancePaise).toBe(0);
});

test('different profiles sharing a phone never inherit each other’s manual entry or chat',async()=>{
  const old={id:'old',profileId:'old',name:'Pat',phoneNumber:'8000000000',cleanPhone:'8000000000',defaultTripId:'old-chat',isRegistered:true};
  useContactsStore.setState({contacts:[old]});
  const added=await useContactsStore.getState().addManualFriend('Pat',old.phoneNumber,photoId,true);
  expect(added.defaultTripId).toBeUndefined();
  expect(useContactsStore.getState().contacts).toContainEqual(old);
});

test('device entries without numbers keep distinct contact IDs even with identical names', async()=>{
  mockAddressBook.mockResolvedValueOnce({data:[{id:'one',name:'Pat'},{id:'two',name:'Pat'}]});
  await useContactsStore.getState().initContacts(true);
  const rows=searchContacts([],useContactsStore.getState().deviceContacts,'Pat');
  expect(new Set(rows.map(row=>row.id)).size).toBe(2);
});

test('a phone book scan completing after account change cannot relabel the new contacts',async()=>{
  let complete!:(result:{data:Address[]})=>void;
  mockAddressBook.mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve}));
  const loading=useContactsStore.getState().initContacts(true);
  for(let i=0;i<8;i++) await Promise.resolve();
  useContactsStore.getState().clearContacts();
  mockViewer='fresh';
  useContactsStore.setState({contacts:[{id:'new',name:'New',phoneNumber:'8000000000',isRegistered:true}]});
  complete({data:[{id:'old',name:'Former',phoneNumbers:[{number:'8000000000'}]}]});
  await loading;
  expect(useContactsStore.getState().contacts[0].name).toBe('New');
  expect(useContactsStore.getState().deviceContacts).toEqual([]);
  expect(deviceContactNamesByPhone.size).toBe(0);
  expect(mockCache.has('@splityourtrip_device_contacts_name_map')).toBe(false);
});

test.each([undefined,'first'])('a selected registered namesake opens their exact split despite a shared number and hint %s',async(defaultTripId)=>{
  const first='11111111-1111-4111-8111-111111111111';
  const phoneNumber='8000000000';
  const trips=[first,photoId].map((id,i)=>({id:i?'second':'first',name:'Split with Pat',trip_type:'friend_split',created_by:'owner',friend_id:id}));
  const members=trips.flatMap(t=>[
    {id:'me-'+t.id,trip_id:t.id,profile_id:'owner',display_name:'Viewer',role:'admin'},
    {id:'peer-'+t.id,trip_id:t.id,profile_id:t.friend_id,phone_number:phoneNumber,display_name:'Pat',role:'member'},
  ]);
  useTripStore.setState({trips,members} as Pick<ReturnType<typeof useTripStore.getState>,'trips'|'members'>);
  const result=await useTripStore.getState().findOrCreateFriendSplitTrip({id:photoId,profileId:photoId,name:'Pat',phoneNumber,defaultTripId});
  expect(result?.id).toBe('second');
});

test('21 direct ledgers with 18 names keep all balances, member selections and chat destinations',async()=>{
  mockDirectory=true;
  const totals=await useContactsStore.getState().fetchFriendsSummary('owner');
  const {contacts}=useContactsStore.getState();
  expect(new Set(contacts.map(c=>c.name.toLowerCase())).size).toBe(18);
  expect(contacts).toHaveLength(21);
  expect(totals.netOverallPaise).toBe(210231);
  expect(expenseContacts([...contacts,contacts[0]])).toHaveLength(21);
  expect(searchContacts(contacts,[],'person 0').map(c=>c.id)).toEqual(['person-18','person-0']);
  const selected=contacts.find(c=>c.id==='person-0')!;
  const peer={id:'member',user_id:'person-0',display_name:'Person 0'};
  expect(contactForMember(contacts,peer)).toBe(selected);
  expect(includesContact(peer,selected)).toBe(true);
  expect(includesContact(peer,contacts.find(c=>c.id==='person-18')!)).toBe(false);
  expect(contactForMember(contacts,{id:'unknown'})).toBeUndefined();
  expect(contactForMember(contacts,{...peer,profile_id:'person-18'})).toBeUndefined();
  for(const row of contacts) {
    const index=Number(row.id.split('-')[1]);
    expect(row.netBalancePaise).toBe(10001+index);
    expect(row.defaultTripId).toBe('chat-'+index);
    const trip=await useTripStore.getState().findOrCreateFriendSplitTrip(row);
    expect(trip?.id).toBe('chat-'+index);
  }
  mockViewer='fresh';
  useContactsStore.getState().clearContacts();
  await useContactsStore.getState().fetchFriendsSummary('fresh');
  expect(useContactsStore.getState().contacts).toEqual([]);
  expect(await useTripStore.getState().findOrCreateFriendSplitTrip(selected)).toBeNull();
});

test('an old lookup cannot open a chat after an account switch',async()=>{
  mockDirectory=true;
  let release!:()=>void;
  mockPause=new Promise(resolve=>{release=resolve});
  const lookup=useTripStore.getState().findOrCreateFriendSplitTrip({
    id:'person-1',profileId:'person-1',defaultTripId:'chat-1',name:'Person 1'
  });
  mockViewer='fresh';
  useContactsStore.getState().clearContacts();
  release();
  expect(await lookup).toBeNull();
  expect(useTripStore.getState().trips).toHaveLength(0);
});

describe('linking just one of two guests called Pat',()=>{
  const tripId='group';
  const key='@splityourtrip_local_details_'+tripId;
  const target={id:'second',trip_id:tripId,display_name:'Pat',role:'member',is_guest:true} as const;
  const input={tripId,guestName:'Pat',guestMemberId:target.id,contact:{id:photoId,profileId:photoId,name:'Pat Green'}};
  const state=useTripStore.getState;
  const link=()=>state().linkGuestWithContact(input);
  beforeEach(()=>{
    const trip={id:tripId,trip_type:'group',name:'Test',created_at:'2026-12-27',created_by:'owner'} as const;
    const members:TripMember[]=[
      {id:'viewer',profile_id:'owner',trip_id:tripId,display_name:'Viewer',role:'admin'},
      {...target,id:'first'},target,
    ];
    const expenses=['first','second'].map((paid_by,i)=>({
      trip_id:tripId,id:'bill-'+i,paid_by,payerName:'Pat',amount:10001+i,description:'Meal',category:'Food',
      created_at:'2026-12-27',splits:[{id:'share-'+i,member_id:'viewer',amount:10001+i,expense_id:'bill-'+i}]
    }));
    mockCache.set(key,JSON.stringify({members,expenses}));
    useTripStore.setState({trips:[trip],activeTrip:trip,members,expenses});
  });
  test.each([undefined,'wrong'])('without an exact member ID (%s), no guest is changed',async guestMemberId=>{
    const previous=mockCache.get(key);
    expect(await state().linkGuestWithContact({...input,guestMemberId})).toBe(false);
    expect(mockCache.get(key)).toBe(previous);
  });
  test('the selected profile wins over another profile sharing the same number',async()=>{
    const lookup=jest.fn().mockResolvedValue({name:'Pat Other',profileId:'another'});
    const previous=state().findContactByPhone;
    try {
      useTripStore.setState({findContactByPhone:lookup});
      expect(await state().linkGuestWithContact({...input,contact:{...input.contact,phoneNumber:'8000000000'}})).toBe(true);
      expect(lookup).not.toHaveBeenCalled();
      const details=JSON.parse(mockCache.get(key)!);
      expect(details.members[1]).toEqual({...target,id:'first'});
      expect(details.members[2]).toMatchObject({profile_id:photoId,display_name:'Pat Green'});
      expect(details.expenses.map((bill:{payerName:string})=>bill.payerName)).toEqual(['Pat','Pat Green']);
      expect(details.expenses.map((bill:{amount:number})=>bill.amount)).toEqual([10001,10002]);
    } finally {useTripStore.setState({findContactByPhone:previous})}
  });
  test('a stale dialog cannot relink a member to another profile',async()=>{
    expect(await link()).toBe(true);
    const saved=mockCache.get(key);
    expect(await state().linkGuestWithContact({...input,contact:{...input.contact,profileId:'other',id:'other'}})).toBe(false);
    expect(mockCache.get(key)).toBe(saved);
  });
  test('a link cannot duplicate the viewer’s own membership',async()=>{
    const saved=mockCache.get(key);
    expect(await state().linkGuestWithContact({...input,contact:{...input.contact,id:'owner',profileId:'owner'}})).toBe(false);
    expect(mockCache.get(key)).toBe(saved);
  });
});

describe('guest identity checks against a simulated server',()=>{
  const key='@splityourtrip_local_details_'+mockTripId;
  const guest={id:mockLinkId,trip_id:mockTripId,display_name:'Pat',role:'member',is_guest:true} as const;
  const input={tripId:mockTripId,guestName:'Pat',guestMemberId:mockLinkId,contact:{id:photoId,profileId:photoId,name:'Pat Green'}};
  const link=()=>useTripStore.getState().linkGuestWithContact(input);
  beforeEach(()=>{
    const trip={id:mockTripId,trip_type:'group',name:'Test',created_at:'2026-12-27',created_by:'owner'} as const;
    const members:TripMember[]=[
      {id:'viewer',profile_id:'owner',trip_id:mockTripId,display_name:'Viewer',role:'member'},
      {...guest,id:'other-guest'},guest,
    ];
    mockCache.set(key,JSON.stringify({members,expenses:[]}));
    useTripStore.setState({trips:[trip],activeTrip:trip,members,expenses:[]});
    mockLinkRows=members.map(m=>({profile_id:null,user_id:null,...m}));
  });
  test('only the chosen guest in the selected trip changes',async()=>{
    mockLinkRows.push({...mockLinkRows[2],trip_id:'different'});
    expect(await link()).toBe(true);
    expect(mockLinkRows.map(row=>row.profile_id)).toEqual(['owner',null,photoId,null]);
    expect(mockLinkWrites).toEqual(['trip_members','expense_splits']);
  });
  test.each(['profile_id','user_id'])('a concurrent server link in %s blocks all follow-up changes',async(field)=>{
    const before=mockCache.get(key);
    mockLinkRows[2][field]='already-linked';
    expect(await link()).toBe(false);
    expect(mockLinkRows[2][field]).toBe('already-linked');
    expect(mockLinkWrites).toEqual(['trip_members']);
    expect(mockCache.get(key)).toBe(before);
  });
  test('a new chat message arriving while a link is saved survives the response',async()=>{
    let release!:()=>void;
    mockPause=new Promise(resolve=>{release=resolve});
    const result=link();
    for(let i=0;i<8;i++) await Promise.resolve();
    const messages=[{id:'new-card',trip_id:mockTripId}];
    mockCache.set(key,JSON.stringify({...JSON.parse(mockCache.get(key)!),messages}));
    release();
    expect(await result).toBe(true);
    expect(JSON.parse(mockCache.get(key)!).messages).toEqual(messages);
  });
  test('a late reply after switching accounts cannot change the current roster or cache',async()=>{
    let release!:()=>void;
    mockPause=new Promise(resolve=>{release=resolve});
    const result=link();
    for(let i=0;i<8;i++) await Promise.resolve();
    mockViewer='fresh';
    useContactsStore.getState().clearContacts();
    useTripStore.setState({trips:[],members:[],activeTrip:null});
    mockCache.clear();
    release();
    expect(await result).toBe(false);
    expect(mockCache.has(key)).toBe(false);
    expect(useTripStore.getState().members).toEqual([]);
    expect(mockLinkWrites).toEqual(['trip_members']);
  });
});

test('a partial number, different country or shared phone never auto-selects a cached profile',async()=>{
  const first={name:'Pat',id:photoId,profileId:photoId,isRegistered:true,phoneNumber:'+91 80000 00000'};
  const lookup=useTripStore.getState().findContactByPhone;
  useContactsStore.setState({contacts:[first]});
  expect((await lookup('8000000000'))?.profileId).toBe(photoId);
  expect((await lookup('0000'))?.profileId).toBeUndefined();
  expect((await lookup('+1 8000000000'))?.profileId).toBeUndefined();
  useContactsStore.setState({contacts:[first,{...first,id:'two',profileId:'two'}]});
  expect((await lookup('8000000000'))?.profileId).toBeUndefined();
});
