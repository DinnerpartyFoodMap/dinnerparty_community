// Actual browser geometry, hit testing and component interactions; AMap/HTTP doubles only.
// Run from frontend: node scripts/testing/test-web-layout-browser.mjs
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'foodmap-web-layout-'));
const browser = process.env.CHROME_BIN || (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');
const theme = (readFileSync(join(root, 'index.html'), 'utf8').match(/:root(?:\[data-theme='dark'\])?\s*\{[^}]*\}/g) || []).join('\n');
const requests = [];
const searchResults = Array.from({ length: 12 }, (_, index) => ({ id: index + 1, name: '搜索结果面馆 ' + (index + 1), category: '面食', description: '供搜索结果交叠布局验证', longitude: 120 + index / 10000, latitude: 30, rating_count: 2, rating_average: 3.5 }));
const prediction = { active: true, status: 'ready', average: 3.6 };
const focusPlace = { id: 99, name: '列表定位回归面馆', category: '面食', description: '首次点击就应正确定位', longitude: 120.025, latitude: 30.02, rating_count: 0, rating_average: null, predicted_rating: prediction };
let listHasPlace = false;
let longList = false;
const tileManifest = {
    v: 1, version: 'empty', generated_at: 1, count: 0, dict: '000000000000',
    levels: [{ tile: 2, cell: 9, minZoom: 0, maxZoom: 7 }, { tile: 5, cell: 12, minZoom: 8, maxZoom: 10 }, { tile: 8, cell: 14, minZoom: 11, maxZoom: 12 }],
    leaf: { tile: 12, minZoom: 13 }, tiles: { 2: {}, 5: {}, 8: {}, 12: {} }
};
const aggregateTileKey = '213/105';
const leafTileKey = '3413/1689';
const aggregateTileHash = '111111111111';
const leafTileHash = '222222222222';
// At zoom 12 two cells form separate clusters. The closest pair crosses their boundary at zoom 13.
const aggregateRows = [[[], 0, -1, 0], [[], 0, -1, 0]];
const aggregateTile = { v: 1, z: 8, cell: 14, cells: [
    [21, 39, 1, 4, aggregateRows], [22, 39, 6, 4, aggregateRows], [20, 40, 3, 6, [aggregateRows[0]]]
] };
const leafTile = { v: 1, fields: ['id', 'name', 'longitude', 'latitude'], rows: [
    [1, 'West 1', 119.996, 30.002], [2, 'West 2', 120.0145, 30.002],
    [3, 'East 1', 120.0147, 30.002], [4, 'East 2', 120.032, 30.002],
    [5, 'Standalone', 119.977, 29.983]
] };
let requestLeafTile;
const longListPlaces = Array.from({ length: 20 }, (_, index) => ({ ...focusPlace, id: 100 + index, name: '安全区滚动测试面馆 ' + (index + 1) }));
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fonts/material-symbols.css"><style>${theme}body{margin:0;font-family:system-ui,sans-serif}</style></head><body><div id="root"></div><script>
window.__WEB_LAYOUT_ERRORS=[]; addEventListener('error', event => window.__WEB_LAYOUT_ERRORS.push(event.message));
addEventListener('unhandledrejection', event => window.__WEB_LAYOUT_ERRORS.push(String(event.reason)));
localStorage.setItem('foodmap.privacy-consent', JSON.stringify({version:'2026-10-16',decision:'accepted'}));
localStorage.setItem('foodmap.onboarding', JSON.stringify({version:3}));
localStorage.setItem('yuyuko.motion.v1', JSON.stringify({webMotion:false,clusterMotion:new URLSearchParams(location.search).has('markerBand')}));
</script><script type="module" src="/tests/integration/web-layout-harness.jsx"></script></body></html>`;
const server = await createServer({ root, configFile: resolve(root, 'vite.config.js'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, plugins: [{ name: 'web-layout-regression', configureServer(server) {
    server.middlewares.use((req, res, next) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/__web-layout' || url.pathname === '/p/99') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); return; }
        if (/^\/fixture-avatar\/(first|second)\.png$/.test(url.pathname)) { res.setHeader('Content-Type', 'image/png'); res.end(readFileSync(join(root, 'src/img/default.png'))); return; }
        if (url.pathname === `/places/tiles/${leafTileHash}/12/${leafTileKey}` && requestLeafTile) {
            requestLeafTile(() => {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify(leafTile));
            });
            return;
        }
        const responses = {
            '/users/me': { user: { id: 'web-layout-user', username: '布局测试住民', is_banned: false } },
            '/places/tiles/manifest': requestLeafTile ? {
                ...tileManifest, version: 'marker-band-test', count: 5,
                tiles: { ...tileManifest.tiles, 8: { [aggregateTileKey]: aggregateTileHash }, 12: { [leafTileKey]: leafTileHash } }
            } : tileManifest,
            '/places/tiles/000000000000/dict': { v: 1, tags: [], regions: [] },
            '/places/tiles/ticket': { ticket: 'fixture-ticket', expires_at: Number.MAX_SAFE_INTEGER },
            [`/places/tiles/${aggregateTileHash}/8/${aggregateTileKey}`]: aggregateTile,
            '/places/overlay': { own: [], hidden_ids: [] }, '/api/favorites': [], '/categories': ['面食'],
            '/places/random': { place: focusPlace, distanceKm: 0.3, candidateCount: 8 },
            '/api/community/consent': { feedback: false, version: 1 },
            '/api/places/search/fast': searchResults,
            '/places/list': { items: longList ? longListPlaces : listHasPlace ? [focusPlace] : [], total: longList ? 20 : listHasPlace ? 1 : 0, personalized: false },
            '/places/99': focusPlace,
            '/api/ratings/places/99': { summary: { count: 0, average: null }, prediction, mine: null }
        };
        if (!Object.hasOwn(responses, url.pathname)) return next();
        requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(responses[url.pathname]));
    });
} }] });
let processHandle, socket;
try {
    await server.listen();
    processHandle = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--remote-debugging-port=0', `--user-data-dir=${join(scratch, 'profile')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const endpoint = await new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => reject(new Error('Chromium did not expose CDP')), 15000);
        processHandle.on('error', error => { clearTimeout(timer); reject(error); });
        processHandle.stderr.on('data', bytes => {
            output += bytes.toString(); const match = output.match(/DevTools listening on (ws:\/\/\S+)/);
            if (match) { clearTimeout(timer); resolve(match[1]); }
        });
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let seq = 0; const pending = new Map();
    socket.addEventListener('message', event => {
        const message = JSON.parse(event.data), entry = pending.get(message.id);
        if (entry) { pending.delete(message.id); clearTimeout(entry.timer); message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result); }
    });
    const command = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
        const id = ++seq, timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timed out: ${method}`)); }, 25000);
        pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
    const evaluate = async expression => {
        const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
    };
    const waitFor = async expression => {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) { if (await evaluate(expression)) return; await new Promise(resolve => setTimeout(resolve, 25)); }
        const page = await evaluate('document.documentElement.outerHTML');
        writeFileSync(join(scratch, 'failed-page.html'), page);
        const image = await command('Page.captureScreenshot', { format: 'png' }, sessionId);
        writeFileSync(join(scratch, 'failed-page.png'), Buffer.from(image.data, 'base64'));
        throw new Error('Browser condition timed out: ' + expression);
    };
    const click = async selector => {
        const point = await evaluate(`(() => { const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
        await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, sessionId);
        await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, sessionId);
    };
    const screenshot = async name => {
        await waitFor(`[...document.querySelectorAll('.fm-surface,.fm-search-results')].every(element => Number(getComputedStyle(element).opacity) >= 0.999)`);
        await evaluate(`Promise.all(document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => {})))`);
        const shot = await command('Page.captureScreenshot', { format: 'png' }, sessionId);
        writeFileSync(join(scratch, name + '.png'), Buffer.from(shot.data, 'base64'));
    };
    const waitForRequest = async condition => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) { const entry = requests.filter(item => item.path === '/places/list').at(-1); if (entry && condition(entry.query)) return entry; await new Promise(resolve => setTimeout(resolve, 25)); }
        throw new Error('List API boundary did not receive the expected query');
    };
    const navigate = async (mode, width, height) => {
        await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 }, sessionId);
        await command('Page.navigate', { url: `http://127.0.0.1:${server.httpServer.address().port}/__web-layout?mode=${mode}` }, sessionId);
        await waitFor(`document.readyState === 'complete'`);
    };

    await navigate('map&avatar=1', 390, 844);
    const accountAvatar = `document.querySelector('[data-tour="account"] img')`;
    await waitFor(`${accountAvatar}?.src.endsWith('/fixture-avatar/first.png') && ${accountAvatar}.naturalWidth > 0`);
    await evaluate(`window.dispatchEvent(new Event('fixture-avatar-updated'))`);
    await waitFor(`${accountAvatar}?.src.endsWith('/fixture-avatar/second.png') && ${accountAvatar}.naturalWidth > 0`);
    await waitFor(`!!document.querySelector('.fm-map-search__input:not([disabled])')`);
    await evaluate(`document.documentElement.dataset.theme = 'dark'`);
    await click('.fm-map-search__input');
    await command('Input.insertText', { text: '面馆' }, sessionId);
    await waitFor(`document.querySelector('.fm-search-results')?.textContent.includes('搜索结果面馆 12')`);
    const externalSearchButton = await evaluate(`(() => {
        const button = [...document.querySelectorAll('.fm-search-results button')].find(el => el.textContent.trim() === '没找到？查找未收录地点');
        if (!button) return null;
        const style = getComputedStyle(button);
        return { text: style.color, background: style.backgroundColor };
    })()`);
    assert.ok(externalSearchButton, 'external search button shows its label');
    assert.notEqual(externalSearchButton.text, externalSearchButton.background, 'external search label is not the same color as its background in dark mode');
    await evaluate(`document.fonts.ready`);
    const overlap = await evaluate(`(() => {
        const results = document.querySelector('.fm-search-results'), r = results.getBoundingClientRect();
        return ['locate','filter','listView'].map(name => {
            const button=document.querySelector('[data-tour="'+name+'"]'), b=button.getBoundingClientRect();
            const left=Math.max(r.left,b.left),right=Math.min(r.right,b.right),top=Math.max(r.top,b.top),bottom=Math.min(r.bottom,b.bottom);
            if(right<=left || bottom<=top) return null;
            const x=(left+right)/2,y=(top+bottom)/2,hit=document.elementFromPoint(x,y);
            return {button:name,x,y,resultOnTop:!!hit?.closest('.fm-search-results'),hit:hit?.tagName};
        }).filter(Boolean);
    })()`);
    assert.ok(overlap.length > 0, 'the narrow fixture actually overlaps at least one right-side map button');
    assert.ok(overlap.every(item => item.resultOnTop), 'search results win elementFromPoint at every overlapping control');
    await screenshot('narrow-search-overlap');
    assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'narrow search has no browser errors');

    await navigate('map', 1280, 900);
    await waitFor(`!!document.querySelector('.fm-map-search__filter [data-tour="filter"]:not([disabled])') && !!document.querySelector('header [data-tour="more"]')`);
    const wide = await evaluate(`(() => {
        const s=document.querySelector('.fm-map-search__submit').getBoundingClientRect(), f=document.querySelector('.fm-map-search__filter [data-tour="filter"]').getBoundingClientRect();
        return {submit:[s.width,s.height],filter:[f.width,f.height],gap:f.left-s.right,topDelta:f.top-s.top,routeButtons:[...document.querySelectorAll('[data-tour="alongRoute"]')].filter(e=>e.getBoundingClientRect().width>0).length};
    })()`);
    assert.deepEqual(wide, { submit: [44,44], filter: [44,44], gap: 8, topDelta: 0, routeButtons: 0 }, 'wide filter is immediately right of submit with 8px gap and route has no separate round button');
    const mapButtons = await evaluate(`(() => {
        const selectors = ['[data-tour="add"]', '[data-tour="journey"]', '[data-tour="locate"]', '[data-tour="listView"]', '.fm-map-search__submit', '.fm-map-search__filter [data-tour="filter"]'];
        const color = document.createElement('canvas').getContext('2d');
        return selectors.map(selector => {
            const button = document.querySelector('.fm-map-root ' + selector);
            color.fillStyle = getComputedStyle(button).backgroundColor;
            return { selector, icon: getComputedStyle(button.querySelector('.material-symbols-outlined')).color, background: color.fillStyle };
        });
    })()`);
    for (const { selector, icon, background } of mapButtons) {
        assert.equal(icon, 'rgb(255, 255, 255)', `${selector} uses a white icon on the web map`);
        assert.ok(['#e2789f', '#ff8fb1'].includes(background), `${selector} retains its default pink background`);
    }
    await screenshot('wide-search-filter');
    await click('header [data-tour="more"]');
    await waitFor(`[...document.querySelectorAll('[role="menuitem"]')].some(e=>e.textContent.trim()==='顺路吃')`);
    await evaluate(`[...document.querySelectorAll('[role="menuitem"]')].find(e=>e.textContent.trim()==='顺路吃').dataset.layoutRouteItem='true'`);
    await click('[data-layout-route-item]');
    await waitFor(`document.querySelector('#route-request-id')?.textContent==='1' && !!document.querySelector('[role="region"][aria-label="顺路吃"]')`);
    await screenshot('wide-more-along-route');
    assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'More to route has no browser errors');

    await navigate('list', 390, 844);
    await waitFor(`!!document.querySelector('.fm-map-list__scope')`);
    const scope = await evaluate(`(() => {const b=document.querySelector('.fm-map-list__scope'),cs=getComputedStyle(b);return {text:b.textContent,height:b.getBoundingClientRect().height,border:cs.borderTopWidth};})()`);
    assert.ok(scope.text.includes('地图中心') && scope.text.includes('3 公里内'), 'one borderless button shows the center and the 3km default');
    assert.ok(scope.height >= 44, 'the scope button is a large touch target');
    assert.equal(scope.border, '0px', 'the scope button has no border');
    await waitFor(`document.querySelector('.fm-place-list__summary')?.textContent.includes('0 个地点')`);
    const defaultRequest = requests.filter(entry => entry.path === '/places/list').at(-1);
    assert.deepEqual(defaultRequest.query, {lat:'30.000000',lng:'120.000000',radiusKm:'3',offset:'0',limit:'20',excludeTags:'连锁店'}, 'the default list request carries 3km and the opening map center');
    await click('.fm-map-list__scope');
    await waitFor(`document.querySelectorAll('.fm-map-list__radius-chip').length === 5`);
    const chips = await evaluate(`[...document.querySelectorAll('.fm-map-list__radius-chip')].map(e=>({text:e.textContent,checked:e.getAttribute('aria-checked')}))`);
    assert.deepEqual(chips.map(c => c.text), ['500 米内','1 公里内','3 公里内','5 公里内','10 公里内'], 'the menu exposes the five requested radius options');
    assert.equal(chips.find(c => c.checked === 'true').text, '3 公里内', 'the list starts at 3km');
    await screenshot('list-scope-menu');
    await click('.fm-map-list__radius-chip');
    await waitFor(`!document.querySelector('.fm-map-list__radius-chip') && document.querySelector('.fm-map-list__scope')?.textContent.includes('500 米内')`);
    const halfKm = await waitForRequest(query => query.radiusKm === '0.5');
    assert.equal(halfKm.query.radiusKm, '0.5', 'selecting 500m sends radiusKm=0.5 to the actual API boundary');
    await click('.fm-map-list__scope');
    await waitFor(`[...document.querySelectorAll('[role="menuitem"]')].some(e=>e.textContent.includes('在地图上选'))`);
    await evaluate(`[...document.querySelectorAll('[role="menuitem"]')].find(e=>e.textContent.includes('在地图上选')).dataset.layoutPick='true'`);
    await click('[data-layout-pick]');
    await waitFor(`document.querySelector('.fm-map-list__scope')?.textContent.includes('选定的位置')`);
    assert.deepEqual(await evaluate('window.__WEB_LAYOUT_PICK_CENTERS'), [{lng:120,lat:30}], 'changing the center passes the existing center to the picker boundary');
    const customCenter = await waitForRequest(query => query.lat === '31.500000' && query.lng === '121.500000');
    assert.deepEqual(customCenter.query, {lat:'31.500000',lng:'121.500000',radiusKm:'0.5',offset:'0',limit:'20',excludeTags:'连锁店'}, 'the selected center is sent to the list API while retaining the 500m radius');
    await waitFor(`!document.querySelector('[role="menuitemradio"]')`);
    await click('.fm-map-list__scope');
    await waitFor(`[...document.querySelectorAll('[role="menuitemradio"]')].some(e=>e.textContent.includes('地图中心'))`);
    await screenshot('list-custom-center-menu');
    await evaluate(`[...document.querySelectorAll('[role="menuitemradio"]')].find(e=>e.textContent.includes('地图中心')).dataset.layoutRestore='true'`);
    await click('[data-layout-restore]');
    await waitFor(`document.querySelector('.fm-map-list__scope')?.textContent.includes('地图中心')`);
    const restoredCenter = await waitForRequest(query => query.lat === '30.000000' && query.lng === '120.000000');
    assert.deepEqual(restoredCenter.query, {lat:'30.000000',lng:'120.000000',radiusKm:'0.5',offset:'0',limit:'20',excludeTags:'连锁店'}, 'restoring the map center also restores its API coordinates');
    assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'list center controls have no browser errors');

    // iOS paints the map behind the status bar; list mode must replace that surface too,
    // while its heading remains below the safe area. Ordinary mobile/desktop retain their offsets.
    for (const fixture of [
        { mode: 'map&iosSafeArea=1', width: 390, height: 844, safeTop: 59, titleTop: 79 },
        { mode: 'map', width: 390, height: 844, safeTop: 0, titleTop: 20 },
        { mode: 'map', width: 1280, height: 900, safeTop: 0, titleTop: 80 }
    ]) {
        longList = fixture.safeTop > 0;
        await navigate(fixture.mode, fixture.width, fixture.height);
        await waitFor(`!!window.__WEB_LAYOUT_MAP && !!document.querySelector('[data-tour="listView"]:not([disabled])')`);
        const mapTop = await evaluate(`document.querySelector('.fm-map-canvas').getBoundingClientRect().top`);
        assert.equal(mapTop, 0, 'the underlying map really extends to the viewport top');
        await click('[data-tour="listView"]');
        await waitFor(`!!document.querySelector('.fm-map-list__title')`);
        const surface = await evaluate(`(() => {
            const list = document.querySelector('.fm-map-list'), rect = list.getBoundingClientRect();
            const hit = document.elementFromPoint(innerWidth / 2, ${fixture.safeTop ? 20 : 1});
            return { top: rect.top, bottom: rect.bottom, titleTop: document.querySelector('.fm-map-list__title').getBoundingClientRect().top,
                background: getComputedStyle(list).backgroundColor, listOnTop: !!hit?.closest('.fm-map-list') };
        })()`);
        assert.equal(surface.top, 0, `${fixture.mode}: list background covers the full top safe area: ${JSON.stringify(surface)}`);
        assert.equal(surface.bottom, fixture.height, 'list background still reaches the bottom');
        assert.equal(surface.titleTop, fixture.titleTop, 'list content retains its safe inset and layout spacing');
        assert.notEqual(surface.background, 'rgba(0, 0, 0, 0)', 'list surface is opaque');
        if (fixture.safeTop) assert.ok(surface.listOnTop, 'the list surface covers the map in the iOS status bar area');
        if (fixture.safeTop) {
            await waitFor(`document.querySelectorAll('.fm-place-card').length === 20`);
            await screenshot('ios-list-top-safe-area');
            const scrolled = await evaluate(`(() => {
                const scroll = document.querySelector('.fm-map-list__scroll');
                scroll.scrollTop = 400;
                const hit = document.elementFromPoint(innerWidth / 2, 20);
                return { scrollTop: scroll.scrollTop, contentTop: scroll.getBoundingClientRect().top,
                    safeAreaIsBackground: hit?.matches('.fm-map-list') };
            })()`);
            assert.ok(scrolled.scrollTop > 0, 'the actual populated list scrolls');
            assert.equal(scrolled.contentTop, fixture.safeTop, 'scroll viewport stays below the status bar');
            assert.ok(scrolled.safeAreaIsBackground, 'scrolling cannot paint rows over the safe-area background');
            await screenshot('ios-list-scrolled-safe-area');
        }
        await click('[data-tour="listView"]');
        await waitFor(`!document.querySelector('.fm-map-list')`);
        assert.equal(await evaluate(`document.querySelector('.fm-map-canvas').getBoundingClientRect().top`), 0, 'returning to the map retains its edge-to-edge surface');
        assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'safe-area list toggle has no browser errors');
    }
    longList = false;

    // Random discovery shares the list's center choices and keeps the choice above its actions.
    for (const [width, height, dark] of [[1280, 900, false], [390, 844, false], [320, 844, true]]) {
        await navigate('map&random=1', width, height);
        await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(dark ? 'dark' : 'light')}`);
        await waitFor(`!!document.querySelector('[aria-labelledby="random-food-title"] .fm-map-list__scope:not([disabled])')`);
        const panel = '[aria-labelledby="random-food-title"]';
        const primaryButton = await evaluate(`(() => {
            const style = getComputedStyle(document.querySelector('${panel} .fm-button--primary'));
            const color = document.createElement('canvas').getContext('2d');
            color.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--theme-primary').trim();
            const theme = color.fillStyle;
            color.fillStyle = style.backgroundColor;
            const background = color.fillStyle;
            color.fillStyle = style.color;
            const text = color.fillStyle;
            color.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--theme-on-primary').trim();
            return { text, background, theme, onPrimary: color.fillStyle };
        })()`);
        assert.equal(primaryButton.text, primaryButton.onPrimary, 'the random panel keeps the standard primary text color');
        assert.ok(['#e2789f', '#ff8fb1'].includes(primaryButton.theme), 'the real page uses one of the original default pinks');
        assert.equal(primaryButton.background, primaryButton.theme, 'the web primary button keeps the original default pink background');
        const layout = await evaluate(`(() => {
            const panel = document.querySelector('${panel}'), choice = panel.querySelector('.fm-map-list__scope').getBoundingClientRect();
            const close = panel.querySelector('[aria-label="关闭随机美食"]') || panel.querySelector('.fm-icon-button');
            const heading = panel.querySelector('h3').getBoundingClientRect();
            return { text: panel.textContent, choice: choice.top, details: panel.querySelector('h4').getBoundingClientRect().bottom,
                actions: [...panel.querySelectorAll('button')].find(button => button.textContent.includes('再换一家')).getBoundingClientRect().top,
                close: close.getBoundingClientRect().left, title: heading.right };
        })()`);
        assert.ok(!layout.text.includes('按当前地图中心重新抽取'), 'obsolete redraw action is gone');
        assert.ok(layout.choice > layout.details && layout.choice < layout.actions, 'center choice sits between details and actions');
        assert.ok(layout.close >= layout.title, 'random close is in the top-right header slot');
        const before = requests.filter(entry => entry.path === '/places/random').length;
        await click(`${panel} .fm-map-list__scope`);
        await waitFor(`!!document.querySelector('[role="menuitemradio"]')`);
        await evaluate(`[...document.querySelectorAll('[role="menuitemradio"]')].find(button => button.textContent.includes('地图中心')).click()`);
        await waitFor(`!!document.querySelector('${panel} .fm-map-list__scope:not([disabled])')`);
        assert.equal(requests.filter(entry => entry.path === '/places/random').length, before + 1, 'choosing map center starts one fresh draw');
        assert.equal(requests.filter(entry => entry.path === '/places/random').at(-1).query.exclude_ids, undefined, 'changing center clears prior exclusions');
        await click(`${panel} .fm-map-list__scope`);
        await waitFor(`!!document.querySelector('[role="menuitem"]')`);
        await evaluate(`[...document.querySelectorAll('[role="menuitem"]')].find(button => button.textContent.includes('在地图上选')).click()`);
        await waitFor(`!!document.querySelector('.fm-notice button')`);
        await click('.fm-notice button');
        await waitFor(`document.querySelector('${panel} .fm-map-list__scope:not([disabled])')?.textContent.includes('选定的位置')`);
        assert.equal(requests.filter(entry => entry.path === '/places/random').length, before + 2, 'custom map selection starts one fresh draw');
        const chosenCenter = requests.filter(entry => entry.path === '/places/random').at(-1).query;
        await waitFor(`!document.querySelector('[role="menuitemradio"]')`);
        await click(`${panel} .fm-map-list__scope`);
        await waitFor(`document.querySelectorAll('.fm-map-list__radius-chip').length === 5`);
        const scopeGeometry = await evaluate(`(() => {
            const menu = document.querySelector('.fm-map-list__radius-options').closest('[role="menu"]');
            const r = menu.getBoundingClientRect();
            return { left:r.left, right:r.right, top:r.top, bottom:r.bottom,
                selected:[...menu.querySelectorAll('.fm-map-list__radius-chip')].find(e=>e.getAttribute('aria-checked')==='true').textContent };
        })()`);
        assert.ok(scopeGeometry.left >= 0 && scopeGeometry.right <= width && scopeGeometry.top >= 0 && scopeGeometry.bottom <= height, 'scope popover stays within viewport');
        assert.equal(scopeGeometry.selected, '5 公里内', 'random keeps the legacy default');
        await screenshot(`random-scope-${width}-${dark ? 'dark' : 'light'}`);
        await click('.fm-map-list__radius-chip');
        await waitFor(`document.querySelector('${panel} .fm-map-list__scope:not([disabled])')?.textContent.includes('500 米内')`);
        assert.ok(await evaluate(`document.querySelector('${panel}').querySelector('p').textContent.includes('500 米内')`), 'intro follows the selected radius');
        const scoped = requests.filter(entry => entry.path === '/places/random').at(-1).query;
        assert.equal(scoped.radiusKm, '0.5');
        assert.equal(scoped.lat, chosenCenter.lat); assert.equal(scoped.lng, chosenCenter.lng);
        assert.equal(scoped.excludeIds, undefined, 'range change clears recent places');
        assert.equal(requests.filter(entry => entry.path === '/places/random').length, before + 3, 'range selection starts exactly one draw');
        await screenshot(`random-center-${width}`);
        assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'random center controls have no browser errors');
    }

    await navigate('radar', 500, 500);
    await waitFor(`document.querySelectorAll('svg text').length===6`);
    const radar = await evaluate(`(() => {const s=document.querySelector('svg');return {texts:[...s.querySelectorAll('text')].map(e=>e.textContent),labels:[...s.querySelectorAll('[role="button"]')].map(e=>e.getAttribute('aria-label')),fills:[...s.querySelectorAll('polygon')].filter(e=>e.getAttribute('fill')!=='none').map(e=>({points:e.getAttribute('points'),opacity:e.getAttribute('fill-opacity')})),circles:s.querySelectorAll('circle').length};})()`);
    assert.deepEqual(radar.texts, ['中式正餐','快餐简餐','火锅烧烤','甜品烘焙','咖啡茶饮','异国料理'], 'the radar draws only the six category names');
    assert.deepEqual(radar.labels, ['中式正餐：很喜欢','快餐简餐：喜欢','火锅烧烤：待了解','甜品烘焙：一般','咖啡茶饮：一般','异国料理：很喜欢'], 'axis values remain available to screen readers');
    assert.equal(radar.fills.length, 4, 'only four adjacent known-axis pairs get fills');
    assert.ok(radar.fills.every(fill => fill.points.startsWith('150,150 ') && fill.points.split(' ').length===3 && fill.opacity==='0.2'), 'each fill is a translucent triangle rooted at the center');
    assert.equal(radar.circles, 5, 'the unknown axis has no fabricated value marker');
    await screenshot('radar-six-labels-and-fill');
    assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'radar has no browser errors');

    // A distant exhibition must finish moving before its venue card measures avoidance.
    for (const [width, height, zoom] of [[1280, 900, 13], [390, 844, 18]]) {
        await navigate('map&deferredCamera=1&exhibition=1', width, height);
        await waitFor(`!!document.querySelector('[data-exhibition-venue]') && !!window.__WEB_LAYOUT_MAP`);
        await evaluate(`window.__WEB_LAYOUT_MAP.setZoom(${zoom})`);
        await click('[data-exhibition-venue]');
        await waitFor(`!document.querySelector('[data-exhibition-venue]') && !!document.querySelector('.fm-card-host,.fm-skin-card') && !window.__WEB_LAYOUT_MAP.pendingCamera`);
        await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
        const venue = await evaluate(`(() => {
            const map = window.__WEB_LAYOUT_MAP;
            return { point: map.lngLatToContainer([113.36,23.1]), zoom: map.getZoom(), pans: map.autoPans,
                center: map.center, card: document.querySelector('.fm-card-host,.fm-skin-card').textContent };
        })()`);
        assert.ok(venue.pans.every(pan => !pan.duringCameraMove), `${width}px: venue card must not interrupt a long camera move: ${JSON.stringify(venue)}`);
        assert.equal(venue.zoom, Math.max(16, zoom), 'venue focus zooms in when needed and preserves a closer view');
        assert.ok(Math.abs(venue.center[0] - 113.36) < 0.02 && Math.abs(venue.center[1] - 23.1) < 0.02, 'final center stays near the distant venue');
        assert.ok(venue.point.x >= 12 && venue.point.x <= width - 12 && venue.point.y >= 12 && venue.point.y <= height - 12, 'venue remains inside the map after card avoidance');
        assert.ok(venue.card.includes('广州展会场馆') && venue.card.includes('导航'), 'the venue card still opens with navigation');
        assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'exhibition address focus has no browser errors');
        await screenshot(`exhibition-venue-${width}`);
    }

    // A public /p/:id link normalizes through the real navigation code and opens its card without a marker click.
    for (const [width, height] of [[1280, 900], [390, 844]]) {
        await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 }, sessionId);
        await command('Page.navigate', { url: `http://127.0.0.1:${server.httpServer.address().port}/p/99?deferredCamera=1&qq_aio_chat_type=2` }, sessionId);
        await waitFor(`!!document.querySelector('.fm-card-host,.fm-skin-card') && !!window.__WEB_LAYOUT_MAP && !window.__WEB_LAYOUT_MAP.pendingCamera`);
        const shared = await evaluate(`(() => {
            const map = window.__WEB_LAYOUT_MAP;
            return { text:document.querySelector('.fm-card-host,.fm-skin-card').textContent, zoom:map.getZoom(), pans:map.autoPans,
                point:map.lngLatToContainer([120.025,30.02]), cameras:map.cameraMoves.length, url:location.pathname+location.search };
        })()`);
        assert.ok(shared.text.includes(focusPlace.name) && shared.text.includes('导航'), 'share links automatically open the matching place card');
        assert.equal(shared.url, '/', 'share parameters are consumed after normalization');
        assert.equal(shared.zoom, 16);
        assert.equal(shared.cameras, 1, 'a share link focuses exactly once');
        assert.ok(shared.pans.every(pan => !pan.duringCameraMove), 'card positioning cannot interrupt share navigation');
        assert.ok(shared.point.x >= 12 && shared.point.x <= width - 12 && shared.point.y >= 12 && shared.point.y <= height - 12, 'shared marker stays on screen');
        if (width >= 640) {
            const rating = ':is(.fm-card-host, .fm-skin-card) button[aria-label^="评价："]';
            await waitFor(`document.querySelector(${JSON.stringify(rating)})?.textContent.includes('预计你会给')`);
            assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${rating} strong:last-of-type`)})?.textContent`), '3.6', 'the place card emphasizes the predicted digits');
        }
        await screenshot(`share-link-card-${width}`);
        const checkInEntry = ':is(.fm-card-host, .fm-skin-card) button[aria-label="打卡"]';
        assert.ok(await evaluate(`(() => {
            const entry = document.querySelector(${JSON.stringify(checkInEntry)});
            return entry?.previousElementSibling?.textContent.includes('评价') && !!entry.nextElementSibling?.querySelector('[aria-haspopup="menu"]');
        })()`), 'the check-in action sits between rating and more');
        assert.ok(await evaluate(`(() => {
            const entry = document.querySelector(${JSON.stringify(checkInEntry)});
            const row = entry.parentElement.getBoundingClientRect();
            return entry.nextElementSibling.getBoundingClientRect().right <= row.right + 1;
        })()`), 'the action row stays inside the place card');
        // The card ignores touch-through clicks during the first few hundred milliseconds.
        const checkInDialog = '[role="dialog"][aria-label="地点打卡"]';
        await waitFor(`(() => {
            if (document.querySelector('${checkInDialog} form textarea') || window.__WEB_LAYOUT_ERRORS.length) return true;
            document.querySelector(${JSON.stringify(checkInEntry)})?.click();
            return false;
        })()`);
        assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'opening check-in renders without browser errors');
        await click(`${checkInDialog} button[aria-label="关闭"]`);
        await waitFor(`!document.querySelector('${checkInDialog}')`);
        await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, sessionId);
        await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }, sessionId);
        await waitFor(`!document.querySelector('.fm-card-host,.fm-skin-card')`);
        assert.equal(await evaluate('window.__WEB_LAYOUT_MAP.cameraMoves.length'), 1, 'closing a shared card does not reopen it');
        assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'share links have no browser errors');
    }

    await navigate('rating', 1280, 900);
    await waitFor(`document.querySelector('[role="dialog"]')?.textContent.includes('预计你会给')`);
    assert.ok(await evaluate(`[...document.querySelectorAll('[role="dialog"] strong')].some(element => element.textContent === '3.6')`), 'the rating panel emphasizes the predicted digits');

    // Exercise the real list -> MapView -> card flow, including AMap's default deferred camera move.
    listHasPlace = true;
    for (const [width, height] of [[1280, 900], [390, 844]]) {
        await navigate('map&deferredCamera=1', width, height);
        await waitFor(`!!document.querySelector('[data-tour="listView"]:not([disabled])')`);
        // 列表只开一次：从列表打开的地点关掉后回到列表，第二轮直接再点
        await click('[data-tour="listView"]');
        for (let selection = 1; selection <= 2; selection += 1) {
            await waitFor(`document.querySelector('.fm-place-card__title')?.textContent === '列表定位回归面馆'`);
            assert.equal(await evaluate(`document.querySelector('.fm-place-card__personal strong')?.textContent ?? null`), '3.6', 'the place list emphasizes the predicted digits');
            await click('.fm-place-card__title');
            await waitFor(`getComputedStyle(document.querySelector('.fm-map-list')).visibility === 'hidden' && !!document.querySelector('.fm-card-host,.fm-skin-card') && window.__WEB_LAYOUT_MAP.cameraMoves.length === ${selection} && !window.__WEB_LAYOUT_MAP.pendingCamera`);
            await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
            const focused = await evaluate(`(() => {
                const map = window.__WEB_LAYOUT_MAP;
                return { point: map.lngLatToContainer([120.025,30.02]), zoom: map.getZoom(), pans: map.autoPans };
            })()`);
            assert.ok(focused.pans.every(pan => !pan.duringCameraMove), `${width}px selection ${selection}: card avoidance must not interrupt the camera move: ${JSON.stringify(focused)}`);
            assert.equal(focused.zoom, 17, 'selecting a list place applies the detail zoom');
            assert.ok(focused.point.x >= 12 && focused.point.x <= width - 12 && focused.point.y >= 12 && focused.point.y <= height - 12, `${width}px selection ${selection}: selected place stays on screen`);
            await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, sessionId);
            await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }, sessionId);
            await waitFor(`!document.querySelector('.fm-card-host,.fm-skin-card') && getComputedStyle(document.querySelector('.fm-map-list')).visibility === 'visible'`);
        }
        assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'list selection has no browser errors');
    }
    const leafTileRequested = new Promise(resolve => { requestLeafTile = resolve; });
    await navigate('map&markerBand=1&deferredCamera=1', 1280, 900);
    await waitFor(`window.__foodMapMarkers?.snapshot?.visibleNodes.map(node => node.count).sort().join() === '1,2,2' &&
        window.__foodMapMarkers.txns.size === 0`);
    await evaluate(`(() => {
        const animate = Element.prototype.animate;
        window.__markerTravel = [];
        const standalone = [...window.__foodMapMarkers.entries.values()].find(entry => entry.node.count === 1);
        window.__standaloneMarker = standalone.marker;
        window.__standalonePosition = [...standalone.marker.position];
        window.__standaloneTravel = standalone.parts.travel;
        window.__standaloneAnimations = 0;
        Element.prototype.animate = function (keyframes, options) {
            if (this.matches('.fm-marker__travel')) window.__markerTravel.push(keyframes);
            if (this === window.__standaloneTravel) window.__standaloneAnimations += 1;
            return animate.call(this, keyframes, options);
        };
        const map = window.__WEB_LAYOUT_MAP;
        map.emit('movestart');
        map.emit('zoomstart');
        map.setZoom(13);
        map.emit('moveend');
    })()`);
    const tileRequestTimeout = AbortSignal.timeout(5000);
    const releaseLeafTile = await Promise.race([
        leafTileRequested,
        new Promise((_, reject) => tileRequestTimeout.addEventListener('abort', () => reject(new Error('Target marker tile was not requested'))))
    ]);
    let pendingSplit;
    try {
        // Keep the successful response pending beyond the store's fallback deadline.
        await evaluate(`import('/src/map/markerTiles.js').then(({ BAND_SWITCH_WAIT_MS }) =>
            new Promise(resolve => setTimeout(resolve, BAND_SWITCH_WAIT_MS + 150)))`);
        await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        pendingSplit = await evaluate(`({
            counts: window.__foodMapMarkers.snapshot.visibleNodes.map(node => node.count).sort(),
            animations: window.__markerTravel.length
        })`);
    } finally {
        releaseLeafTile();
    }
    await waitFor(`window.__foodMapMarkers.snapshot.visibleNodes.length === 4 &&
        window.__foodMapMarkers.snapshot.visibleNodes.every(node =>
            window.__foodMapMarkers.engine.memberKeys(node).every(key => key.startsWith('place:'))) &&
        window.__foodMapMarkers.txns.size === 0`);
    const standalone = await evaluate(`(() => {
        const entry = window.__foodMapMarkers.entries.get('place:5');
        return { sameMarker: entry.marker === window.__standaloneMarker, position: entry.marker.position,
            initialPosition: window.__standalonePosition, animations: window.__standaloneAnimations };
    })()`);
    assert.equal(standalone.sameMarker, true, 'the standalone marker keeps its existing view');
    assert.deepEqual(standalone.position, standalone.initialPosition, 'the standalone marker keeps its geographic anchor through the split');
    assert.equal(standalone.animations, 0, 'the standalone marker has no split motion');
    const splitTravel = await evaluate('window.__markerTravel');
    const finalChildTrips = splitTravel.slice(pendingSplit.animations).filter(frames => frames[0]?.transform?.startsWith('translate(') &&
        frames[0].transform !== 'translate(0px, 0px)' && frames.at(-1)?.transform === 'translate(0px, 0px)');
    assert.deepEqual(
        { pending: pendingSplit, totalTravelAnimations: splitTravel.length, finalChildTrips: finalChildTrips.length },
        { pending: { counts: [1, 2, 2], animations: 0 }, totalTravelAnimations: 3, finalChildTrips: 3 },
        'zoom preserves both old clusters while waiting, then moves all three detail nodes once'
    );
    await evaluate(`(() => {
        window.__markerTravel.length = 0;
        const map = window.__WEB_LAYOUT_MAP;
        map.emit('movestart');
        map.emit('zoomstart');
        map.setZoom(12);
        map.emit('moveend');
    })()`);
    await waitFor(`window.__foodMapMarkers.snapshot.markerBand.kind === 'aggregate' && window.__foodMapMarkers.txns.size === 0`);
    const mergeTravel = await evaluate('window.__markerTravel');
    const mergeTrips = mergeTravel.filter(frames => frames[0]?.transform === 'translate(0px, 0px)' &&
        frames.at(-1)?.transform?.startsWith('translate(') && frames.at(-1).transform !== 'translate(0px, 0px)');
    assert.equal(mergeTrips.length, 2, 'zoom back moves both children toward the aggregate');
    assert.equal(mergeTravel.length, 3, 'zoom back also repositions the cluster whose membership changed');
    assert.deepEqual(await evaluate('window.__standaloneMarker.position'), standalone.initialPosition,
        'the standalone marker keeps its geographic anchor through the merge');
    await evaluate(`window.__WEB_LAYOUT_MAP.setZoom(13)`);
    await waitFor(`window.__foodMapMarkers.entries.get('place:5')?.marker === window.__standaloneMarker &&
        window.__foodMapMarkers.txns.size === 0`);
    await evaluate(`(() => {
        const map = window.__WEB_LAYOUT_MAP;
        map.emit('zoomstart');
        map.zoom = 13.075;
        map.positionMarkers();
        map.emit('zoomchange');
    })()`);
    const intermediatePosition = await evaluate('window.__standaloneMarker.position');
    await evaluate(`(() => {
        const map = window.__WEB_LAYOUT_MAP;
        map.zoom = 13.3;
        map.positionMarkers();
        map.emit('zoomchange');
    })()`);
    const precisePosition = await evaluate('window.__standaloneMarker.position');
    assert.ok(Math.abs(precisePosition[0] - 119.977) < 1e-7 && Math.abs(precisePosition[1] - 29.983) < 1e-7,
        'the next active zoom-in can refine the displayed coordinate');
    assert.ok(intermediatePosition[0] > Math.min(standalone.position[0], precisePosition[0]) &&
        intermediatePosition[0] < Math.max(standalone.position[0], precisePosition[0]),
        'the marker is between its previous anchor and exact position during the zoom');
    await evaluate(`(() => {
        const map = window.__WEB_LAYOUT_MAP;
        map.setZoom(12);
        map.emit('moveend');
    })()`);
    await waitFor(`window.__foodMapMarkers.snapshot.markerBand.kind === 'aggregate' && window.__foodMapMarkers.txns.size === 0`);
    assert.deepEqual(await evaluate('window.__standaloneMarker.position'), precisePosition,
        'zooming out retains the exact anchor once displayed');
    assert.equal(await evaluate('window.__standaloneAnimations'), 0, 'refining during a camera zoom adds no marker-only travel');
    assert.deepEqual(await evaluate('window.__WEB_LAYOUT_ERRORS'), [], 'marker tile zoom has no browser errors');

    await navigate('map', 1280, 900);
    await waitFor(`!!document.querySelector('header [data-tour="more"]')`);
    const homeLink = 'header a[href="/home"]';
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(homeLink)})?.textContent.trim()`), '东方饭联地图');
    await click(homeLink);
    await waitFor(`['/home', '/home/'].includes(location.pathname) && !!document.querySelector('.home__title')`);

    console.log(JSON.stringify({ passed: true, overlap, wide, scope, radarFillCount: radar.fills.length, markerBandSplit: splitTravel.length, markerBandMerge: mergeTravel.length, screenshots: scratch }));
    await command('Browser.close');
} catch (error) { console.error(error); console.error('Artifacts: ' + scratch); process.exitCode = 1; }
finally { socket?.close(); processHandle?.kill(); await server.close(); }
