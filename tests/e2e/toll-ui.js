// 화면: 통행료. 남의 땅 칸에 들어서면 10 멸공을 내고(맡겨 두고), 땅 주인이 앱을 열면 받아 가요. 내 땅이나 주인 없는 땅은 그냥 지나가요.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const emu = fs.readFileSync(path.join(__dirname, '..', 'out', 'firebase.emu.js'), 'utf8');
const res = []; const ok = (n, v) => { res.push(!!v); console.log((v ? 'PASS ' : 'FAIL ') + n); };
const DB = 'http://127.0.0.1:8081/v1/projects/money-sim-36ed8/databases/(default)/documents';
const H = { 'content-type': 'application/json', authorization: 'Bearer owner' };
const raw = async (p) => (await (await fetch(`${DB}/${p}`, { headers: H })).json());
const int = (f) => Number(f?.integerValue ?? f?.doubleValue ?? 0);
const STYLE = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#dde3ea' } }] };
const LAT = 37.5665, LON = 126.978;
const ID = Math.floor(LAT / 0.0017) + '_' + Math.floor(LON / 0.0021);
(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox', '--disable-web-security', '--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const user = async (name, tag, geo) => {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ...(geo ? { permissions: ['geolocation'], geolocation: { latitude: LAT, longitude: LON, accuracy: 20 } } : {}) });
    const p = await ctx.newPage(); p.errs = [];
    p.on('pageerror', (e) => p.errs.push(e.message)); p.on('console', (m) => m.text().includes('멈춤') && p.errs.push(m.text()));
    await p.route('**/app/firebase.js*', (r) => r.fulfill({ contentType: 'text/javascript', body: emu }));
    await p.route('**/index.html*', async (r) => { const resp = await r.fetch(); const t = (await resp.text()).replace("connect-src 'self'", "connect-src 'self' http://127.0.0.1:*"); r.fulfill({ response: resp, body: t }); });
    await p.route('https://api.mapbox.com/**', (r) => (r.request().url().includes('/styles/v1/mapbox/streets-v12') ? r.fulfill({ contentType: 'application/json', body: JSON.stringify(STYLE) }) : r.fulfill({ status: 404, body: '{}' })));
    await p.route('https://events.mapbox.com/**', (r) => r.fulfill({ status: 204, body: '' }));
    await p.goto('http://127.0.0.1:8765/index.html'); await p.waitForTimeout(3000);
    await p.evaluate((a) => window.cloud.signUp(a[0], 'abc123', a[1]), ['tl' + tag + Date.now().toString(36).slice(-4), name]);
    await p.reload(); await p.waitForTimeout(6000);
    p.uid = await p.evaluate(() => window.cloud.uid);
    await fetch(`${DB}/wallets/${p.uid}?updateMask.fieldPaths=bal`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: { bal: { integerValue: '1000' } } }) });
    await p.waitForTimeout(1500);
    return p;
  };
  const toast = async (p, t) => { for (let i = 0; i < 60; i++) { if (((await p.textContent('.toast').catch(() => '')) || '').includes(t)) return true; await p.waitForTimeout(250); } return false; };
  const A = await user('땅주인', 'a', false), B = await user('나그네', 'b', true);
  const bought = await A.evaluate(async (id) => { try { await window.cloud.landBuy(id, 34000, 100, '땅주인'); return 'ok'; } catch (e) { return 'ERR ' + e.code; } }, ID);
  ok('A가 땅을 사요', bought === 'ok');
  const a0 = int((await raw(`wallets/${A.uid}`)).fields?.bal);
  // B가 지도 탭을 열면 (위치가 그 칸) 통행료를 내요
  await B.evaluate(() => { window.cloud.mapboxGet = async () => 'pk.eyJ1IjoidGVzdHRlc3R0ZXN0IiwiYSI6ImFiYyJ9.AbCdEfGhIjKlMnOp'; });
  for (let k = 0; k < 4; k++) { await B.evaluate(() => document.querySelector('.tabbar .tab[data-tab="map"]')?.click()); await B.waitForTimeout(500); if (await B.evaluate(() => document.querySelector('.screen.is-active')?.dataset.screen === 'map')) break; await B.evaluate(() => window.tabbar.flipPage()); await B.waitForTimeout(600); }
  await B.waitForTimeout(6000); await B.click('#map-loc');
  ok('남의 땅에 들어가면 통행료 알림', await toast(B, '통행료 10 멸공을 냈어요'));
  await B.waitForTimeout(1500);
  ok('B 지갑에서 10 멸공이 빠져요', int((await raw(`wallets/${B.uid}`)).fields?.bal) === 990);
  const t = await raw(`landToll/${B.uid}_${ID}`);
  ok('통행료 보관 문서 (받을 사람은 A, 10 멸공)', t.fields?.to?.stringValue === A.uid && int(t.fields?.amount) === 10 && t.fields?.done?.booleanValue === false);
  ok('A 지갑은 아직 그대로', int((await raw(`wallets/${A.uid}`)).fields?.bal) === a0);
  // A가 앱을 다시 열면 받아요
  await A.reload(); await A.waitForTimeout(9000);
  ok('A가 통행료를 받았다는 알림', await toast(A, '통행료 10 멸공을 받았어요'));
  await A.waitForTimeout(1500);
  ok('A 지갑에 10 멸공이 들어와요', int((await raw(`wallets/${A.uid}`)).fields?.bal) === a0 + 10);
  ok('보관 문서는 받음(done)으로', (await raw(`landToll/${B.uid}_${ID}`)).fields?.done?.booleanValue === true);
  // 내 땅은 그냥 지나가요
  await A.evaluate(() => { window.cloud.mapboxGet = async () => 'pk.eyJ1IjoidGVzdHRlc3R0ZXN0IiwiYSI6ImFiYyJ9.AbCdEfGhIjKlMnOp'; });
  ok('오류 없음', B.errs.length === 0 && A.errs.length === 0);
  if (B.errs.length || A.errs.length) console.log(B.errs, A.errs);
  await b.close();
  const f = res.filter((x) => !x).length; console.log(`${res.length - f}/${res.length} 통과`); process.exit(f ? 1 : 0);
})();
