import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { relay } from './relay.mjs';

const http = createServer(), open = [];
before(async () => { relay(http); await new Promise((r) => http.listen(0, '127.0.0.1', r)); });
after(() => { open.forEach((ws) => ws.close()); http.close(); });

async function join(room, name, key = name) {
  const ws = new WebSocket(`ws://127.0.0.1:${http.address().port}/some/where/play?${new URLSearchParams({ room, name, key })}`);
  ws.binaryType = 'arraybuffer';
  open.push(ws);
  const got = [], end = new Promise((r) => (ws.onclose = (e) => r(e)));
  let wake = () => {};
  ws.onmessage = (e) => { got.push(typeof e.data === 'string' ? JSON.parse(e.data) : new Float64Array(e.data)); wake(); };
  const next = async (ok) => {
    for (;;) {
      const i = got.findIndex(ok);
      if (i >= 0) return got.splice(0, i + 1).at(-1);
      await new Promise((r) => (wake = r));
    }
  };
  return { ws, next, end, say: (m) => ws.send(JSON.stringify(m)), names: (...n) => next((m) => m.t === 'room' && m.list.map((p) => p.name).join() === n.join()) };
}

test('people come, talk, come back and go', { timeout: 10000 }, async () => {
  const a = await join('mars1', 'Ann'), first = await a.names('Ann');
  assert.equal(first.you, 0);
  const b = await join('MARS1', 'Ben \u0007 Bo');
  await a.names('Ann', 'Ben Bo');
  assert.equal((await b.names('Ann', 'Ben Bo')).you, 1);
  const c = await join('MARS1', 'Cy');
  await c.names('Ann', 'Ben Bo', 'Cy');
  const other = await join('OTHER', 'Eve');
  await other.names('Eve');

  // to one, to all, and nobody can speak for somebody else
  a.say({ t: 'hi', to: 2, x: 1 });
  a.say({ t: 'all', from: 7 });
  assert.deepEqual(await c.next((m) => m.t === 'hi'), { t: 'hi', to: 2, x: 1, from: 0 });
  assert.deepEqual(await b.next((m) => m.t !== 'room'), { t: 'all', from: 0 });
  b.ws.send(new Float64Array([99, 5, 6]));
  b.ws.send(new Uint8Array(17)); // not floats: dropped
  b.ws.send('not json');
  assert.deepEqual([...(await a.next((m) => m instanceof Float64Array))], [1, 5, 6]);
  a.say({ t: 'ping', at: 42 });
  assert.ok(Math.abs((await a.next((m) => m.at === 42)).now - Date.now()) < 1000);

  // the same page again keeps its place, the lead passes on, a free number is used again
  const a2 = await join('MARS1', 'Ann');
  assert.equal((await a2.names('Ann', 'Ben Bo', 'Cy')).you, 0);
  await a.end;
  a2.say({ t: 'name', name: 'Anna' });
  await b.names('Anna', 'Ben Bo', 'Cy');
  a2.ws.close();
  await b.names('Ben Bo', 'Cy');
  const d = await join('MARS1', 'Di');
  assert.equal((await d.names('Ben Bo', 'Cy', 'Di')).you, 0);
});

test('full rooms and bad codes are turned away', { timeout: 10000 }, async () => {
  for (let i = 0; i < 8; i++) await (await join('FULL', `P${i}`)).next((m) => m.t === 'room');
  const e = await (await join('FULL', 'late')).end;
  assert.deepEqual([e.code, e.reason], [4000, 'That room is full']);
  assert.equal((await (await join('a b', 'x')).end).code, 4000);
});
