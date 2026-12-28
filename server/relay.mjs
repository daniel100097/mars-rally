// Rooms for playing together. Passes messages between the people in a room and knows nothing of the game itself.
//
// A page connects to …/play?room=CODE&name=…&key=… and is told who is there. Text messages are JSON: "ping" and "name" are
// for the relay, the rest goes to everyone else in the room, or to `to` alone, with the sender's number as `from`. Binary
// messages are 64-bit floats and go to everyone else with the first one replaced by the sender's number.
import { WebSocketServer } from 'ws';

const SEATS = 8;
const rooms = new Map(); // code -> people in order of arrival; the first one leads

export function relay(http) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 << 20 });
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.endsWith('/play')) wss.handleUpgrade(req, socket, head, (ws) => join(ws, url.searchParams));
    else if (http.listenerCount('upgrade') === 1) socket.destroy(); // nobody else will answer it
  });
  // someone whose network went away never says goodbye
  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.quiet) ws.terminate();
      ws.quiet = true;
      ws.ping();
    }
  }, 10000);
  beat.unref(); // the timer alone does not keep a server running
}

const tidy = (s, n) => String(s ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, n);

function join(ws, q) {
  const code = String(q.get('room')).toUpperCase(), key = tidy(q.get('key'), 40);
  if (!/^[A-Z0-9]{4,8}$/.test(code)) return ws.close(4000, 'That is not a room code');
  const room = rooms.get(code) ?? rooms.set(code, []).get(code);
  // the same page again after a dropped connection takes its old place
  let me = key && room.find((p) => p.key === key);
  if (me) {
    me.ws.terminate();
    me.ws = ws;
  } else {
    const id = Array.from({ length: SEATS }, (_, i) => i).find((i) => !room.some((p) => p.id === i));
    if (id === undefined) return ws.close(4000, 'That room is full');
    room.push((me = { id, key, ws, name: tidy(q.get('name'), 20) || `Driver ${id + 1}` }));
  }
  const tell = () => {
    const list = room.map(({ id, name }) => ({ id, name }));
    for (const p of room) p.ws.send(JSON.stringify({ t: 'room', you: p.id, now: Date.now(), list }));
  };
  const others = (data, to) => {
    for (const p of room) if (p !== me && (to === undefined || p.id === to)) p.ws.send(data);
  };
  ws.on('pong', () => (ws.quiet = false));
  ws.on('error', () => ws.terminate());
  ws.on('close', () => {
    if (me.ws !== ws) return;
    room.splice(room.indexOf(me), 1);
    if (room.length) tell();
    else rooms.delete(code);
  });
  ws.on('message', (data, binary) => {
    if (binary) {
      if (data.length < 16 || data.length > 8192 || data.length % 8) return;
      data.writeDoubleLE(me.id, 0);
      // a car's place is soon out of date: skip whoever cannot keep up
      for (const p of room) if (p !== me && p.ws.bufferedAmount < 1 << 18) p.ws.send(data);
      return;
    }
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ping') ws.send(JSON.stringify({ t: 'pong', at: m.at, now: Date.now() }));
    else if (m.t === 'name') { me.name = tidy(m.name, 20) || me.name; tell(); }
    else if (m.t !== 'room' && m.t !== 'pong') others(JSON.stringify({ ...m, from: me.id }), m.to);
  });
  tell();
}
