// 화면: 지도 탭 (Mapbox GL). 지도 상자가 화면 가득한지(높이 0이라 검은 화면만 보이던 버그), 지도가 그려지는지, 토큰이 틀리면 까닭을 보여주는지
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const emu = fs.readFileSync(path.join(__dirname, '..', 'out', 'firebase.emu.js'), 'utf8');
const res = []; const ok = (n, v) => { res.push(!!v); console.log((v ? 'PASS ' : 'FAIL ') + n); };
// 진짜 Mapbox 대신 3D 건물 하나만 있는 작은 스타일을 줘요
const STYLE = { version: 8, sources: { g: { type: 'geojson', data: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { h: 80 }, geometry: { type: 'Polygon', coordinates: [[[126.97, 37.56], [126.985, 37.56], [126.985, 37.57], [126.97, 37.57], [126.97, 37.56]]] } }] } } }, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#dde3ea' } }, { id: 'b3d', type: 'fill-extrusion', source: 'g', paint: { 'fill-extrusion-color': '#8899aa', 'fill-extrusion-height': ['get', 'h'] } }] };
const open = async (b, status, last) => {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, permissions: ['geolocation'], geolocation: { latitude: 37.5665, longitude: 126.978 } });
  if (last) await ctx.addInitScript((v) => { try { localStorage.setItem('map-last', v); } catch (e) {} }, last);
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.route('**/app/firebase.js*', (r) => r.fulfill({ contentType: 'text/javascript', body: emu }));
  await page.route('**/index.html*', async (r) => { const resp = await r.fetch(); const t = (await resp.text()).replace("connect-src 'self'", "connect-src 'self' http://127.0.0.1:*"); r.fulfill({ response: resp, body: t }); });
  await page.route('https://api.mapbox.com/**', (r) => (status === 200 && r.request().url().includes('/styles/v1/mapbox/streets-v12')
    ? r.fulfill({ contentType: 'application/json', body: JSON.stringify(STYLE) })
    : r.fulfill({ status: status === 200 ? 404 : status, contentType: 'application/json', body: '{"message":"x"}' })));
  await page.route('https://events.mapbox.com/**', (r) => r.fulfill({ status: 204, body: '' }));
  await page.goto('http://127.0.0.1:8765/index.html'); await page.waitForTimeout(3000);
  // 로그인하지 않으면 로그인 화면만 보여요: 가입하고 들어가요
  await page.evaluate((u) => window.cloud.signUp(u, 'abc123', '지도'), 'mp' + Math.random().toString(36).slice(2, 8));
  await page.reload(); await page.waitForTimeout(4000);
  // 관리 탭에서 넣은 토큰이 있는 셈 쳐요
  await page.evaluate(() => { window.cloud.mapboxGet = async () => 'pk.eyJ1IjoidGVzdHRlc3R0ZXN0IiwiYSI6ImFiYyJ9.AbCdEfGhIjKlMnOp'; });
  await page.evaluate(() => document.querySelector('.tabbar .tab[data-tab="map"]').click());
  await page.waitForTimeout(6000);
  return { page, errs };
};
(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox', '--disable-web-security', '--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const { page: p, errs } = await open(b, 200);
  const box = await p.evaluate(() => { const r = document.getElementById('map-view').getBoundingClientRect(); return [r.width, r.height]; });
  ok('지도 상자가 화면 가득 (높이 0이면 검은 화면)', box[0] === 390 && box[1] === 844);
  ok('Mapbox 지도가 붙었어요', await p.evaluate(() => !!document.querySelector('#map-view.mapboxgl-map canvas.mapboxgl-canvas')));
  const cv = await p.evaluate(() => { const c = document.querySelector('#map-view canvas'); return c ? [c.clientWidth, c.clientHeight] : [0, 0]; });
  ok('그림판도 화면 가득', cv[0] === 390 && cv[1] === 844);
  ok('토큰이 있으면 안내는 숨어요', await p.isHidden('#map-empty'));
  // 그림판 가운데가 검은색이 아니에요 (바탕색이 그려졌어요)
  const shot = await p.screenshot({ path: path.join(__dirname, 'shots', 'map.png'), clip: { x: 20, y: 300, width: 40, height: 40 } });
  ok('검은 화면이 아니에요', await p.evaluate(async (b64) => { const i = new Image(); i.src = 'data:image/png;base64,' + b64; await i.decode(); const c = document.createElement('canvas'); c.width = 4; c.height = 4; const x = c.getContext('2d'); x.drawImage(i, 0, 0, 4, 4); const d = x.getImageData(1, 1, 1, 1).data; return d[0] + d[1] + d[2] > 200; }, shot.toString('base64')));
  // 프로빈스: 처음엔 한국 전체가 보이고, 땅을 누르면 이름 카드가 떠요 (웹 메르카토르로 화면 좌표를 셈해요)
  const px = (lon, lat) => { const W = 512 * 2 ** 6.4, f = (lo, la) => [(lo + 180) / 360 * W, (1 - Math.log(Math.tan(la * Math.PI / 180) + 1 / Math.cos(la * Math.PI / 180)) / Math.PI) / 2 * W]; const [cx, cy] = f(127.8, 36.3), [x, y] = f(lon, lat); return [195 + x - cx, 422 + y - cy]; };
  const [gx, gy] = px(127.7, 36.8); // 충청북도 쪽 (읍·면·동)
  await p.mouse.click(gx, gy); await p.waitForTimeout(800);
  ok('프로빈스를 누르면 이름 카드', !(await p.isHidden('#map-prov')) && ((await p.textContent('#map-prov')) || '').includes('충청북도') && ((await p.textContent('#map-prov-n')) || '').length > 1);
  ok('읍·면·동 3,504곳으로 나뉘어요', await p.evaluate(async () => (await (await fetch('app/data/dongs-kr.json')).json()).features.length) === 3504);
  const [sx, sy] = px(126.3, 35.5); // 서해 바다
  await p.mouse.click(sx, sy); await p.waitForTimeout(600);
  ok('바다를 누르면 카드가 사라져요', await p.isHidden('#map-prov'));
  ok('내 위치 버튼이 있어요', await p.isVisible('#map-loc'));
  ok('처음엔 위치 점이 없어요 (권한을 안 물어요)', (await p.evaluate(() => document.querySelectorAll('.map-me').length)) === 0);
  await p.click('#map-loc'); await p.waitForTimeout(2500);
  ok('누르면 내 위치 파란 점이 떠요', (await p.evaluate(() => document.querySelectorAll('#map-view .map-me').length)) === 1);
  ok('위치 버튼이 켜진 색', await p.evaluate(() => document.getElementById('map-loc').classList.contains('on')));
  ok('폰 화면 밀도는 2배까지만 그려요', await p.evaluate(() => { const c = document.querySelector('#map-view canvas'); return c.width <= c.clientWidth * 2; }));
  ok('페이지 오류 없음', errs.length === 0);
  // 가까이(확대 14) 가면 약 190m 구역 칸으로 골라요
  const { page: z } = await open(b, 200, '37.56650,126.97800,14.00,0.0,0.0');
  await z.mouse.click(195, 300); await z.waitForTimeout(800);
  ok('가까이서 누르면 구역 칸을 골라요', ((await z.textContent('#map-prov-n')) || '').startsWith('구역 ') && ((await z.textContent('#map-prov-p')) || '').includes('서울특별시'));
  await z.screenshot({ path: path.join(__dirname, 'shots', 'map-cell.png') });
  const { page: q } = await open(b, 401);
  ok('토큰이 틀리면 까닭을 보여줘요', !(await q.isHidden('#map-empty')) && ((await q.textContent('#map-empty')) || '').includes('토큰이 맞지 않아요'));
  await b.close();
  const n = res.filter(Boolean).length;
  console.log(`${n}/${res.length} 통과`);
  process.exit(n === res.length ? 0 : 1);
})();
