import {resolveRoute, syncRoute, type RouteBackend} from '../src/services/routeSync';
import type {TripRouteStop} from '../src/types/database';

const stop=(id:string,order=0):TripRouteStop=>({id,name:id,order,latitude:12,longitude:77});
function server(initial:TripRouteStop[]){
  let version=1, stops=initial;
  const client=():RouteBackend=>({
    read:async()=>({route_stops:stops.map(s=>({...s})),updated_at:String(version)}),
    write:async(expected,next)=>{
      if(expected!==String(version))return false;
      version++;
      stops=next;
      return true;
    }
  });
  return {client,route:()=>stops};
}

test('two clients append against the same version without losing either suggestion',async()=>{
  const db=server([stop('Railway station')]);
  await Promise.all([
    syncRoute({append:stop('Beach')},[],db.client()),
    syncRoute({append:stop('Cafe')},[stop('Removed hotel')],db.client()),
  ]);
  expect(db.route()).toEqual([stop('Railway station'),stop('Beach',1),stop('Cafe',2)]);
  await syncRoute({append:stop('Beach')},[],db.client());
  expect(db.route()).toHaveLength(3);
});

test('a confirmed clear beats stale device caches and stale replacements',async()=>{
  const old=[stop('Beach')], db=server(old);
  await syncRoute({base:old,replace:[]},old,db.client());
  expect(resolveRoute(db.route(),old,old)).toEqual([]);
  await expect(syncRoute({base:old,replace:[stop('Museum')]},old,db.client())).rejects.toThrow(/changed/);
  await syncRoute({append:stop('Park')},old,db.client());
  expect(db.route()).toEqual([stop('Park')]);
});

test('only missing route support permits a local write, never a denied or unconfirmed change',async()=>{
  const base=[stop('A')], change={append:stop('B')};
  const write=jest.fn(async()=>false);
  expect(resolveRoute(undefined,[],base)).toEqual([]);
  expect(resolveRoute(undefined,undefined,base)).toEqual(base);
  expect(await syncRoute(change,base,{read:async()=>undefined,write})).toEqual([...base,stop('B',1)]);
  await expect(syncRoute(change,base,{read:async()=>{throw Error('Denied')},write})).rejects.toThrow('Denied');
  expect(write).not.toHaveBeenCalled();
  await expect(syncRoute(change,base,{read:async()=>({route_stops:[],updated_at:'1'}),write})).rejects.toThrow(/confirm/);
  expect(write).toHaveBeenCalledTimes(3);
});
