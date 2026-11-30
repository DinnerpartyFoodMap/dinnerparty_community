const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const express = require('express');
const jwt = require('jsonwebtoken');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dinner-ui-'));
process.env.DB_FILE = path.join(directory, 'ui.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const { JWT_SECRET } = require('../../modules/accounts/services/jwtSecret');
let browser, server, vite;

async function main() {
    init();
    const users = {};
    for (const [key, name] of [['organizer', '聚餐发起人'], ['member', '提案住民']]) {
        const id = randomUUID();
        db._raw.prepare('INSERT INTO User (id, username, password, avatar_url) VALUES (?, ?, ?, ?)').run(id, name, 'unused', key === 'member' ? '/uploads/member.png' : null);
        users[key] = { id, token: jwt.sign({ id }, JWT_SECRET) };
    }
    db._raw.prepare('INSERT INTO Place (id, name, category, longitude, latitude) VALUES (42, ?, ?, 120, 30)').run('地图标记面馆', '面食');
    const frontend = path.resolve(__dirname, '../../../frontend');
    const { createServer } = await import(pathToFileURL(path.join(frontend, 'node_modules/vite/dist/node/index.js')).href);
    vite = await createServer({ root: frontend, server: { middlewareMode: true, hmr: false }, appType: 'custom', logLevel: 'warn' });
    const app = express();
    app.use(express.json());
    app.use('/dinners', require('../../modules/community/routes/dinners'));
    app.get('/uploads/member.png', (_req, res) => res.type('svg').send('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="20" fill="pink"/></svg>'));
    const mapPlace = { id: 42, name: '真实标记测试店', longitude: 120, latitude: 30, category: '面食', description: '' };
    const mapResponses = {
        '/users/me': { user: { id: users.organizer.id, username: '聚餐发起人' } },
        '/places/42': mapPlace, '/places/overlay': { own: [mapPlace], hidden_ids: [] }, '/categories': [], '/api/favorites': [],
        '/places/tiles/manifest': { v: 1, version: 'empty', generated_at: 1, count: 0, dict: '000000000000', levels: [{ tile: 2, cell: 9, minZoom: 0, maxZoom: 7 }, { tile: 5, cell: 12, minZoom: 8, maxZoom: 10 }, { tile: 8, cell: 14, minZoom: 11, maxZoom: 12 }], leaf: { tile: 12, minZoom: 13 }, tiles: { 2: {}, 5: {}, 8: {}, 12: {} } },
        '/places/tiles/000000000000/dict': { v: 1, tags: [], regions: [] }
    };
    for (const [route, response] of Object.entries(mapResponses)) app.get(route, (_req, res) => res.json(response));
    // 复用现有 AMap SDK 替身，真实选点器/MapView/标记控制器保持执行。
    const mapHarness = fs.readFileSync(path.join(frontend, 'tests/integration/place-location-harness.jsx'), 'utf8');
    const mapSdk = mapHarness.slice(mapHarness.indexOf('class LngLat'), mapHarness.indexOf('function Harness()'));
    app.get('/__dinner_ui', async (req, res) => res.type('html').send(await vite.transformIndexHtml(req.url,
        `<!doctype html><html lang="zh"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}</style></head><body><div id="root"></div><script>window.__DINNER_USERS=${JSON.stringify(users)};${mapSdk}</script><script type="module" src="/tests/integration/dinner-harness.jsx"></script></body></html>`)));
    app.use(vite.middlewares);
    server = await new Promise(resolve => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/__dinner_ui`);
    await page.getByRole('heading', { name: '发起聚餐' }).waitFor();
    await page.getByRole('button', { name: '返回活动列表' }).waitFor();
    await page.getByLabel('活动标题').fill('周末聚餐');
    assert.equal(await page.getByLabel('开始时间（可选）').inputValue(), '');
    assert.equal(await page.getByRole('switch', { name: '开始时间（可选）' }).count(), 0);
    const date = await page.getByLabel('开始时间（可选）').boundingBox();
    const calendar = await page.getByRole('button', { name: '选择日期时间' }).boundingBox();
    assert.ok(calendar.x >= date.x + date.width - 1 && Math.abs(calendar.y - date.y) < 2, `日历图标在日期框右侧 ${JSON.stringify({ date, calendar })}`);
    await page.getByRole('button', { name: '从地图选择地点' }).click();
    await page.getByRole('button', { name: '选择地图标记' }).click();
    await page.getByTestId('map-picker').waitFor({ state: 'hidden' });
    assert.equal(await page.getByLabel('聚餐地点（可选）').inputValue(), '地图标记面馆');
    assert.equal(await page.getByRole('switch', { name: '接受提案' }).isChecked(), true);
    await page.getByRole('button', { name: '创建聚餐活动' }).click();
    await page.getByRole('heading', { name: '加入者' }).waitFor();
    const id = db._raw.prepare('SELECT id FROM DinnerEvent WHERE title = ?').get('周末聚餐').id;
    const row = () => db._raw.prepare('SELECT * FROM DinnerEvent WHERE id = ?').get(id);
    assert.equal(row().accept_proposals, 1);
    assert.equal(await page.getByRole('switch', { name: '接受提案' }).count(), 0, '详情页不提供接受提案开关');
    assert.equal(row().start_time, null);
    const summary = page.locator('section').first();
    assert.equal(await summary.getByText('地点：地图标记面馆', { exact: true }).count(), 1);
    assert.equal(await summary.getByText('时间：时间待定', { exact: true }).count(), 1);
    assert.equal(await summary.getByText(/发起人：/).count(), 0);
    const badge = page.locator('.dinner-organizer-badge');
    assert.equal(await badge.innerText(), '发起人');
    assert.equal(await badge.evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(255, 221, 87)');
    await page.getByRole('button', { name: '复制分享链接' }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `聚餐发起人在地图标记面馆发起了一次聚餐，快来看看吧：http://127.0.0.1:${server.address().port}/dinners/${id}/share`);

    const open = async (screen, user = 'organizer') => {
        await page.evaluate(value => window.__DINNER_OPEN(value), { screen, user, id });
        await page.getByRole('heading', { name: screen === 'list' ? '聚餐活动' : '聚餐详情', exact: true }).waitFor();
    };
    await open('detail', 'member');
    await page.getByRole('button', { name: '加入聚餐', exact: true }).click();
    await page.getByRole('button', { name: '保存提案' }).waitFor();
    assert.equal(await page.locator('input[type="datetime-local"]').count(), 1);
    assert.equal(await page.locator('.dinner-member').count(), 2);
    assert.ok((await page.locator('.dinner-member').first().innerText()).includes('聚餐发起人'));
    assert.ok((await page.locator('.dinner-member').nth(1).locator('img').getAttribute('src')).endsWith('/uploads/member.png'));
    for (let number = 1; number <= 3; number++) {
        await page.getByRole('button', { name: '从地图选择地点' }).nth(number - 1).click();
        await page.getByRole('button', { name: '选择地图标记' }).click();
        await page.getByTestId('map-picker').waitFor({ state: 'hidden' });
        assert.equal(await page.getByLabel(`候选地点 ${number}`, { exact: true }).inputValue(), '地图标记面馆');
        if (number > 1) await page.getByLabel(`候选地点 ${number}`, { exact: true }).fill(`候选店${number}`);
    }
    await page.getByRole('button', { name: '从地图选择地点' }).first().click();
    await page.getByRole('button', { name: '取消选点' }).click();
    await page.getByTestId('map-picker').waitFor({ state: 'hidden' });
    assert.equal(await page.getByLabel('候选地点 1', { exact: true }).inputValue(), '地图标记面馆');
    await page.getByLabel('候选时间 1').fill('2099/01/02 18:30:45');
    await page.getByRole('button', { name: '保存提案' }).click();
    await page.getByRole('button', { name: '查看提案' }).waitFor();
    const savedProposal = db._raw.prepare('SELECT * FROM DinnerProposal WHERE dinner_id = ?').get(id);
    assert.equal(JSON.parse(savedProposal.places).length, 3);
    assert.equal(JSON.parse(savedProposal.times).length, 1);
    assert.equal(await page.getByText('候选店2', { exact: true }).count(), 0, '提案正文默认不展示');
    assert.equal(await page.getByRole('button', { name: '查看提案' }).evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
    await page.getByRole('button', { name: '查看提案' }).click();
    await page.getByRole('dialog', { name: '提案住民的提案' }).waitFor();
    assert.equal(await page.getByRole('dialog').getByText('2099/01/02 18:30:45', { exact: true }).count(), 1);
    assert.equal(await page.getByRole('dialog').getByText('候选店2', { exact: true }).count(), 1);
    // 地图选中的站内地点：店名本身是按钮链接（不再另起一行「在地图上查看」），手填的候选店仍是普通文字
    assert.equal(await page.getByRole('dialog').getByRole('link').count(), 0);
    assert.equal(await page.getByRole('dialog').getByRole('button', { name: '候选店2' }).count(), 0);
    await page.getByRole('dialog').getByRole('button', { name: '在地图上打开地图标记面馆' }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.__DINNER_OPENED_PLACES), [[42, { dinnerId: id, proposal: users.member.id }]]);
    // 从地图返回（App 把这条历史记录改成了 /dinners/<id>?proposal=<住民 id>）：详情读完后重新打开那份提案
    await open('list');
    await page.evaluate(value => window.__DINNER_OPEN(value), { screen: 'detail', user: 'organizer', id, proposal: users.member.id });
    await page.getByRole('dialog', { name: '提案住民的提案' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });

    await open('detail');
    await page.getByRole('button', { name: '保存安排' }).waitFor();
    assert.equal(await page.getByText('候选店2', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '查看提案' }).click();
    // 采用地点 / 采用时间：主题色底，靠这一行的右边
    const themePrimary = await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--theme-primary)';
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
    });
    for (const name of ['采用地点', '采用时间']) {
        const adopt = page.getByRole('dialog').getByRole('button', { name, exact: true }).first();
        assert.equal(await adopt.evaluate(element => getComputedStyle(element).backgroundColor), themePrimary, `${name}用主题色底`);
        const [button, line] = await Promise.all([adopt.boundingBox(), adopt.locator('xpath=..').boundingBox()]);
        assert.ok(Math.abs(button.x + button.width - line.x - line.width) < 1, `${name}靠右 ${JSON.stringify({ button, line })}`);
        assert.ok(button.x - line.x > line.width / 2, `${name}在这一行的右半边`);
    }
    await page.getByRole('button', { name: '采用地点' }).nth(1).click();
    const adoptionNotice = page.getByRole('status').filter({ hasText: '已采用，请保存安排' });
    await adoptionNotice.waitFor();
    assert.equal(row().place_name, '地图标记面馆', '采用后尚未保存正式安排');
    assert.equal(await page.getByRole('dialog', { name: '已采用，请保存安排', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '保存安排' }).isEnabled(), true);
    await adoptionNotice.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('input[aria-label="聚餐地点"]')?.value === '候选店2');
    assert.equal(await page.getByLabel('聚餐地点', { exact: true }).inputValue(), '候选店2');
    await page.getByRole('button', { name: '查看提案' }).click();
    await page.getByRole('button', { name: '采用时间', exact: true }).click();
    await adoptionNotice.waitFor();
    assert.equal(row().start_time, null, '采用时间后仍需保存安排');
    assert.equal(await page.getByRole('dialog', { name: '已采用，请保存安排', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '保存安排' }).isEnabled(), true);
    await adoptionNotice.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '保存安排' }).click();
    await page.getByText('地点：候选店2', { exact: true }).waitFor();
    assert.equal(await page.getByRole('switch', { name: '接受提案' }).count(), 0);
    await open('detail', 'member');
    await page.getByRole('button', { name: '保存提案' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '查看提案' }).count(), 1);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '查看提案' }).click();
    await page.getByRole('dialog').waitFor();
    assert.equal(await page.getByRole('dialog').getByText('候选店2', { exact: true }).count(), 1);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    if (process.env.DINNER_UI_ARTIFACT_DIR) {
        fs.mkdirSync(process.env.DINNER_UI_ARTIFACT_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.DINNER_UI_ARTIFACT_DIR, 'dinner-mobile.png') });
    }
    await open('list');
    await page.getByRole('switch', { name: '显示已结束的聚餐' }).waitFor();
    // 原生插件为外部边界；执行真实 NativeDinnerHost、请求与选点会话。
    await page.evaluate(id => window.__DINNER_OPEN({ screen: 'native', user: 'organizer', id }), id);
    await page.waitForFunction(() => window.__DINNER_NATIVE.options && window.__DINNER_NATIVE.listener);
    const emitNative = async (type, requestId) => page.evaluate(({ type, requestId, id }) => {
        const native = window.__DINNER_NATIVE;
        native.listener({ id: native.options.id, type, requestId, values: { dinnerId: id } });
    }, { type, requestId, id });
    await emitNative('detail', 'detail-test');
    await page.waitForFunction(() => window.__DINNER_NATIVE.responses.some(response => response.requestId === 'detail-test'));
    const nativeDetail = await page.evaluate(() => window.__DINNER_NATIVE.responses.find(response => response.requestId === 'detail-test').payload.item);
    assert.equal(nativeDetail.acceptProposals, true);
    assert.equal(nativeDetail.members.length, 2);
    assert.equal(nativeDetail.members[0].isOrganizer, true);
    assert.equal(nativeDetail.members[1].proposal.times.length, 1);
    assert.ok(nativeDetail.shareText.startsWith('聚餐发起人在候选店2发起了一次聚餐，快来看看吧：'));
    for (const cancel of [false, true]) {
        const requestId = cancel ? 'pick-cancel' : 'pick-marker';
        await emitNative('pickPlace', requestId);
        await page.getByTestId('map-picker').waitFor();
        assert.equal(await page.evaluate(() => window.__DINNER_NATIVE.updates.at(-1).mapPicker), true);
        await page.getByRole('button', { name: cancel ? '取消选点' : '选择地图标记' }).click();
        await page.getByTestId('map-picker').waitFor({ state: 'hidden' });
        await page.waitForFunction(requestId => window.__DINNER_NATIVE.responses.some(response => response.requestId === requestId), requestId);
        assert.equal(await page.evaluate(requestId => window.__DINNER_NATIVE.responses.find(response => response.requestId === requestId).payload.place, requestId), cancel ? null : '地图标记面馆');
        assert.equal(await page.evaluate(() => window.__DINNER_NATIVE.updates.at(-1).mapPicker), false);
    }
    await emitNative('pickPlace', 'stale-pick');
    await page.getByTestId('map-picker').waitFor();
    await open('detail', 'member');
    await page.getByTestId('map-picker').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.__DINNER_NATIVE.responses.some(response => response.requestId === 'stale-pick')), false);
    assert.equal(await page.evaluate(() => window.__DINNER_NATIVE.closed.length), 1);
    const previousSession = await page.evaluate(() => window.__DINNER_NATIVE.options.id);
    await page.evaluate(id => window.__DINNER_OPEN({ screen: 'native', user: 'organizer', id }), id);
    await page.waitForFunction(previous => window.__DINNER_NATIVE.options.id !== previous && window.__DINNER_NATIVE.listener, previousSession);
    await emitNative('pickPlace', 'failed-restore');
    await page.getByTestId('map-picker').waitFor();
    await page.evaluate(() => { window.__DINNER_NATIVE.failRestore = true; });
    await page.getByRole('button', { name: '取消选点' }).click();
    await page.getByRole('button', { name: '保存安排' }).waitFor();
    await page.getByTestId('map-picker').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.__DINNER_NATIVE.closed.length), 2, '原生恢复失败后关闭旧页面并回退网页');
    await page.evaluate(() => window.__DINNER_OPEN({ screen: 'create-real', user: 'organizer' }));
    await page.getByRole('heading', { name: '发起聚餐' }).waitFor();
    await page.getByRole('button', { name: '从地图选择地点' }).click();
    await page.waitForFunction(() => window.__TEST_MAPS?.length > 0);
    await page.evaluate(() => window.__TEST_MAPS.at(-1).setZoomAndCenter(16, [120, 30]));
    await page.locator('.fm-marker').filter({ hasText: '真实标记测试店' }).locator('.fm-marker__hit').click();
    await page.getByRole('button', { name: '选择此地点', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('input[aria-label="聚餐地点（可选）"]')?.value === '真实标记测试店');
    await page.getByLabel('活动标题').fill('创建时关闭提案');
    await page.getByRole('switch', { name: '接受提案' }).uncheck();
    await page.getByRole('button', { name: '创建聚餐活动' }).click();
    await page.getByRole('heading', { name: '加入者' }).waitFor();
    const disabledDinner = db._raw.prepare('SELECT id, accept_proposals FROM DinnerEvent WHERE title = ?').get('创建时关闭提案');
    assert.equal(disabledDinner.accept_proposals, 0);
    assert.equal(await page.getByRole('switch', { name: '接受提案' }).count(), 0);
    await page.evaluate(id => window.__DINNER_OPEN({ screen: 'detail', user: 'member', id }), disabledDinner.id);
    await page.getByRole('button', { name: '加入聚餐', exact: true }).click();
    await page.getByRole('button', { name: '退出聚餐', exact: true }).waitFor();
    await page.getByText('发起人已关闭提案提交。', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '保存提案' }).count(), 0);
    assert.deepEqual(errors, []);
    console.log('聚餐浏览器测试通过：创建、地图回填、日历布局、成员头像、提案弹窗、采纳、开关、分享、窄屏与原生选点会话');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await browser?.close();
    await vite?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    db._raw.close();
    fs.rmSync(directory, { recursive: true, force: true });
});
