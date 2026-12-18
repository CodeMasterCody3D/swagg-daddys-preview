import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../server/api.mjs';
import { hashPassword } from '../server/auth.mjs';
import { localStore } from '../server/local-store.mjs';

test('owner schedules linked and manual jobs, approves conflicts, blocks time and syncs status', async () => {
  const store = localStore();
  const env = { OWNER_PASSWORD_HASH: await hashPassword('test-only-schedule-password') };
  const api = createApi({ store, env });
  const origin = 'https://swaggdaddys.com';
  const id = '1793458800000-00000000-0000-4000-8000-000000000001';
  await store.put('requests/' + id, { id, name: 'Demo Customer', vehicle: '2018 Honda Civic', status: 'New' });
  let headers = { Origin: origin, 'Content-Type': 'application/json' };
  const call = (path, method = 'GET', body, extra) => api(new Request(origin + '/api' + path, {
    method, headers: { ...headers, ...extra }, body: body && JSON.stringify(body)
  }));
  try {
    assert.equal((await call('/schedule')).status, 401);
    const login = await call('/login', 'POST', { username: 'owner', password: 'test-only-schedule-password' });
    headers = { ...headers, Cookie: login.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await login.json()).csrf };
    const read = async path => (await call(path)).json();
    const save = async (data, revision) => call('/schedule', 'PUT', { ...data, revision });
    const fixture = { kind: 'appointment', name: 'Demo Customer', service: 'Oil change', start: '2026-12-17T09:00', duration: 60, travel: 0, status: 'Scheduled' };
    let book = await read('/schedule');
    assert.equal(book.requests[0].id, id);
    assert.equal((await call('/schedule', 'PUT', fixture, { 'X-CSRF-Token': '' })).status, 403);
    const created = await save({ ...fixture, requestId: id }, book.revision);
    assert.equal(created.status, 200);
    const linked = await created.json();
    const path = '/requests/' + id;
    assert.equal((await read(path)).status, 'Scheduled');
    book = await read('/schedule');
    assert.deepEqual(book.requests, []);
    assert.equal((await save({ ...fixture, requestId: id, override: true }, book.revision)).status, 409);
    const block = { kind: 'block', start: '2026-12-17T10:00', end: '2026-12-17T11:00' };
    assert.equal((await save(block, book.revision)).status, 200);
    assert.equal((await save(fixture, book.revision)).status, 409);
    book = await read('/schedule');
    const manual = { ...fixture, start: '2026-12-17T11:00', travel: 15 };
    const conflict = await save(manual, book.revision);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'schedule_overlap');
    assert.equal((await save({ ...manual, override: true }, book.revision)).status, 200);
    book = await read('/schedule');
    assert.equal((await save({ ...linked, status: 'Confirmed' }, book.revision)).status, 200);
    const order = await read(path);
    assert.equal(order.appointmentStatus, 'Confirmed');
    assert.equal((await call(path, 'PATCH', { status: 'Completed', notes: 'Done', revision: order.revision })).status, 200);
    book = await read('/schedule');
    assert.equal(book.items.find(item => item.id === linked.id).status, 'Completed');
    const blockSaved = book.items.find(item => item.kind === 'block');
    assert.equal((await save({ ...blockSaved, remove: true }, book.revision)).status, 200);
    book = await read('/schedule');
    assert.equal((await save({ ...linked, status: 'Cancelled' }, book.revision)).status, 200);
    assert.equal((await read(path)).status, 'Cancelled');
  } finally { store.close(); }
});

test('automatic drive estimates protect both neighboring appointments and recalculate after cancellation', async () => {
  const { createSchedule } = await import('../server/schedule.mjs');
  const store = localStore();
  const schedule = createSchedule(store, {
    locate: async address => address ? { lat: 33, lng: address === '10 Main St' ? -86 : -87 } : null,
    drive: async (from, to) => from.lng === to.lng ? 0 : 45
  });
  const now = Date.now;
  const job = { kind: 'appointment', name: 'Demo', service: 'Repair', duration: 60, travel: 0, status: 'Scheduled' };
  const save = async data => schedule.save({ ...job, ...data, revision: (await schedule.read()).revision }, now);
  const earlier = { start: '2026-12-18T09:00', address: '10 Main St' };
  const later = { start: '2026-12-18T10:30', address: '20 Main St' };
  try {
    const second = await save(later);
    await assert.rejects(save(earlier), { code: 'schedule_overlap' });
    const first = await save({ ...earlier, override: true });
    let { items } = await schedule.read();
    assert.deepEqual(items.find(item => item.id === second.id).drive, { from: first.id, minutes: 45 });
    await save({ ...first, status: 'Cancelled' });
    ({ items } = await schedule.read());
    assert.equal(items.find(item => item.id === second.id).drive, null);
    await assert.rejects(save({ ...first, status: 'Scheduled' }), { code: 'schedule_overlap' });
  } finally { store.close(); }
});
