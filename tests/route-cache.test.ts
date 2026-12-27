import {getTripRouteMeta,saveTripRouteMeta,normalizeRouteStops} from '../src/services/tripRouteService';

const mockDisk = new Map<string,string>();
jest.mock('../src/lib/storage',()=>({AppStorage:{
  getItem:async(key:string)=>mockDisk.get(key),
  setItem:async(key:string,value:string)=>mockDisk.set(key,value),
}}));
jest.mock('react-native',()=>({}));
jest.mock('expo-location',()=>({}));

test('missing destination coordinates stay absent after saving an empty route',async()=>{
  await saveTripRouteMeta('test',{route_stops:[]});
  expect(await getTripRouteMeta('test')).toMatchObject({
    destination_latitude:null,destination_longitude:null,route_stops:[]
  });
});
test('preserves real zeros and excludes out-of-range stops',async()=>{
  await saveTripRouteMeta('zero',{destination_latitude:0,destination_longitude:0});
  expect(await getTripRouteMeta('zero')).toMatchObject({destination_latitude:0,destination_longitude:0});
  const valid={id:'a',name:'West',latitude:0,longitude:-1,order:0};
  expect(normalizeRouteStops([{...valid,latitude:91},{...valid,longitude:-181},valid])).toEqual([valid]);
});
