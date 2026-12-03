// 화면: 거래 탭 땅 거래와 랭킹의 땅 순위. 한 사람이 내 땅에 값을 붙여 올리고, 다른 사람이 사면 땅 주인이 바뀌고(땅 수도 함께), 대금은 판 사람이 앱을 열 때 알아서 받아요.
// 랭킹은 옆으로 밀어(칩을 눌러) 땅 순위를 봐요.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const emu = fs.readFileSync(path.join(__dirname, '..', 'out', 'firebase.emu.js'), 'utf8');
const res = []; const ok = (n, v) => { res.push(!!v); console.log((v ? 'PASS ' : 'FAIL ') + n); };
const DB = 'http://127.0.0.1:8081/v1/projects/money-sim-36ed8/databases/(default)/documents';
const H = { 'content-type': 'application/json', authorization: 'Bearer owner' };
const raw = async (p) => (await (await fetch(`${DB}/${p}`, { headers: H })).json());
const int = (f) => Number(f?.integerValue ?? f?.doubleValue ?? 0);
const ID = '22097_60465';
(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox', '--disable-web-security'] });
  const user = async (name, bal, tag) => {
    const p = await (await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })).newPage(); p.errs = [];
    p.on('pageerror', (e) => p.errs.push(e.message)); p.on('console', (m) => m.text().includes('멈춤') && p.errs.push(m.text()));
    await p.route('**/app/firebase.js*', (r) => r.fulfill({ contentType: 'text/javascript', body: emu }));
    await p.route('**/index.html*', async (r) => { const resp = await r.fetch(); const t = (await resp.text()).replace("connect-src 'self'", "connect-src 'self' http://127.0.0.1:*"); r.fulfill({ response: resp, body: t }); });
    await p.goto('http://127.0.0.1:8765/index.html'); await p.waitForTimeout(3000);
    await p.evaluate((a) => window.cloud.signUp(a[0], 'abc123', a[1]), ['lt' + tag + Date.now().toString(36).slice(-4), name]);
    await p.reload(); await p.waitForTimeout(6000);
    p.uid = await p.evaluate(() => window.cloud.uid);
    await fetch(`${DB}/wallets/${p.uid}?updateMask.fieldPaths=bal`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: { bal: { integerValue: String(bal) } } }) });
    await p.waitForTimeout(1500);
    return p;
  };
  const txt = async (p, s) => ((await p.textContent(s).catch(() => '')) || '').trim();
  const toast = async (p, t) => { for (let i = 0; i < 60; i++) { if (((await p.textContent('.toast').catch(() => '')) || '').includes(t)) return true; await p.waitForTimeout(250); } return false; };
  const tab = async (p, t) => { for (let i = 0; i < 4; i++) { await p.evaluate((t) => document.querySelector(`.tabbar .tab[data-tab="${t}"]`)?.click(), t); await p.waitForTimeout(500); if (await p.evaluate((t) => document.querySelector('.screen.is-active')?.dataset.screen === t, t)) return; await p.evaluate(() => window.tabbar.flipPage()); await p.waitForTimeout(600); } };
  const A = await user('가나다', 1000, 'a'), B = await user('라마바', 1000, 'b');
  // A는 땅 한 칸을 사 둬요 (지도 탭에서 사는 것과 같은 서버 호출)
  const bought = await A.evaluate(async (id) => { try { await window.cloud.landBuy(id, 34000, 100, '가나다'); return 'ok'; } catch (e) { return 'ERR ' + e.code; } }, ID);
  ok('A가 땅을 사요', bought === 'ok' && int((await raw(`landCount/${A.uid}`)).fields?.n) === 1);
  // 거래 탭 → 땅
  const goTrade = async (p) => { for (let i = 0; i < 4; i++) { if (await p.evaluate(() => { const t = document.querySelector('.tabbar .tab[data-tab="trade"]'); if (t) { t.click(); return true; } return false; })) return; await p.evaluate(() => window.tabbar.flipPage()); await p.waitForTimeout(600); } };
  await goTrade(A); await A.waitForTimeout(1500);
  ok('거래 탭에 물건·땅 칩', (await A.$$('#trade-tabs [data-tt]')).length === 2);
  await A.click('#trade-tabs [data-tt="land"]'); await A.waitForTimeout(3500);
  ok('내 땅 팔기에 산 땅이 보여요', (await txt(A, '.tl-row .row-main b')).startsWith('구역 ') && (await txt(A, '.tl-row .row-main span')).includes('중구'));
  await A.fill('.tl-row .tl-in', '300'); await A.click('.tl-row [data-act="list"]');
  ok('올렸어요 알림', await toast(A, '올렸어요'));
  await A.waitForTimeout(1500);
  ok('서버에 값(ask) 300', int((await raw(`lands/${ID}`)).fields?.ask) === 300);
  ok('올린 뒤에는 값과 내리기가 보여요', (await txt(A, '.tl-ask')) === '300 멸공' && (await A.isVisible('.tl-row [data-act="unlist"]')));
  // B가 거래 탭에서 사요
  await goTrade(B); await B.waitForTimeout(800);
  await B.click('#trade-tabs [data-tt="land"]'); await B.waitForTimeout(3500);
  ok('B의 거래 탭에 올라온 땅 카드', (await txt(B, '.tr-card .pl-title')).startsWith('구역 ') && (await txt(B, '.tr-card [data-act="landbuy"]')).includes('사기 · 300 멸공'));
  await B.screenshot({ path: path.join(__dirname, 'shots', 'trade-land.png') });
  await B.click('.tr-card [data-act="landbuy"]'); await B.waitForTimeout(600);
  ok('사기 전에 물어봐요', (await txt(B, '#alert-ok')) === '사기');
  await B.click('#alert-ok');
  ok('샀어요 알림', await toast(B, '샀어요'));
  await B.waitForTimeout(1500);
  const land = await raw(`lands/${ID}`);
  ok('땅 주인이 B로 바뀌고 값이 지워져요', land.fields?.owner?.stringValue === B.uid && !land.fields?.ask);
  ok('땅 수: B 1, A 0', int((await raw(`landCount/${B.uid}`)).fields?.n) === 1 && int((await raw(`landCount/${A.uid}`)).fields?.n) === 0);
  ok('B 지갑에서 300이 빠져요', int((await raw(`wallets/${B.uid}`)).fields?.bal) === 700);
  ok('A 지갑은 아직 그대로 (대금은 맡겨 둔 상태)', int((await raw(`wallets/${A.uid}`)).fields?.bal) === 900);
  // A가 앱을 다시 열면 대금을 받아요
  await A.reload(); await A.waitForTimeout(12000);
  ok('A가 대금 300을 받아요', int((await raw(`wallets/${A.uid}`)).fields?.bal) === 1200);
  // 랭킹: 땅 순위
  await tab(B, 'ranking'); await B.waitForTimeout(3500);
  ok('랭킹에 멸공·땅 칩', (await B.$$('#rk-tabs [data-rk]')).length === 2 && (await B.getAttribute('#rank-root', 'data-page')) === '0');
  await B.click('#rk-tabs [data-rk="1"]'); await B.waitForTimeout(1500);
  ok('땅 칩을 누르면 땅 순위 쪽으로 넘어가요', (await B.getAttribute('#rank-root', 'data-page')) === '1' && (await B.evaluate(() => document.getElementById('rk-pager').scrollLeft)) > 300);
  ok('땅 순위 1등은 B (1칸)', (await txt(B, '#rk2-podium .rk-col.g1 .rk-name')).includes('라마바') && (await txt(B, '#rk2-podium .rk-col.g1 .rk-val')) === '1칸');
  ok('내 순위 줄은 땅 쪽만 보여요', (await txt(B, '#rk2-me .rk-mval')) === '1칸' && (await B.isHidden('#rk-me')));
  await B.screenshot({ path: path.join(__dirname, 'shots', 'rank-land.png') });
  // 옆으로 밀어서도 돌아와요
  await B.evaluate(() => document.getElementById('rk-pager').scrollTo({ left: 0, behavior: 'instant' })); await B.waitForTimeout(600);
  ok('다시 밀면 멸공 순위로 돌아와요', (await B.getAttribute('#rank-root', 'data-page')) === '0');
  ok('페이지 오류 없음', A.errs.length === 0 && B.errs.length === 0);
  if (A.errs.length || B.errs.length) console.log(A.errs, B.errs);
  await b.close();
  const n = res.filter(Boolean).length;
  console.log(`${n}/${res.length} 통과`);
  process.exit(n === res.length ? 0 : 1);
})();
