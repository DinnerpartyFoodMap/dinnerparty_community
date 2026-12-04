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
    for (const [key, name] of [['organizer', '聚餐发起人'], ['member', '提案住民'], ['outsider', '路过住民']]) {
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
    // 成员提案平铺在加入者下面：没有「查看提案」，也没有弹窗
    const memberProposal = page.getByRole('article', { name: '提案住民的提案' });
    await memberProposal.waitFor();
    const savedProposal = db._raw.prepare('SELECT * FROM DinnerProposal WHERE dinner_id = ?').get(id);
    assert.equal(JSON.parse(savedProposal.places).length, 3);
    assert.equal(JSON.parse(savedProposal.times).length, 1);
    assert.equal(await page.getByRole('button', { name: '查看提案' }).count(), 0);
    assert.equal(await page.getByRole('dialog').count(), 0);
    const [membersHeading, proposalsHeading] = await Promise.all([
        page.getByRole('heading', { name: '加入者' }).boundingBox(), page.getByRole('heading', { name: '成员提案' }).boundingBox()
    ]);
    assert.ok(proposalsHeading.y > membersHeading.y, '成员提案在加入者下面');
    assert.equal(await memberProposal.getByText('2099/01/02 18:30:45', { exact: true }).count(), 1);
    assert.equal(await memberProposal.getByText('候选店2', { exact: true }).count(), 1);
    // 地图选中的站内地点：店名本身是按钮链接，手填的候选店仍是普通文字；成员不能采用
    assert.equal(await memberProposal.getByRole('link').count(), 0);
    assert.equal(await memberProposal.getByRole('button', { name: '候选店2' }).count(), 0);
    assert.equal(await memberProposal.getByRole('button', { name: '采用地点' }).count(), 0);

    // 评论：提案人自己也能回复；空白折叠；按码位算 200 字，超了就在输入框下面提示，不发请求
    const commentInput = memberProposal.getByLabel('评论提案住民的提案');
    const sendComment = memberProposal.getByRole('button', { name: '发送', exact: true });
    const commentRows = memberProposal.locator('.dinner-comment');
    const commentCount = () => db._raw.prepare('SELECT COUNT(*) AS count FROM DinnerProposalComment WHERE dinner_id = ?').get(id).count;
    await commentInput.fill('  第一条   评论 ');
    await sendComment.click();
    await commentRows.filter({ hasText: '第一条 评论' }).waitFor();
    assert.equal(await commentInput.inputValue(), '');
    assert.equal(await memberProposal.getByRole('heading', { name: '评论（1）' }).count(), 1);
    await commentInput.fill('字'.repeat(201));
    await sendComment.click();
    await memberProposal.getByRole('alert').filter({ hasText: '评论不能超过 200 个字' }).waitFor();
    assert.equal(commentCount(), 1);
    await commentInput.fill('😀'.repeat(200));
    await sendComment.click();
    await page.waitForFunction(() => !document.querySelector('.dinner-comments [role="alert"]') && !document.querySelector('input[aria-label="评论提案住民的提案"]').value);
    assert.equal(commentCount(), 2);
    for (const text of ['第三条', '第四条']) {
        await commentInput.fill(text);
        await sendComment.click();
        await commentRows.filter({ hasText: text }).waitFor();
    }
    // 默认只显示最新 3 条，点开显示全部
    assert.equal(await commentRows.count(), 3);
    assert.equal(await commentRows.filter({ hasText: '第一条 评论' }).count(), 0);
    await memberProposal.getByRole('button', { name: '查看全部 4 条评论' }).click();
    assert.equal(await commentRows.count(), 4);
    // 删除自己的评论：先确认
    await commentRows.filter({ hasText: '第四条' }).getByRole('button', { name: '删除提案住民的评论' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '评论已删除' }).waitFor();
    assert.equal(commentCount(), 3);

    // 举报：标题后面的小号「举报」，预填聚餐标题、编号和不带密钥的链接
    await page.getByRole('button', { name: '举报聚餐周末聚餐' }).click();
    const report = await page.evaluate(() => window.__DINNER_FEEDBACK.at(-1));
    assert.equal(report.type, 'report');
    assert.ok(report.content.startsWith(`举报聚餐：周末聚餐（编号 ${id}）\n`) && report.content.includes(`/dinners/${id}\n`), report.content);

    // 没加入的人看不到提案和评论，只有一句提示；也不能评论
    await open('detail', 'outsider');
    await page.getByText('加入聚餐后可以看到大家的提案和评论。', { exact: true }).waitFor();
    assert.equal(await page.getByText('候选店2', { exact: true }).count(), 0);
    assert.equal(await page.getByText(/第三条/).count(), 0);
    assert.equal(await page.getByRole('textbox', { name: /^评论/ }).count(), 0);

    await open('detail');
    const organizerView = page.getByRole('article', { name: '提案住民的提案' });
    await organizerView.getByRole('button', { name: '在地图上打开地图标记面馆' }).click();
    assert.deepEqual(await page.evaluate(() => window.__DINNER_OPENED_PLACES), [[42, { dinnerId: id, proposal: users.member.id }]]);
    // 发起人能删别人的评论，能评论
    assert.equal(await organizerView.getByRole('button', { name: '删除提案住民的评论' }).count(), 3);
    await organizerView.getByLabel('评论提案住民的提案').fill('发起人看过了');
    await organizerView.getByRole('button', { name: '发送', exact: true }).click();
    await organizerView.locator('.dinner-comment').filter({ hasText: '发起人看过了' }).waitFor();
    // 从地图返回（App 把这条历史记录改成了 /dinners/<id>?proposal=<住民 id>）：详情读完后滚到那份提案
    await open('list');
    await page.setViewportSize({ width: 1280, height: 400 });
    await page.evaluate(value => window.__DINNER_OPEN(value), { screen: 'detail', user: 'organizer', id, proposal: users.member.id });
    await page.waitForFunction(() => {
        const target = document.getElementById(document.querySelector('.dinner-proposal')?.id || '_');
        const box = target?.getBoundingClientRect();
        return box && box.top >= -1 && box.top < 120;
    });
    await page.setViewportSize({ width: 1280, height: 900 });

    await open('detail');
    await page.getByRole('button', { name: '保存安排' }).waitFor();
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
        const adopt = page.getByRole('article', { name: '提案住民的提案' }).getByRole('button', { name, exact: true }).first();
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

    // 窄屏：提案和评论不撑出横向滚动，评论输入框和发送按钮在同一行
    await page.setViewportSize({ width: 390, height: 844 });
    const narrowProposal = page.getByRole('article', { name: '提案住民的提案' });
    assert.equal(await narrowProposal.getByText('候选店2', { exact: true }).count(), 1);
    const [narrowInput, narrowSend] = await Promise.all([
        narrowProposal.getByLabel('评论提案住民的提案').boundingBox(), narrowProposal.getByRole('button', { name: '发送', exact: true }).boundingBox()
    ]);
    assert.ok(Math.abs(narrowInput.y + narrowInput.height / 2 - narrowSend.y - narrowSend.height / 2) < 2 && narrowSend.x > narrowInput.x, '发送在输入框右边');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    // 清空有评论的提案前先确认；取消后提案还在
    for (let number = 1; number <= 3; number++) await page.getByLabel(`候选地点 ${number}`, { exact: true }).fill('');
    await page.getByLabel('候选时间 1').fill('');
    await page.getByRole('button', { name: '保存提案' }).click();
    await page.getByRole('alertdialog').getByText(/清空提案会同时删除这份提案下的 \d+ 条评论/).waitFor();
    await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click();
    assert.ok(db._raw.prepare('SELECT 1 FROM DinnerProposal WHERE dinner_id = ?').get(id), '取消后提案还在');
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
    // 原生页的提案平铺与评论：数据由网页整理好（时间、带数字的标题），举报走网页的意见反馈
    assert.equal(nativeDetail.proposalsMode, 'list');
    assert.equal(nativeDetail.canComment, true);
    assert.equal(nativeDetail.canReport, true);
    assert.equal(nativeDetail.commentPreview, 3);
    assert.equal(nativeDetail.members[1].comments.length, 4);
    assert.equal(nativeDetail.members[1].commentsTitle, '评论（4）');
    assert.equal(nativeDetail.members[1].moreComments, '查看全部 4 条评论');
    assert.ok(nativeDetail.members[1].comments.every(comment => comment.canDelete && /^\d{2}\/\d{2} \d{2}:\d{2}$/.test(comment.time)));
    const emitNativeValues = async (type, requestId, values) => page.evaluate(({ type, requestId, values }) => {
        const native = window.__DINNER_NATIVE;
        native.listener({ id: native.options.id, type, requestId, values });
    }, { type, requestId, values });
    const nativeResponse = requestId => page.waitForFunction(requestId => window.__DINNER_NATIVE.responses.find(response => response.requestId === requestId), requestId)
        .then(() => page.evaluate(requestId => window.__DINNER_NATIVE.responses.find(response => response.requestId === requestId), requestId));
    await emitNativeValues('comment', 'comment-test', { dinnerId: id, proposalUserId: users.member.id, content: '  原生 评论 ' });
    const commented = await nativeResponse('comment-test');
    assert.equal(commented.ok, true);
    assert.equal(commented.payload.item.members[1].comments.at(-1).content, '原生 评论');
    await emitNativeValues('comment', 'comment-empty', { dinnerId: id, proposalUserId: users.member.id, content: '   ' });
    assert.deepEqual(await nativeResponse('comment-empty'), { id: await page.evaluate(() => window.__DINNER_NATIVE.options.id), requestId: 'comment-empty', ok: false, message: '评论不能为空' });
    const nativeCommentId = commented.payload.item.members[1].comments.at(-1).id;
    await emitNativeValues('deleteComment', 'comment-delete', { dinnerId: id, commentId: nativeCommentId });
    assert.equal((await nativeResponse('comment-delete')).payload.item.members[1].comments.some(comment => comment.id === nativeCommentId), false);
    await emitNativeValues('report', 'report-test', { dinnerId: id, title: '周末聚餐' });
    assert.equal((await nativeResponse('report-test')).ok, true);
    assert.ok((await page.evaluate(() => window.__DINNER_FEEDBACK.at(-1).content)).startsWith(`举报聚餐：周末聚餐（编号 ${id}）`));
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
    console.log('聚餐浏览器测试通过：创建、地图回填、日历布局、成员头像、提案平铺与评论、只给成员看、举报、采纳、开关、分享、窄屏与原生选点会话');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await browser?.close();
    await vite?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    db._raw.close();
    fs.rmSync(directory, { recursive: true, force: true });
});
