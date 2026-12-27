import {creationRoute} from '../src/services/creationRoute';

test('a second creation link replaces the first in either direction',()=>{
  const contact=creationRoute(true,null,'new-contact');
  expect(contact).toMatchObject({handle:true,sheet:'new-contact'});
  const trip=creationRoute(true,contact.key,'new-trip');
  expect(trip).toMatchObject({handle:true,sheet:'new-trip'});
  expect(creationRoute(true,trip.key,'new-contact')).toMatchObject({handle:true,sheet:'new-contact'});
});
test('background routes and repeated renders cannot reopen a dismissed sheet',()=>{
  const route=creationRoute(true,null,'new-trip');
  expect(creationRoute(false,route.key,'new-contact').handle).toBe(false);
  expect(creationRoute(true,route.key,'new-trip').handle).toBe(false);
  expect(creationRoute(true,route.key,undefined,'another-trip')).toMatchObject({handle:true,sheet:null});
});
