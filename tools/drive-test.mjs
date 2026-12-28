// Starts the game in headless Chrome, drives it, and checks that it really works. Also takes pictures.
// Usage: node tools/drive-test.mjs [names] — free, circuit, sprint, trek, pole, town, friends, builders, keys; all of them when left out.
//        node tools/drive-test.mjs name query [seconds] [keys] — anything else.
//   CHROME=/path/to/chrome   SIZE=1280x720   GPU=1 to use the machine's graphics card
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const chrome = process.env.CHROME ?? ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(fs.existsSync);
const [w, h] = (process.env.SIZE ?? '960x540').split('x').map(Number);
const server = await createServer({ server: { port: 0, host: '127.0.0.1', hmr: false, watch: null }, logLevel: 'error' });
await server.listen();
const base = `http://127.0.0.1:${server.httpServer.address().port}/`;
const soft = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const browser = await chromium.launch({ executablePath: chrome, args: [...(process.env.GPU ? ['--ignore-gpu-blocklist'] : soft), '--no-sandbox', '--mute-audio'] });
fs.mkdirSync('shots', { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

async function open(query) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  const errors = [];
  // the live rover positions are a bonus: the game carries its own when NASA does not answer
  page.on('console', (m) => m.type() === 'error' && !/mars\.nasa\.gov|ERR_FAILED/.test(m.text() + m.location().url) && errors.push(m.text().slice(0, 1500)));
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e).slice(0, 1500)));
  if (!process.env.GPU && !query.includes('every=')) query += '&every=100000';
  await page.goto(base + query, { waitUntil: 'load' });
  return { page, errors };
}
const state = (p) => p.evaluate(() => globalThis.mars.state());
const wait = async (p, f, ms, what) => {
  const t0 = Date.now();
  for (;;) {
    const s = await state(p).catch(() => null);
    if (s && f(s)) return s;
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what} ${JSON.stringify(s)}`);
    await p.waitForTimeout(400);
  }
};
// software rendering takes seconds a frame: freeze the drawing, copy the canvas and the page over it separately
const shot = async (p, name) => {
  await p.evaluate(() => { globalThis.mars.drawEvery = 1; });
  await p.waitForTimeout(6000);
  await p.evaluate(() => { globalThis.mars.drawEvery = 1e9; });
  await p.screenshot({ path: `shots/${name}.png`, timeout: 120000 }).catch((e) => console.log('no picture', name, e.message.slice(0, 80)));
};
const metres = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

async function run(name, query, seconds, keys) {
  console.log(`\n${name}  ${query}`);
  const { page, errors } = await open(query);
  try {
    await wait(page, (s) => s.screen !== 'boot', 90000, 'boot');
    const a = await wait(page, (s) => s.screen === 'drive', 240000, 'landing');
    check(a.level === 17, `ground under the car is at full detail (level ${a.level})`);
    await wait(page, (s) => s.race[0] !== 1, 120000, 'countdown');
    const b = await state(page);
    if (keys) for (const k of keys.split('+')) await page.keyboard.down(k);
    let top = 0, low = 1e9, worst = 17;
    const t0 = Date.now();
    let last = b;
    while (Date.now() - t0 < seconds * 1000) {
      await page.waitForTimeout(500);
      last = await state(page);
      top = Math.max(top, last.speed);
      low = Math.min(low, last.alt);
      worst = Math.min(worst, last.level);
      if (last.screen === 'finish') break;
    }
    await shot(page, name);
    check(metres(b.pos, last.pos) > 15, `car moved ${metres(b.pos, last.pos).toFixed(0)} m, top speed ${(top * 3.6).toFixed(0)} km/h`);
    check(low > -0.2, `never under the ground (lowest ${low.toFixed(2)} m)`);
    check(worst >= 15, `ground kept up (coarsest level ${worst})`);
    console.log(`     ${last.drawn} tiles, ${last.photos} photos, ${last.rocks} rocks, ${last.calls} calls, ${(last.triangles / 1e6).toFixed(2)} M triangles, ${last.ms.toFixed(0)} ms, ${(last.net.bytes / 1e6).toFixed(1)} MB`);
    return last;
  } catch (e) {
    check(false, e.message);
    await shot(page, `${name}-failed`);
  } finally {
    check(errors.length === 0, `no errors${errors.length ? `: ${errors.slice(0, 4).join('\n')}` : ''}`);
    await page.close();
  }
}

/** Grows a town, drives in it, and races its track. */
async function town() {
  console.log('\ntown');
  const { page, errors } = await open('?go&mode=build&at=-2.06,-5.6&q=low&fixed&every=100000');
  try {
    await wait(page, (s) => s.screen === 'build', 240000, 'build mode');
    await page.click('#b-grow');
    await page.waitForTimeout(3000);
    await wait(page, (s) => s.pending === 0, 60000, 'ground redone');
    const t = await page.evaluate(() => ({ items: globalThis.mars.city.town.items.length, roads: globalThis.mars.city.town.roads.length, need: document.getElementById('b-need').textContent }));
    check(t.items > 50 && t.roads >= 8, `town grew: ${t.items} buildings, ${t.roads} roads. ${t.need}`);
    await page.click('#b-drive');
    await wait(page, (s) => s.screen === 'drive', 60000, 'driving in town');
    const a = await state(page);
    await page.keyboard.down('w');
    await page.waitForTimeout(6000);
    const b = await state(page);
    await page.keyboard.up('w');
    check(metres(a.pos, b.pos) > 15, `drove ${metres(a.pos, b.pos).toFixed(0)} m through town`);
    await page.keyboard.press('Escape');
    await page.click('#p-quit');
    await page.evaluate(() => { const m = globalThis.mars; m.raceRoad(m.city.town.roads.find((r) => r.k === 'track')); });
    await wait(page, (s) => s.screen === 'drive' && s.race[0] === 2, 90000, 'town race');
    await page.evaluate(() => globalThis.mars.game.autopilot(true));
    await page.waitForTimeout(12000);
    const c = await state(page);
    check(c.race[5] > 150, `raced ${c.race[5].toFixed(0)} m round the town's track`);
    await shot(page, 'town');
  } catch (e) {
    check(false, e.message);
  } finally {
    check(errors.length === 0, `no errors${errors.length ? `: ${errors.slice(0, 4).join('\n')}` : ''}`);
    await page.close();
  }
}

/** How far each page's picture of the other's car is from where that car really is at that moment. */
async function apart(a, b) {
  const [s, t] = await Promise.all([state(a), state(b)]), out = [];
  for (const [x, y] of [[s, t], [t, s]]) {
    const i = 1 + x.room.rivals + x.room.mates.indexOf(y.room.me), dt = (x.at - y.at) / 1000;
    out.push(i > x.room.rivals && x.cars[i] ? metres(x.cars[i], y.pos.map((p, k) => p + y.vel[k] * dt)) : Infinity);
  }
  return { gap: Math.max(...out), s, t };
}
const pair = async (query, extra = '') => {
  const [a, b] = await Promise.all([open(`${query}${q}`), open(`?at=10,10${extra}${q}`)]);
  await Promise.all([a, b].map((p) => wait(p.page, (s) => s.screen !== 'boot', 90000, 'boot')));
  await a.page.click('#menu [data-room]');
  await a.page.fill('#r-name', 'Ann');
  await a.page.click('#r-new');
  const { room } = await wait(a.page, (s) => s.room.me === 0, 10000, 'a room');
  await a.page.click('#d-room form[method=dialog] button');
  await b.page.click('#menu [data-room]');
  await b.page.fill('#r-code', room.code.toLowerCase());
  await b.page.click('#r-join button');
  await wait(b.page, (s) => s.room.me === 1, 10000, 'joining');
  return { a, b };
};
const done = async (...pages) => {
  for (const { page, errors } of pages) {
    check(errors.length === 0, `no errors${errors.length ? `: ${errors.slice(0, 4).join('\n')}` : ''}`);
    await page.close();
  }
};

/** Two people race each other and an opponent. */
async function friends() {
  console.log('\nfriends');
  const { a, b } = await pair('?mode=circuit&at=-3.7535,-61.94&rivals=1&auto', '&auto');
  try {
    check(await b.page.isDisabled('#go'), `the guest waits: ${await b.page.textContent('#go')}`);
    await a.page.click('#go');
    await Promise.all([a, b].map((p) => wait(p.page, (s) => s.screen === 'drive' && s.race[0] === 2, 120000, 'the start')));
    const { s, t } = await apart(a.page, b.page);
    // both pages run on this machine, so its own clock can judge them
    const off = await Promise.all([a, b].map((p) => p.page.evaluate(() => globalThis.mars.room.now() - Date.now())));
    check(s.room.zero === t.room.zero && Math.max(...off.map(Math.abs)) < 30, `one clock: ${off.map((x) => x.toFixed(1)).join(' and ')} ms off`);
    check(s.cars.length === 3 && t.cars.length === 3, 'both see two people and an opponent');
    let worst = 0, gap = 0, n = 0, top = 0;
    for (let i = 0; i < 18; i++) {
      await a.page.waitForTimeout(500);
      const x = await apart(a.page, b.page);
      gap += x.gap; n++;
      worst = Math.max(worst, x.gap);
      top = Math.max(top, x.s.speed, x.t.speed);
      if (i === 17) check(metres(x.s.cars[1], x.t.cars[1]) < 12, `the opponent is in one place: ${metres(x.s.cars[1], x.t.cars[1]).toFixed(1)} m`);
    }
    check(gap / n < 1.5, `each sees the other where they are: ${(gap / n).toFixed(2)} m off on average, ${worst.toFixed(1)} m at worst, at up to ${(top * 3.6).toFixed(0)} km/h`);
    await shot(b.page, 'friends');
    // whoever chose the race goes: the other machine takes over the opponent
    const before = (await state(b.page)).cars[1];
    await a.page.close();
    await wait(b.page, (s) => s.room.list.length === 1 && s.cars.length === 2, 10000, 'leaving');
    await b.page.waitForTimeout(3000);
    check(metres(before, (await state(b.page)).cars[1]) > 10, 'the opponent drives on after the first player left');
    await done(b);
  } catch (e) {
    check(false, e.message);
    await done(a, b).catch(() => {});
  }
}

/** Two people build a town, one of them drives through it. */
async function builders() {
  console.log('\nbuilders');
  const { a, b } = await pair('?mode=build&at=-2.06,-5.6');
  const town = (p) => p.evaluate(() => { const t = globalThis.mars.city.town; return { n: t.items.length, r: t.roads.length, name: t.name, all: [t.items, t.roads].map((l) => l.map((x) => JSON.stringify(x)).sort()).join() }; });
  try {
    await a.page.click('#go');
    await Promise.all([a, b].map((p) => wait(p.page, (s) => s.screen === 'build', 120000, 'build mode')));
    await b.page.click('#b-grow');
    await b.page.waitForTimeout(1500);
    const [x, y] = await Promise.all([town(a.page), town(b.page)]);
    check(x.n > 50 && x.all === y.all, `what one builds the other has: ${x.n} buildings, ${x.r} roads`);
    await a.page.fill('#b-name', 'Our town');
    await a.page.evaluate(() => { const m = globalThis.mars; m.builder.remove(m.city.town.items[3]); });
    await b.page.waitForTimeout(500);
    const [u, v] = await Promise.all([town(a.page), town(b.page)]);
    check(v.n === y.n - 1 && u.all === v.all && v.name === 'Our town', 'changes go the other way too');
    await b.page.click('#b-undo');
    await a.page.waitForTimeout(500);
    const w = await town(a.page);
    check(w.n + w.r === 0, `undo takes back only one's own: ${w.n} buildings left`);
    await b.page.click('#b-grow');
    await a.page.click('#b-drive');
    await wait(a.page, (s) => s.screen === 'drive', 60000, 'driving in town');
    await a.page.keyboard.down('w');
    await a.page.waitForTimeout(3000);
    const [s, t] = await Promise.all([state(a.page), state(b.page)]);
    check(t.screen === 'build' && t.cars[1] && metres(t.cars[1], s.pos) < 6, 'the one still building sees the car go by');
    await a.page.keyboard.up('w');
  } catch (e) {
    check(false, e.message);
  }
  await done(a, b);
}

/** Key profiles: the arrows, then keys of one's own, still there after a reload. */
async function keys() {
  console.log('\nkeys');
  const start = `?go&mode=free&at=-3.7535,-61.94${q}`, { page, errors } = await open(start);
  /** Whether the car goes more than 3 m within `ms` of holding a key. */
  const drives = async (key, ms = 6000) => {
    await page.evaluate(() => globalThis.mars.restart());
    const a = await state(page), t0 = Date.now();
    let far = 0;
    await page.keyboard.down(key);
    while (far < 3 && Date.now() - t0 < ms) {
      await page.waitForTimeout(150);
      far = metres(a.pos, (await state(page)).pos);
    }
    await page.keyboard.up(key);
    console.log(`     ${key}: ${far.toFixed(1)} m in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    return far >= 3;
  };
  const bind = async (slot, key) => { await page.click(`[data-slot=${slot}]`); await page.keyboard.press(key); };
  const tip = () => page.textContent('#k-tip');
  const settings = async (f) => { await page.keyboard.press('Escape'); await page.click('#p-keys'); await f(); await page.click('#d-keys form button'); await page.click('#p-resume'); };
  try {
    await wait(page, (s) => s.screen === 'drive', 90000, 'landing');
    check(await drives('w') && await drives('ArrowUp'), 'both W and the up arrow drive at first');
    await settings(async () => {
      await page.selectOption('#k-profile', 'arrows');
      await page.screenshot({ path: 'shots/keys.png' });
    });
    check(!(await drives('w', 1500)) && await drives('ArrowUp'), 'with the arrow profile only the arrow does');
    await settings(async () => {
      await bind('go0', 'i');
      check(await page.inputValue('#k-profile') === 'custom', 'changing a key makes a custom profile');
      await bind('camera0', 'r');
      check(/^R was "Back on the wheels/.test(await tip()), `a key moves: ${await tip()}`);
      await bind('lights0', 'Control');
      check(/belong to the browser/.test(await tip()), 'Ctrl is refused');
      await page.keyboard.press('Escape');
      check(await page.isVisible('#d-keys') && await page.textContent('[data-slot=lights0]') === 'L', 'Esc only cancels the question');
    });
    check(await drives('i') && !(await drives('ArrowUp', 1500)), 'the new key drives');
    await page.goto(base + start);
    await wait(page, (s) => s.screen === 'drive', 90000, 'landing again');
    check(await drives('i'), 'and still does after a reload');
  } catch (e) {
    check(false, e.message);
  }
  await done({ page, errors });
}

const q = '&q=low&fixed&every=100000';
const all = {
  free: () => run('free', `?go&mode=free&at=-3.7535,-61.94${q}`, 14, 'w'),
  circuit: () => run('circuit', `?go&mode=circuit&at=-3.7535,-61.94${q}&auto`, 30),
  sprint: () => run('sprint', `?go&mode=sprint&at=18.445,77.42${q}&auto`, 25),
  trek: () => run('trek', `?a=-3.75350,-61.94000&b=-3.24650,-61.06000&trip=juventae&go${q}&auto`, 20),
  pole: () => run('pole', `?go&mode=free&at=88.5,30${q}`, 12, 'w'),
  town, friends, builders, keys,
};
const [name, query, seconds, hold] = process.argv.slice(2);
if (query) await run(name, query, Number(seconds ?? 10), hold);
else for (const k of name ? name.split(',') : Object.keys(all)) await all[k]();
await browser.close();
await server.close();
process.exit(failed ? 1 : 0);
