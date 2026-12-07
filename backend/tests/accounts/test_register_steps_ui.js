'use strict';

// 窄屏分步注册的浏览器验收（AUTH-C08、AUTH-C09）与注册页的群配置。
//
// 前置（由运行者启动，本脚本只连接 localhost）：
//   node frontend/node_modules/vite/bin/vite.js frontend --port 5174 --strictPort
// 所有 /users/* 响应都由 Playwright 拦截，不需要后端。390×780 中文浅色跑功能检查，
// 390 深色与 320×568 日文（浅色 / 深色）逐页截图并检查横向溢出；截图写入
// .claude/relay/runs/dsh-browser/。不打开任何真实外部站点，只拦截 qm.qq.com。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BASE_URL = process.env.REGISTER_UI_BASE_URL || 'http://localhost:5174';
const ORIGIN = new URL(BASE_URL).origin;
const ARTIFACT_DIR = process.env.REGISTER_UI_ARTIFACT_DIR
    || path.resolve(__dirname, '../../../.claude/relay/runs/dsh-browser');
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const TITLES = {
    zh: { group: '加入饭联', name: '起个名字', qq: '验证 QQ', phone: '验证手机号', password: '设置通行密码' },
    ja: { group: '飯連に参加', name: '名前を決める', qq: 'QQ を認証', phone: '電話番号を認証', password: 'パスワードを設定' }
};
const STEPS = ['group', 'name', 'qq', 'phone', 'password'];
const DRAFT_KEY = 'foodmap.registerDraft';

const results = [];
const consoleErrors = new Set();
let browser;
let state;

// 1×1 PNG：自定义群二维码的假图片
const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);

function corsHeaders(extra = {}) {
    return {
        'access-control-allow-origin': ORIGIN,
        'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
        'access-control-allow-headers': 'content-type,x-poll-token',
        'access-control-max-age': '600',
        ...extra
    };
}
function json(route, status, body) {
    return route.fulfill({
        status,
        headers: corsHeaders({ 'content-type': 'application/json; charset=utf-8' }),
        body: JSON.stringify(body)
    });
}
function html(route, status, body) {
    return route.fulfill({
        status,
        headers: corsHeaders({ 'content-type': 'text/html; charset=utf-8' }),
        body
    });
}
function formBody(request) {
    return Object.fromEntries(new URLSearchParams(request.postData() || ''));
}
function requestBody(request) {
    const type = String(request.headers()['content-type'] || '');
    const raw = request.postData() || '';
    if (type.includes('json')) {
        try { return JSON.parse(raw || '{}'); } catch (error) { return {}; }
    }
    return Object.fromEntries(new URLSearchParams(raw));
}
function take(plan) {
    return plan.length > 1 ? plan.shift() : plan[0];
}
function take(plan) {
    return plan.length > 1 ? plan.shift() : plan[0];
}

function resetState(overrides = {}) {
    state = {
        // GET /users/register-group 的假响应；group: null = 用网页内置的群
        registerGroup: { status: 200, body: { group: null } },
        usernameCheckPlan: [{ status: 200, body: { ok: true, username: '测试住民' } }],
        qqChallengePlan: [{ status: 200 }],
        challengeSeq: 0,
        postBodies: [],
        polls: [],
        deletes: [],
        pollPlan: ['waiting'],
        pollCode: '654321',
        phoneCodePlan: [{ status: 200, body: { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 } }],
        phoneVerifyPlan: [{ status: 200, body: { ok: true } }],
        registerPlan: [{ status: 201, body: { user: { id: 'ui-user', username: '测试住民', admin_level: 0, map_settings: {} }, token: 'ui-token' } }],
        resetPlan: [{ status: 200, body: { user: { id: 'ui-user', username: '测试住民', admin_level: 0, map_settings: {} }, token: 'ui-token' } }],
        usernameCheckBodies: [],
        usernameCheckRequestIds: [],
        phoneCodeBodies: [],
        phoneCodeRequestIds: [],
        phoneVerifyBodies: [],
        registerBodies: [],
        registerRequestIds: [],
        verificationCodeBodies: [],
        pendingRoutes: [],
        meUser: { id: 'ui-user', username: '测试住民', admin_level: 0, map_settings: {} },
        ...overrides
    };
}

async function installRoutes(context) {
    await context.route('https://qm.qq.com/**', (route) => route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<!doctype html><title>QQ group</title><p>intercepted</p>'
    }));
    await context.route('https://cdn.example.com/**', (route) => route.fulfill({
        status: 200,
        headers: { 'content-type': 'image/png' },
        body: TINY_PNG
    }));
    await context.route('**/users/**', async (route) => {
        const request = route.request();
        const method = request.method();
        if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: corsHeaders() });
        const url = new URL(request.url());
        const path = url.pathname;

        if (path === '/users/register-group') {
            if (state.registerGroup.network) return route.abort('failed');
            return json(route, state.registerGroup.status, state.registerGroup.body);
        }
        if (path === '/users/username-check' && method === 'POST') {
            state.usernameCheckBodies.push(formBody(request));
            state.usernameCheckRequestIds.push(url.searchParams.get('request_id'));
            const reply = take(state.usernameCheckPlan);
            if (reply.html !== undefined) return html(route, reply.status, reply.html);
            return json(route, reply.status, reply.body);
        }
        if (path === '/users/qq-challenge' && method === 'POST') {
            const body = requestBody(request);
            state.postBodies.push(body);
            const plan = take(state.qqChallengePlan);
            if (plan.status !== 200) return json(route, plan.status, plan.body);
            const seq = ++state.challengeSeq;
            const reset = body.purpose === 'reset_password';
            return json(route, 200, {
                challengeId: `ui-challenge-${seq}`,
                pollToken: `ui-poll-token-${seq}`,
                code: '123456',
                command: reset ? '/找回密码 123456' : '/验证 123456',
                expiresIn: 600,
                groupLabel: '饭联测试群'
            });
        }
        if (path.startsWith('/users/qq-challenge/')) {
            if (method === 'GET') {
                state.polls.push({ at: Date.now(), token: request.headers()['x-poll-token'] || null });
                const status = state.pollPlan.length > 1 ? state.pollPlan.shift() : state.pollPlan[0];
                const body = { status, expiresIn: status === 'verified' ? 1800 : 600 };
                if (status === 'verified') body.verificationCode = state.pollCode;
                return json(route, 200, body);
            }
            if (method === 'DELETE') {
                state.deletes.push({ at: Date.now() });
                return json(route, 200, { status: 'cancelled' });
            }
        }
        if (path === '/users/phone-code' && method === 'POST') {
            state.phoneCodeBodies.push(formBody(request));
            state.phoneCodeRequestIds.push(url.searchParams.get('request_id'));
            const reply = take(state.phoneCodePlan);
            if (reply.html !== undefined) return html(route, reply.status, reply.html);
            return json(route, reply.status, reply.body);
        }
        if (path === '/users/phone-code/verify' && method === 'POST') {
            state.phoneVerifyBodies.push(formBody(request));
            const reply = take(state.phoneVerifyPlan);
            return json(route, reply.status, reply.body);
        }
        if (path === '/users/register' && method === 'POST') {
            state.registerBodies.push(formBody(request));
            state.registerRequestIds.push(url.searchParams.get('request_id'));
            const reply = take(state.registerPlan);
            if (reply.html !== undefined) return html(route, reply.status, reply.html);
            if (reply.pending) {
                state.pendingRoutes.push(route);
                return undefined;
            }
            return json(route, reply.status, reply.body);
        }
        if (path === '/users/password-reset' && method === 'POST') {
            const reply = take(state.resetPlan);
            return json(route, reply.status, reply.body);
        }
        if (path === '/users/verification-code' && method === 'POST') {
            state.verificationCodeBodies.push(formBody(request));
            return json(route, 200, { success: true, expires_in: 300, resend_after: 60 });
        }
        if (path === '/users/me' && method === 'GET') {
            return state.meUser ? json(route, 200, { user: state.meUser }) : json(route, 401, { error: 'unauthorized' });
        }
        if (path === '/users/me/session') return json(route, 200, {});
        return json(route, 404, { error: 'not found' });
    });
}

function attachConsole(page) {
    page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.add(message.text());
    });
    page.on('pageerror', (error) => consoleErrors.add(`pageerror: ${error.message}`));
}

async function screenshot(page, name) {
    const file = path.join(ARTIFACT_DIR, `${name}.png`);
    await page.screenshot({ path: file });
    return path.basename(file);
}

async function acceptPrivacy(page) {
    // 用类名而不是按钮文案：日文界面里按钮是「同意して続行」
    const accept = page.locator('.fm-consent-accept');
    const shown = await accept.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
    if (shown) await accept.click();
}

// 文案随语言变化：这里用结构定位，中文 / 日文都能用
function loginPanel(page) {
    return page.locator('[role="dialog"]:has(.fm-auth-page)');
}

async function openLogin(page) {
    // 上一个检查可能留下注册草稿或假 token：清掉再整页加载，保证从登录面板开始
    await page.evaluate(() => {
        try { sessionStorage.removeItem('foodmap.registerDraft'); } catch (error) { /* ignore */ }
        try {
            localStorage.removeItem('foodmap.registerDraft');
            localStorage.removeItem('token');
        } catch (error) { /* ignore */ }
    }).catch(() => { });
    await page.goto(`${BASE_URL}/settings`, { waitUntil: 'domcontentloaded' });
    await acceptPrivacy(page);
    const dialog = loginPanel(page);
    await dialog.waitFor({ timeout: 20000 });
    return dialog;
}

async function openRegister(page, language = 'zh') {
    await openLogin(page);
    await page.locator('.fm-auth-tabs [role="radio"]').nth(1).click();
    await page.locator('.fm-register__page').waitFor({ timeout: 10000 });
    await expectTitle(page, TITLES[language].group);
    // 全屏页从底部升起：等入场动画结束再量位置和截图
    await page.waitForFunction(() => {
        const element = document.querySelector('.fm-register__nav');
        return !!element && element.getBoundingClientRect().top < 40;
    }, null, { timeout: 5000 }).catch(() => { });
    await page.waitForTimeout(150);
    return panel(page);
}

async function expectTitle(page, text, timeout = 10000) {
    await page.waitForFunction(
        (expected) => document.querySelector('#register-title')?.textContent === expected,
        text,
        { timeout }
    );
}
async function statusText(page) {
    return page.locator('#register-qq-status').innerText();
}
async function waitStatus(page, text, timeout = 12000) {
    await page.waitForFunction(
        (expected) => (document.querySelector('#register-qq-status')?.textContent || '').includes(expected),
        text,
        { timeout }
    );
}
function panel(page) {
    return page.locator('.fm-register__page');
}
function primary(page) {
    return panel(page).locator('.fm-register__footer button[type="submit"]');
}
function nav(page) {
    return panel(page).locator('.fm-register__nav');
}
async function clickPrimary(page) {
    await primary(page).click();
}

// 用 requestAnimationFrame 采样勾选那一行的 translateX：不能只看有没有动画
async function sampleShake(page, triggerSelector = null, duration = 750) {
    return page.evaluate(async ({ triggerSelector, duration }) => {
        const row = document.querySelector('.fm-auth-agree');
        if (!row) throw new Error('没有协议勾选那一行');
        const samples = [];
        const start = performance.now();
        if (triggerSelector) {
            const trigger = document.querySelector(triggerSelector);
            if (!trigger) throw new Error(`找不到触发按钮 ${triggerSelector}`);
            trigger.click();
        }
        await new Promise((resolve) => {
            const tick = (now) => {
                const transform = getComputedStyle(row).transform;
                const match = /^matrix\(([^)]+)\)$/.exec(transform);
                samples.push(match ? Number(match[1].split(',')[4]) : 0);
                if (now - start < duration) requestAnimationFrame(tick);
                else resolve();
            };
            requestAnimationFrame(tick);
        });
        return samples;
    }, { triggerSelector, duration });
}

async function inspectField(page, selector) {
    return page.evaluate((selector) => {
        const probe = document.createElement('span');
        document.body.appendChild(probe);
        const read = (name) => {
            probe.style.color = `var(${name})`;
            return getComputedStyle(probe).color;
        };
        const colors = { primary: read('--theme-primary'), danger: read('--color-danger'), overlay: read('--color-bg-overlay') };
        probe.remove();
        const element = document.querySelector(selector);
        if (!element) throw new Error(`找不到 ${selector}`);
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        return {
            height: box.height, width: box.width, left: box.left,
            border: style.borderTopColor, background: style.backgroundColor, boxShadow: style.boxShadow,
            colors
        };
    }, selector);
}

async function openRegisterIn(target, language = 'zh') {
    await target.goto(`${BASE_URL}/settings`, { waitUntil: 'domcontentloaded' });
    const accept = target.locator('.fm-consent-accept');
    const shown = await accept.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
    if (shown) await accept.click();
    const dialog = loginPanel(target);
    await dialog.waitFor({ timeout: 20000 });
    await target.locator('.fm-auth-tabs [role="radio"]').nth(1).click();
    await target.locator('.fm-register__page').waitFor({ timeout: 10000 });
    await expectTitle(target, TITLES[language].group);
    await target.waitForFunction(() => {
        const element = document.querySelector('.fm-register__nav');
        return !!element && element.getBoundingClientRect().top < 40;
    }, null, { timeout: 5000 }).catch(() => { });
    await target.waitForTimeout(150);
    return panel(target);
}

async function clickExternal(context, locator) {
    const openedPromise = context.waitForEvent('page', { timeout: 5000 }).catch(() => null);
    await locator.click();
    const opened = await openedPromise;
    if (opened) {
        await opened.waitForLoadState('domcontentloaded').catch(() => { });
        const url = opened.url();
        await opened.close();
        return url;
    }
    const urls = await locator.page().evaluate(() => window.__openedUrls || []);
    return urls.at(-1) || '';
}

async function selectRegion(page, value) {
    await page.locator('#register-phone-region').selectOption(value);
}

// 从群页面（已经打开）走到指定页；途中用假接口通过每一步
async function advanceTo(page, target, language = 'zh') {
    const titles = TITLES[language];
    if (target === 'group') return;
    await page.getByRole('checkbox').check();
    await clickPrimary(page);
    await expectTitle(page, titles.name);
    if (target === 'name') return;
    await page.locator('#register-name').fill(language === 'ja' ? 'テスト住民' : '测试住民');
    await clickPrimary(page);
    await expectTitle(page, titles.qq);
    if (target === 'qq') return;
    await page.locator('#register-qq').fill('123456789');
    state.pollPlan = ['verified'];
    await clickPrimary(page);
    await page.locator('#register-command').waitFor();
    await waitStatus(page, language === 'ja' ? 'QQ を認証しました' : 'QQ 已验证');
    await clickPrimary(page);
    await expectTitle(page, titles.phone);
    if (target === 'phone') return;
    await page.locator('#register-phone').fill('13900000000');
    await clickPrimary(page);
    await page.locator('#register-phone-code').waitFor();
    await page.locator('#register-phone-code').fill('123456');
    await expectTitle(page, titles.password);
    if (target === 'password') return;
    throw new Error(`未知目标页 ${target}`);
}

async function openAt(page, target, language = 'zh') {
    await openRegister(page, language);
    await advanceTo(page, target, language);
    return panel(page);
}

// ---- 检查 ----
function check(name, run) {
    return { name, run };
}

const checks = [
    check('第一页结构：无步骤文字、进度条、无边框返回键、协议、复制、一键加群', async () => {
        resetState();
        const page = mainPage;
        await openRegister(page);
        assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.group);
        assert.equal(await page.locator('.fm-register__progress').count(), 1);
        assert.equal(await page.locator('.fm-register__progress').getAttribute('aria-valuemin'), '1');
        assert.equal(await page.locator('.fm-register__progress').getAttribute('aria-valuemax'), '5');
        assert.equal(await page.locator('.fm-register__progress').getAttribute('aria-valuenow'), '1');
        assert.equal(await panel(page).locator('.fm-register__nav').count(), 1, '顶部只有左上角一个按钮');
        assert.equal(await nav(page).getAttribute('aria-label'), '关闭');
        const navStyle = await nav(page).evaluate((element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return { border: style.borderTopWidth, background: style.backgroundColor, left: rect.left, top: rect.top };
        });
        assert.equal(navStyle.border, '0px', '无边框按钮');
        assert.equal(navStyle.background, 'rgba(0, 0, 0, 0)', '无边框按钮');
        assert.ok(navStyle.left < 60 && navStyle.top < 60, `左上角 ${navStyle.left},${navStyle.top}`);
        assert.equal(await nav(page).locator('.material-symbols-outlined').innerText(), 'close', '第一页是关闭图标');

        // 标题上方只有一条进度条，标题下面没有副标题 / 说明文字
        const structure = await page.evaluate(() => {
            const pageElement = document.querySelector('.fm-register__page');
            const progress = document.querySelector('.fm-register__progress');
            const body = document.querySelector('.fm-register__body');
            return {
                children: [...pageElement.children].map((element) => element.className || element.tagName),
                progressBeforeBody: progress.nextElementSibling === body,
                progressAfterNav: progress.previousElementSibling === pageElement.querySelector('.fm-register__nav'),
                bodyChildren: [...body.children].map((element) => element.tagName
                    + (element.id ? `#${element.id}` : '')
                    + (typeof element.className === 'string' && element.className ? `.${element.className.split(' ')[0]}` : '')),
                text: pageElement.innerText
            };
        });
        assert.equal(structure.progressAfterNav, true, '进度条在返回键下面');
        assert.equal(structure.progressBeforeBody, true, '进度条在标题上方');
        assert.deepEqual(structure.bodyChildren, ['H1#register-title', 'DIV.fm-register__fields']);
        assert.equal(/第\s*[0-9一二三四五]+\s*步|共\s*[0-9一二三四五]+\s*步/.test(structure.text), false, '没有「第几步，共几步」');

        // 群：内置的群，群号可以复制，一键加群打开 qm.qq.com
        const groupCard = page.locator('.fm-auth-group');
        await groupCard.locator('strong').waitFor();
        assert.equal(await groupCard.locator('strong').innerText(), '东方project饭联2群');
        assert.match(await groupCard.innerText(), /群号 1053910367/);
        assert.equal(await groupCard.locator('img[alt="QQ群二维码"]').count(), 1, '内置群显示内置二维码');
        const copyButton = groupCard.getByRole('button', { name: '复制', exact: true });
        await copyButton.click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '1053910367');
        await groupCard.getByRole('button', { name: '群号已复制', exact: true }).waitFor();
        const toastText = await page.locator('.fm-toast-layer').innerText().catch(() => '');
        assert.equal(/群号|复制/.test(toastText), false, `复制群号不弹 toast：${toastText}`);
        await page.waitForTimeout(2200);
        assert.equal(await groupCard.getByRole('button', { name: '复制', exact: true }).count(), 1, '2 秒后按钮复原');

        // 不勾协议点主按钮：停在第一页并提示
        await clickPrimary(page);
        await page.locator('#auth-notice').waitFor();
        assert.equal(await page.locator('#auth-notice').innerText(), '请先阅读并勾选同意用户协议和隐私权政策');
        assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.group);

        const external = await clickExternal(mainContext, groupCard.getByRole('button', { name: '一键加群' }));
        assert.equal(external, 'https://qm.qq.com/q/JOuaMrJ6Q8');
        const shot = await screenshot(page, 'register-steps-01-group-light');
        return `内置群、无步骤文字、进度条与返回键正确；${shot}`;
    }),

    check('注册页的群：后端换群、二维码缺省、404 / 断网回退内置群', async () => {
        const page = mainPage;
        // 后端配置了另一个群：名字、群号、链接、二维码都跟着变
        resetState({
            registerGroup: {
                status: 200,
                body: {
                    group: {
                        name: '新饭联群', number: '7654321', join_url: 'https://qm.qq.com/q/CustomGroup',
                        qr_light: 'https://cdn.example.com/qr-light.png', qr_dark: null
                    }
                }
            }
        });
        await openRegister(page);
        const groupCard = page.locator('.fm-auth-group');
        await groupCard.getByText('新饭联群').waitFor();
        assert.match(await groupCard.innerText(), /群号 7654321/);
        const image = groupCard.locator('img');
        await image.waitFor();
        assert.equal(await image.getAttribute('src'), 'https://cdn.example.com/qr-light.png');
        assert.equal(await image.evaluate((element) => element.complete && element.naturalWidth > 0), true, '二维码图片能显示');
        const external = await clickExternal(mainContext, groupCard.getByRole('button', { name: '一键加群' }));
        assert.equal(external, 'https://qm.qq.com/q/CustomGroup');
        const customShot = await screenshot(page, 'register-steps-02-custom-group');

        // 换了群却没给二维码：不显示内置的那张
        resetState({
            registerGroup: {
                status: 200,
                body: { group: { name: '无码群', number: '7654322', join_url: 'https://qm.qq.com/q/NoQR', qr_light: null, qr_dark: null } }
            }
        });
        await openRegister(page);
        await groupCard.getByText('无码群').waitFor();
        assert.equal(await groupCard.locator('img').count(), 0, '没有二维码图片时不显示内置二维码');

        // 404 / 断网：内置的群
        for (const registerGroup of [{ status: 404, body: {} }, { network: true }]) {
            resetState({ registerGroup });
            await openRegister(page);
            await groupCard.locator('strong').waitFor();
            assert.equal(await groupCard.locator('strong').innerText(), '东方project饭联2群');
            assert.match(await groupCard.innerText(), /群号 1053910367/);
            assert.equal(await groupCard.locator('img[alt="QQ群二维码"]').count(), 1);
        }
        return `后端换群生效、无二维码不显示、404 / 断网回退内置群；${customShot}`;
    }),

    check('名字页：重名 / 违规 / 格式错误停在原页，通过后不重复请求', async () => {
        resetState();
        const page = mainPage;
        await openAt(page, 'name');
        assert.equal(await page.locator('.fm-register__progress').getAttribute('aria-valuenow'), '2');
        assert.equal(await nav(page).getAttribute('aria-label'), '返回');

        const input = page.locator('#register-name');
        const message = page.locator('#auth-notice');
        assert.equal(await nav(page).locator('.material-symbols-outlined').innerText(), 'chevron_left', '后面几页是返回图标');
        const cases = [
            { plan: { status: 409, body: { error: '住民名已被使用', code: 'username_exists', field: 'username', requestId: 'srv-request-name-4' } }, text: '住民名已被使用' },
            { plan: { status: 400, body: { error: '这个名字不合适，请换一个', code: 'username_rejected', field: 'username' } }, text: '这个名字不合适' },
            { plan: { status: 400, body: { error: '住民名里有看不见或无法显示的字符，请删掉后再试', code: 'username_invalid', field: 'username' } }, text: '看不见' }
        ];
        let expected = 0;
        for (const item of cases) {
            state.usernameCheckPlan = [item.plan];
            await input.fill(`名字${expected}`);
            await clickPrimary(page);
            await page.waitForFunction((text) => (document.querySelector('#auth-notice')?.textContent || '').includes(text), item.text);
            expected += 1;
            assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.name, '出错停在名字页');
            assert.equal(await input.getAttribute('aria-invalid'), 'true', '输入框标红');
            assert.ok(!(await message.innerText()).includes('请求编号') && !(await message.innerText()).includes('srv-request-name-4'), '4xx 即使带 requestId 也不显示');
            const noticeBox = await message.boundingBox();
            const inputBox = await input.boundingBox();
            assert.ok(noticeBox.y > inputBox.y + inputBox.height, '原因在输入框下面');
            assert.equal(state.usernameCheckBodies.length, expected);
        }

        // 通过后到第三页
        state.usernameCheckPlan = [{ status: 200, body: { ok: true, username: '测试住民' } }];
        await input.fill('测试住民');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);
        assert.equal(state.usernameCheckBodies.length, expected + 1);
        assert.equal(await page.locator('.fm-register__progress').getAttribute('aria-valuenow'), '3');

        // 回到名字页，没改名字再走一遍不重复请求
        await nav(page).click();
        await expectTitle(page, TITLES.zh.name);
        assert.equal(await input.inputValue(), '测试住民');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);
        assert.equal(state.usernameCheckBodies.length, expected + 1, '没改名字不重复检查');
        const shot = await screenshot(page, 'register-steps-03-name-light');
        return `三种错误都在输入框下面，通过后不重复请求；${shot}`;
    }),

    check('QQ 页：按钮依次获取指令 / 复制并打开群 / 下一步，通过后不自动翻页，过期可重新获取', async () => {
        resetState({ pollPlan: ['waiting', 'verified'] });
        const page = mainPage;
        await openAt(page, 'qq');
        const input = page.locator('#register-qq');
        assert.equal(await primary(page).innerText(), '获取验证指令');
        assert.equal(await primary(page).isDisabled(), true, '没有 QQ 号时不能获取指令');
        assert.equal(await page.locator('#register-code').count(), 0, '没有验证码输入框');
        assert.match(await statusText(page), /还没验证/);
        await input.fill('123456789');
        assert.equal(await primary(page).isEnabled(), true);
        await clickPrimary(page);
        await page.locator('#register-command').waitFor();
        assert.deepEqual(state.postBodies[0], { qq: '123456789', purpose: 'register' });
        assert.match(await page.locator('#register-command').innerText(), /在「饭联测试群」@超级饭桶，发送：/);
        assert.equal(await page.locator('#register-command code').innerText(), '/验证 123456');
        await waitStatus(page, '等你在群里发送');
        assert.equal(await primary(page).innerText(), '复制并打开 QQ 群');
        assert.equal(await page.locator('#register-code').count(), 0, '等待时也没有验证码输入框');

        const external = await clickExternal(mainContext, primary(page));
        assert.equal(external, 'https://qm.qq.com/q/JOuaMrJ6Q8', '复制并打开 QQ 群');
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '/验证 123456');
        await page.locator('.fm-toast-layer [role="status"]').getByText('已复制，去群里 @超级饭桶 粘贴发送', { exact: true }).waitFor();
        assert.equal(await page.locator('#auth-notice').count(), 0, '复制指令成功只弹 toast，不再留一行绿字');

        // 复制失败仍然是行内红字
        await page.evaluate(() => { window.__originalExecCommand = document.execCommand; document.execCommand = () => false; });
        try {
            await clickExternal(mainContext, primary(page));
            await page.locator('#auth-notice').getByText('复制失败，请手动输入这条指令', { exact: true }).waitFor();
        } finally {
            await page.evaluate(() => { document.execCommand = window.__originalExecCommand; });
        }
        await waitStatus(page, 'QQ 已验证');
        assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.qq, '通过后不自动翻页');
        assert.equal(await primary(page).innerText(), '下一步');
        const verifiedShot = await screenshot(page, 'register-steps-04-qq-light');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.phone);

        // 过期后主按钮变成「重新获取」
        resetState();
        await openAt(page, 'qq');
        state.pollPlan = ['waiting', 'expired'];
        await page.locator('#register-qq').fill('123456789');
        await clickPrimary(page);
        await page.locator('#register-command').waitFor();
        await page.waitForFunction(() => (document.querySelector('#register-qq-status')?.textContent || '').includes('指令已过期'));
        assert.equal(await primary(page).innerText(), '重新获取');
        await clickPrimary(page);
        await page.waitForFunction(() => document.querySelectorAll('#register-command').length === 1);
        assert.equal(state.postBodies.length, 2, '重新获取发第二条指令');
        assert.equal(state.postBodies[1].qq, '123456789');
        return `按钮顺序、复制并打开、验证后不翻页、过期重新获取均正确；${verifiedShot}`;
    }),

    check('手机页：填满 6 位只核对一次，错码停在原页，改号 / 改区号要重新获取', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openAt(page, 'phone');
        assert.equal(await primary(page).innerText(), '获取验证码');
        assert.equal(await primary(page).isDisabled(), true, '没有手机号时不能发码');
        assert.equal(await page.locator('#register-phone-code').count(), 0);

        await page.locator('#register-phone').fill('13900000000');
        await clickPrimary(page);
        await page.locator('#register-phone-code').waitFor();
        assert.deepEqual(state.phoneCodeBodies[0], {
            qq: '123456789', verificationCode: '654321', countryCode: '86', phone: '13900000000'
        });
        assert.equal(await page.locator('#register-phone-code').isVisible(), true, '发码后出现验证码输入框');
        assert.equal(await primary(page).isDisabled(), true, '码没填满时不能继续');

        // 填满 6 位自动核对，只发一次
        await page.locator('#register-phone-code').fill('123456');
        await expectTitle(page, TITLES.zh.password);
        assert.equal(state.phoneVerifyBodies.length, 1);
        assert.equal(state.phoneVerifyBodies[0].phoneCode, '123456');
        assert.equal(state.phoneVerifyBodies[0].verificationCode, '654321');
        await page.waitForTimeout(600);
        assert.equal(state.phoneVerifyBodies.length, 1, '只核对一次');

        // 从密码页返回不自动跳走
        await nav(page).click();
        await expectTitle(page, TITLES.zh.phone);
        await page.waitForTimeout(1200);
        assert.equal(state.phoneVerifyBodies.length, 1, '返回手机页不自动重发核对');

        // 改手机号：要重新获取
        await page.locator('#register-phone').fill('13900000001');
        assert.equal(await page.locator('#register-phone-code').count(), 0, '改号后验证码输入框收起');
        assert.equal(await primary(page).innerText(), '获取验证码');
        await clickPrimary(page);
        await page.locator('#register-phone-code').waitFor();
        assert.equal(state.phoneCodeBodies[1].phone, '13900000001');
        assert.equal(state.phoneCodeBodies[1].countryCode, '86');

        // 改区号：也要重新获取
        await selectRegion(page, 'HK');
        assert.equal(await primary(page).innerText(), '获取验证码');
        await page.locator('#register-phone').fill('61234567');
        await clickPrimary(page);
        await page.waitForFunction(() => document.querySelectorAll('#register-phone-code').length === 1);
        assert.equal(state.phoneCodeBodies[2].countryCode, '852');
        assert.equal(state.phoneCodeBodies[2].phone, '61234567');
        const shot = await screenshot(page, 'register-steps-05-phone-light');

        // 错码停在原页；改对后到密码页
        state.phoneVerifyPlan = [
            { status: 400, body: { error: '短信验证码错误', field: 'phoneCode' } },
            { status: 200, body: { ok: true } }
        ];
        await page.locator('#register-phone-code').fill('000000');
        await page.waitForFunction(() => (document.querySelector('#auth-notice')?.textContent || '').includes('短信验证码错误'));
        assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.phone, '错码停在手机页');
        assert.equal(await page.locator('#register-phone-code').getAttribute('aria-invalid'), 'true');
        assert.equal(await page.locator('#register-phone-code').inputValue(), '000000', '保留可修正的码');
        await page.locator('#register-phone-code').fill('111111');
        await expectTitle(page, TITLES.zh.password);
        return `发码 / 自动核对 / 改号改区号 / 错码均正确；${shot}`;
    }),

    check('通过手机验证后回去改 QQ 号：QQ 和手机都要重新验证', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openAt(page, 'phone');
        await nav(page).click();
        await expectTitle(page, TITLES.zh.qq);
        await page.locator('#register-qq').fill('123456780');
        assert.match(await statusText(page), /还没验证/);
        assert.equal(await primary(page).innerText(), '获取验证指令');

        state.pollCode = '555555';
        state.pollPlan = ['verified'];
        await clickPrimary(page);
        await page.locator('#register-command').waitFor();
        await waitStatus(page, 'QQ 已验证');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.phone);
        assert.equal(await page.locator('#register-phone-code').count(), 0, '换 QQ 后手机验证也作废');
        assert.equal(await primary(page).innerText(), '获取验证码');
        await page.locator('#register-phone').fill('13900000000');
        await clickPrimary(page);
        await page.locator('#register-phone-code').waitFor();
        assert.equal(state.phoneCodeBodies.at(-1).qq, '123456780');
        assert.equal(state.phoneCodeBodies.at(-1).verificationCode, '555555', '用新 QQ 的最新验证码');
        const shot = await screenshot(page, 'register-steps-06-reverify-light');
        return `改 QQ 后 QQ 与手机都重新验证，用新码 555555；${shot}`;
    }),

    check('密码页：短密码 / 不一致停在原页，提交失败按 field 跳回，提交中不响应', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openAt(page, 'password');
        const password = page.locator('#register-password');
        const confirm = page.locator('#register-confirm');
        await password.fill('123');
        await confirm.fill('123');
        await clickPrimary(page);
        await page.waitForFunction(() => (document.querySelector('#auth-notice')?.textContent || '').includes('通行密码至少 6 位'));
        assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.password);
        assert.equal(state.registerBodies.length, 0);

        await password.fill('secret-1');
        await confirm.fill('secret-2');
        await clickPrimary(page);
        await page.waitForFunction(() => (document.querySelector('#auth-notice')?.textContent || '').includes('两次输入的通行密码不一致'));
        assert.equal(state.registerBodies.length, 0);

        // 短信码被拒：跳回手机页
        await password.fill('secret-1');
        await confirm.fill('secret-1');
        state.registerPlan = [{ status: 400, body: { error: '这个手机号已被其他住民绑定', field: 'phone' } }];
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.phone);
        await page.getByText('这个手机号已被其他住民绑定').waitFor();
        assert.equal(state.registerBodies.length, 1);
        assert.equal(state.registerBodies[0].username, '测试住民');
        assert.equal(state.registerBodies[0].verificationCode, '654321');
        assert.equal(state.registerBodies[0].phoneCode, '123456');

        // 回到密码页提交：住民名错误跳回名字页
        await clickPrimary(page); // 手机页：已核对过，下一步
        await expectTitle(page, TITLES.zh.password);
        state.registerPlan = [{ status: 409, body: { error: '住民名已被使用', field: 'username', requestId: 'srv-request-reg-name' } }];
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.name);
        await page.getByText('住民名已被使用').waitFor();
        assert.ok(!(await page.locator('#auth-notice').innerText()).includes('请求编号'), '4xx 不带请求编号');

        // 再走回密码页：被拒的住民名不再算通过，名字没改也要重新请求 /users/username-check
        state.usernameCheckPlan = [{ status: 200, body: { ok: true, username: '测试住民' } }];
        const nameChecksBefore = state.usernameCheckBodies.length;
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);
        assert.equal(state.usernameCheckBodies.length, nameChecksBefore + 1, '因重名跳回后不改名字，点「下一步」要重新检查');
        await clickPrimary(page); // 已验证
        await expectTitle(page, TITLES.zh.phone);
        await clickPrimary(page); // 已核对过短信码
        await expectTitle(page, TITLES.zh.password);
        state.registerPlan = [{ status: 400, body: { error: '通行密码太简单', field: 'password' } }];
        await clickPrimary(page);
        await page.getByText('通行密码太简单').waitFor();
        assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.password);

        // 提交中：左上角返回与主按钮都不响应
        state.registerPlan = [{ pending: true }];
        await clickPrimary(page);
        await page.waitForFunction(() => document.querySelectorAll('.fm-register__footer button[type="submit"]').length === 1);
        for (let attempt = 0; attempt < 100 && state.pendingRoutes.length === 0; attempt += 1) await page.waitForTimeout(50);
        assert.equal(state.pendingRoutes.length, 1);
        assert.equal(await primary(page).isDisabled(), true);
        assert.equal(await nav(page).isDisabled(), true, '提交中不响应返回');
        await nav(page).click({ force: true }).catch(() => { });
        await page.waitForTimeout(300);
        assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.password);
        await json(state.pendingRoutes.shift(), 409, { error: '住民名已被使用', field: 'username' });
        await expectTitle(page, TITLES.zh.name);
        const shot = await screenshot(page, 'register-steps-07-password-light');
        return `本地校验、按 field 跳页、提交中禁用返回均正确；${shot}`;
    }),

    check('返回键：第一页回到登录，其余上一页；页面上没有步骤文字', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openRegister(page);
        await nav(page).click();
        await page.getByRole('dialog', { name: '博丽大结界通行' }).waitFor();
        // 关闭动画结束后注册页才卸载
        await page.waitForFunction(() => !document.querySelector('#register-title'), null, { timeout: 5000 });
        assert.equal(await page.locator('#register-title').count(), 0, '第一页关闭回到登录');

        await page.getByRole('radio', { name: '初入幻想乡' }).click();
        await page.getByRole('dialog', { name: '登记幻想乡名册' }).waitFor();
        await advanceTo(page, 'password');
        for (const expected of [TITLES.zh.phone, TITLES.zh.qq, TITLES.zh.name, TITLES.zh.group]) {
            assert.equal(await nav(page).locator('.material-symbols-outlined').innerText(), 'chevron_left', '后面几页是 chevron_left');
            await nav(page).click();
            await expectTitle(page, expected);
            const text = await panel(page).innerText();
            assert.equal(/第\s*[0-9一二三四五]+\s*步|共\s*[0-9一二三四五]+\s*步/.test(text), false);
            const navStyle = await nav(page).evaluate((element) => {
                const style = getComputedStyle(element);
                return { border: style.borderTopWidth, background: style.backgroundColor };
            });
            assert.equal(navStyle.border, '0px', `${expected} 的返回键无边框`);
            assert.equal(navStyle.background, 'rgba(0, 0, 0, 0)', `${expected} 的返回键无底色`);
            const bodyChildren = await page.evaluate(() => [...document.querySelector('.fm-register__body').children]
                .map((element) => element.tagName + (element.id ? `#${element.id}` : '')));
            assert.deepEqual(bodyChildren, ['H1#register-title', 'DIV'], `${expected} 只有标题和一项内容，没有说明文字`);
        }
        assert.equal(await nav(page).locator('.material-symbols-outlined').innerText(), 'close', '第一页是 close');
        assert.equal(await nav(page).getAttribute('aria-label'), '关闭');
        await nav(page).click();
        await page.getByRole('dialog', { name: '博丽大结界通行' }).waitFor();
        const shot = await screenshot(page, 'register-steps-08-back-to-login');
        return `第一页关闭、其余逐页返回；${shot}`;
    }),

    check('键盘高度 300 时主按钮仍可见', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openAt(page, 'password');
        await page.setViewportSize({ width: 390, height: 480 });
        try {
            const box = await primary(page).boundingBox();
            assert.ok(box, '主按钮存在');
            assert.ok(box.y >= 0 && box.y + box.height <= 481, `主按钮在 480 高的视口内：${JSON.stringify(box)}`);
            assert.equal(await primary(page).isVisible(), true);
            await screenshot(page, 'register-steps-09-keyboard');
        } finally {
            await page.setViewportSize({ width: 390, height: 780 });
        }
        return '视口高度 390×480 时主按钮完整可见';
    }),

    check('草稿：等待中整页刷新回到验证 QQ，住民名和 QQ 号还在', async () => {
        resetState({
            pollPlan: ['waiting'],
            usernameCheckPlan: [{ status: 200, body: { ok: true, username: '草稿住民' } }]
        });
        const page = mainPage;
        await openRegister(page);
        await page.getByRole('checkbox').check();
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.name);
        await page.locator('#register-name').fill('草稿住民');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);
        await page.locator('#register-qq').fill('123456789');
        await clickPrimary(page);
        await page.locator('#register-command').waitFor();
        await waitStatus(page, '等你在群里发送');

        const draft = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) || 'null'), DRAFT_KEY);
        assert.ok(draft, '等待中保存草稿');
        assert.equal(draft.username, '草稿住民');
        assert.equal(draft.challenge.qq, '123456789');
        assert.deepEqual(Object.keys(draft).sort(), ['challenge', 'expiresAt', 'username']);
        const serialized = JSON.stringify(draft);
        assert.equal(/password|phone|verificationCode|"code"/.test(serialized), false, '草稿里没有密码 / 手机号 / 验证码');
        const nameRequests = state.usernameCheckBodies.length;

        state.pollPlan = ['waiting', 'verified'];
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByRole('dialog', { name: '登记幻想乡名册' }).waitFor({ timeout: 20000 });
        await expectTitle(page, TITLES.zh.qq);
        assert.equal(await page.locator('#register-qq').inputValue(), '123456789');
        await waitStatus(page, 'QQ 已验证');
        await nav(page).click();
        await expectTitle(page, TITLES.zh.name);
        assert.equal(await page.locator('#register-name').inputValue(), '草稿住民');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);
        assert.equal(state.usernameCheckBodies.length, nameRequests, '恢复草稿后不重复检查住民名');
        const shot = await screenshot(page, 'register-steps-10-draft-restore');
        return `刷新后回到验证 QQ，草稿只有住民名 / QQ / 验证；${shot}`;
    }),

    check('草稿：通过后刷新仍显示 QQ 已验证', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openAt(page, 'qq');
        state.pollPlan = ['verified'];
        await page.locator('#register-qq').fill('123456789');
        await clickPrimary(page);
        await page.locator('#register-command').waitFor();
        await waitStatus(page, 'QQ 已验证');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByRole('dialog', { name: '登记幻想乡名册' }).waitFor({ timeout: 20000 });
        await expectTitle(page, TITLES.zh.qq);
        await waitStatus(page, 'QQ 已验证');
        assert.equal(await page.locator('#register-code').count(), 0);
        const shot = await screenshot(page, 'register-steps-11-draft-verified');
        return `验证通过后刷新回到「验证 QQ」且状态为已验证；${shot}`;
    }),

    check('草稿：过期后刷新回到空表单；关闭 / 注册成功删除草稿；登录状态不弹注册', async () => {
        // 过期：挑战过期会删草稿，刷新后不自动打开注册
        resetState();
        const page = mainPage;
        await openAt(page, 'qq');
        state.pollPlan = ['waiting', 'expired'];
        await page.locator('#register-qq').fill('123456789');
        await clickPrimary(page);
        await page.locator('#register-command').waitFor();
        await page.waitForFunction(() => (document.querySelector('#register-qq-status')?.textContent || '').includes('指令已过期'));
        assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), DRAFT_KEY), null, '过期后删草稿');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByRole('dialog', { name: '博丽大结界通行' }).waitFor({ timeout: 20000 });
        assert.equal(await page.locator('#register-title').count(), 0, '过期后刷新回登录，不回到注册');

        // 关闭第一页：删草稿
        resetState({ pollPlan: ['waiting'] });
        await openRegister(page);
        await page.getByRole('checkbox').check();
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.name);
        await page.locator('#register-name').fill('关闭住民');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);
        await page.locator('#register-qq').fill('123456789');
        await clickPrimary(page);
        await page.locator('#register-command').waitFor();
        assert.ok(await page.evaluate((key) => sessionStorage.getItem(key), DRAFT_KEY));
        await nav(page).click();
        await expectTitle(page, TITLES.zh.name);
        await nav(page).click();
        await expectTitle(page, TITLES.zh.group);
        await nav(page).click();
        await page.getByRole('dialog', { name: '博丽大结界通行' }).waitFor();
        assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), DRAFT_KEY), null, '回到登录删草稿');

        // 注册成功：删草稿
        resetState({ pollPlan: ['verified'] });
        await openAt(page, 'password');
        assert.ok(await page.evaluate((key) => sessionStorage.getItem(key), DRAFT_KEY), '注册过程中有草稿');
        await page.locator('#register-password').fill('secret-1');
        await page.locator('#register-confirm').fill('secret-1');
        await clickPrimary(page);
        await page.getByText('名册登记成功，通行凭证已核验').waitFor();
        assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), DRAFT_KEY), null, '注册成功删草稿');
        await page.evaluate(() => localStorage.removeItem('token'));

        // 登录状态下有草稿也不弹注册
        await page.evaluate(({ key, draft }) => {
            localStorage.setItem('token', 'ui-token');
            sessionStorage.setItem(key, JSON.stringify(draft));
        }, {
            key: DRAFT_KEY,
            draft: {
                username: '登录住民',
                challenge: { id: 'ch-login', pollToken: 'poll-login', qq: '123456789', command: '/验证 1', groupLabel: '饭联测试群', status: 'waiting' },
                expiresAt: Date.now() + 600000
            }
        });
        await page.goto(`${BASE_URL}/settings`, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1500);
        assert.equal(await page.locator('#register-title').count(), 0, '登录状态不弹注册');
        const shot = await screenshot(page, 'register-steps-12-draft-cleared');
        return `过期 / 关闭 / 注册成功都删草稿，登录状态不弹注册；${shot}`;
    }),

    check('协议校验：红字在勾选上一行、勾选行抖动并归位、每点一次抖一次、减少动态效果不抖', async () => {
        resetState();
        const page = mainPage;
        await openRegister(page);
        const trigger = '.fm-register__footer button[type="submit"]';
        await clickPrimary(page);
        const notice = page.locator('#auth-notice');
        await notice.waitFor();
        assert.equal(await notice.innerText(), '请先阅读并勾选同意用户协议和隐私权政策');
        const noticeBox = await notice.boundingBox();
        const rowBox = await page.locator('.fm-auth-agree').boundingBox();
        assert.ok(noticeBox.y + noticeBox.height <= rowBox.y + 1, `红字在勾选上一行：${noticeBox.y}+${noticeBox.height} vs ${rowBox.y}`);
        assert.ok(noticeBox.y >= 0 && rowBox.y + rowBox.height <= 780, '红字和勾选都在 390×780 的可见区域内');
        assert.equal(await page.getByRole('checkbox').getAttribute('aria-invalid'), 'true');

        const first = await sampleShake(page, trigger);
        const firstPeak = Math.max(...first.map(Math.abs));
        assert.ok(firstPeak > 4, `勾选那一行左右抖动（峰值 ${firstPeak}px）`);
        assert.ok(Math.abs(first.at(-1)) < 0.6, `抖动最后停在原位（最后 ${first.at(-1)}px）`);
        const second = await sampleShake(page, trigger);
        const secondPeak = Math.max(...second.map(Math.abs));
        assert.ok(secondPeak > 4, '每点一次抖一次');

        await page.getByRole('checkbox').check();
        await page.waitForFunction(() => !document.querySelector('.fm-register__footer #auth-notice'));
        const shot = await screenshot(page, 'register-steps-13-terms-shake');

        // 减少动态效果：不抖，红字照常
        const reduced = await browser.newContext({ viewport: { width: 390, height: 780 }, locale: 'zh-CN', reducedMotion: 'reduce' });
        await installRoutes(reduced);
        const reducedPage = await reduced.newPage();
        reducedPage.setDefaultTimeout(15000);
        reducedPage.on('console', (message) => {
            if (message.type() === 'error') consoleErrors.add(message.text());
        });
        reducedPage.on('pageerror', (error) => consoleErrors.add(`pageerror: ${error.message}`));
        try {
            await openRegisterIn(reducedPage);
            await reducedPage.locator('.fm-register__footer button[type="submit"]').click();
            const reducedNotice = reducedPage.locator('#auth-notice');
            await reducedNotice.waitFor();
            assert.equal(await reducedNotice.innerText(), '请先阅读并勾选同意用户协议和隐私权政策');
            const samples = await sampleShake(reducedPage, null);
            const peak = Math.max(...samples.map(Math.abs));
            assert.ok(peak < 0.6, `减少动态效果时不抖（峰值 ${peak}px）`);
            assert.equal(await reducedPage.evaluate(() => document.documentElement.dataset.motion), 'reduced');
            const reducedShot = await screenshot(reducedPage, 'register-steps-14-terms-reduced');
            return `红字在勾选上方、两次抖动峰值 ${firstPeak.toFixed(1)} / ${secondPeak.toFixed(1)}px 且归位；减少动态效果不抖、红字照常；${shot}、${reducedShot}`;
        } finally {
            await reduced.close();
        }
    }),

    check('手机号已绑定：留在手机页、号码标红、中文 / 日文固定红字、没有验证码框和倒计时，换号立刻重发', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openAt(page, 'phone');
        await page.locator('#register-phone').fill('13900000000');
        state.phoneCodePlan = [{ status: 409, body: { error: '该手机号已绑定现有账号', code: 'phone_already_bound', field: 'phone', requestId: 'srv-request-bind-1' } }];
        await clickPrimary(page);
        const notice = page.locator('#auth-notice');
        await notice.getByText('该手机号已绑定现有账号', { exact: true }).waitFor();
        assert.equal(await page.locator('#register-title').innerText(), TITLES.zh.phone, '留在手机页');
        assert.equal(await page.locator('#register-phone-code').count(), 0, '不出现短信码框');
        assert.equal(await page.locator('#register-phone').getAttribute('aria-invalid'), 'true', '号码框标红');
        assert.ok(!(await notice.innerText()).includes('请求编号') && !(await notice.innerText()).includes('srv-request-bind-1'), '409 不带请求编号');
        assert.equal(await primary(page).innerText(), '获取验证码', '没有倒计时');
        assert.equal(await primary(page).isEnabled(), true);
        await page.waitForTimeout(300);
        const invalid = await inspectField(page, '#register-phone');
        assert.equal(invalid.border, invalid.colors.danger, `号码框红色描边：${invalid.border} vs ${invalid.colors.danger}`);
        const bodiesBefore = state.phoneCodeBodies.length;
        state.phoneCodePlan = [{ status: 200, body: { success: true, phone: '139****0001', expires_in: 300, resend_after: 60 } }];
        await page.locator('#register-phone').fill('13900000001');
        await clickPrimary(page);
        await page.locator('#register-phone-code').waitFor();
        assert.equal(state.phoneCodeBodies.length, bodiesBefore + 1, '换号码可以立刻再发');
        assert.equal(state.phoneCodeBodies.at(-1).phone, '13900000001');
        const shot = await screenshot(page, 'register-steps-15-phone-bound');

        // 日文：同一接口返回 code=phone_already_bound 时用日文固定文案
        resetState({ pollPlan: ['verified'] });
        const ja = await browser.newContext({ viewport: { width: 390, height: 780 }, locale: 'ja-JP' });
        await installRoutes(ja);
        const jaPage = await ja.newPage();
        jaPage.setDefaultTimeout(15000);
        try {
            await openAt(jaPage, 'phone', 'ja');
            await jaPage.locator('#register-phone').fill('13900000000');
            state.phoneCodePlan = [{ status: 409, body: { error: '该手机号已绑定现有账号', code: 'phone_already_bound', field: 'phone' } }];
            await jaPage.locator('.fm-register__footer button[type="submit"]').click();
            await jaPage.locator('#auth-notice').getByText('この電話番号はすでに登録されています', { exact: true }).waitFor();
            assert.equal(await jaPage.locator('#register-title').innerText(), TITLES.ja.phone);
            assert.equal(await jaPage.locator('#register-phone-code').count(), 0);
            const jaShot = await screenshot(jaPage, 'register-steps-16-phone-bound-ja');
            return `中文红字无编号无倒计时、换号立刻重发；日文固定文案正确；${shot}、${jaShot}`;
        } finally {
            await ja.close();
        }
    }),

    check('私信验证码被拒：回到 QQ 页，验证码清空，主按钮变回重新获取或倒计时', async () => {
        resetState({ qqChallengePlan: [{ status: 503, body: { code: 'group_verify_unavailable', error: '群内验证暂不可用' } }] });
        const page = mainPage;
        await openRegister(page);
        await page.getByRole('checkbox').check();
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.name);
        await page.locator('#register-name').fill('私信住民');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);

        await page.locator('#register-qq').fill('123456789');
        await clickPrimary(page);
        await page.getByText('群里验证暂时用不了，改由机器人私信验证码。').waitFor();
        assert.equal(await page.locator('#register-code').count(), 0, '先点获取验证码才出现输入框');
        assert.equal(await primary(page).innerText(), '获取验证码');
        await clickPrimary(page);
        await page.locator('#register-code').waitFor();
        assert.equal(state.verificationCodeBodies.length, 1);
        assert.match(await primary(page).innerText(), /秒后重发|重新获取/);
        await page.locator('#register-code').fill('123456');
        await page.waitForFunction(() => document.querySelector('.fm-register__footer button[type="submit"]')?.textContent === '下一步');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.phone);

        await page.locator('#register-phone').fill('13900000000');
        await clickPrimary(page);
        await page.locator('#register-phone-code').waitFor();
        await page.locator('#register-phone-code').fill('123456');
        await expectTitle(page, TITLES.zh.password);
        await page.locator('#register-password').fill('secret-1');
        await page.locator('#register-confirm').fill('secret-1');

        state.registerPlan = [{ status: 400, body: { error: '验证码错误', field: 'code', requestId: 'srv-request-code-1' } }];
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);
        assert.equal(await page.locator('#register-code').inputValue(), '', '被拒的私信验证码清空');
        const label = await primary(page).innerText();
        assert.match(label, /秒后重发|重新获取/, `主按钮变回重新获取或倒计时：${label}`);
        assert.notEqual(label, '下一步');
        const notice = await page.locator('#auth-notice').innerText();
        assert.match(notice, /验证码错误/);
        assert.ok(!notice.includes('请求编号') && !notice.includes('srv-request-code-1'), '4xx 不带请求编号');
        assert.equal(state.registerBodies.length, 1);
        const shot = await screenshot(page, 'register-steps-17-private-code-rejected');
        return `私信验证码被拒后回到 QQ 页、输入框清空、主按钮「${label}」且不带请求编号；${shot}`;
    }),

    check('密码框按住显示：两个框都有按钮，只显示自己，松开 / 滑出 / 失焦归位，回车不提交', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openAt(page, 'password');
        const password = page.locator('#register-password');
        const confirm = page.locator('#register-confirm');
        const reveals = panel(page).locator('.fm-auth-reveal');
        assert.equal(await reveals.count(), 2, '两个密码框各有一个按住显示的按钮');
        assert.equal(await reveals.first().getAttribute('aria-label'), '按住显示密码');
        await password.fill('secret-1');
        await confirm.fill('secret-2');
        await password.click();
        assert.equal(await page.evaluate(() => document.activeElement.id), 'register-password');

        await reveals.first().hover();
        await page.mouse.down();
        await page.waitForTimeout(80);
        assert.equal(await password.getAttribute('type'), 'text', '按住只显示这一个框');
        assert.equal(await confirm.getAttribute('type'), 'password', '另一个仍是密文');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'register-password', '按住时输入框不丢焦点');
        await page.mouse.up();
        await page.waitForTimeout(80);
        assert.equal(await password.getAttribute('type'), 'password', '松开变回密文');

        await reveals.first().hover();
        await page.mouse.down();
        await page.waitForTimeout(50);
        await page.mouse.move(10, 10);
        await page.mouse.up();
        await page.waitForTimeout(80);
        assert.equal(await password.getAttribute('type'), 'password', '滑出按钮后松开也变回密文');

        await reveals.first().click();
        await page.waitForTimeout(150);
        assert.equal(await password.getAttribute('type'), 'password', '轻点一下不会留在明文');

        await reveals.nth(1).focus();
        await page.keyboard.down('Space');
        await page.waitForTimeout(50);
        assert.equal(await confirm.getAttribute('type'), 'text', '空格按住只显示自己那个框');
        assert.equal(await password.getAttribute('type'), 'password');
        await page.keyboard.up('Space');
        await page.keyboard.down('Enter');
        await page.waitForTimeout(50);
        assert.equal(await confirm.getAttribute('type'), 'text', '回车按住显示');
        await page.keyboard.up('Enter');
        await page.waitForTimeout(80);
        assert.equal(await confirm.getAttribute('type'), 'password');
        assert.equal(state.registerBodies.length, 0, '回车不会提交表单');

        await reveals.nth(1).focus();
        await page.keyboard.down('Space');
        await page.waitForTimeout(50);
        assert.equal(await confirm.getAttribute('type'), 'text');
        await page.evaluate(() => document.activeElement.blur());
        await page.waitForTimeout(80);
        assert.equal(await confirm.getAttribute('type'), 'password', '失去焦点变回密文');
        const shot = await screenshot(page, 'register-steps-18-password-reveal');
        return `两个框按住显示、松开 / 滑出 / 失焦归位、回车不提交均正确；${shot}`;
    }),

    check('设计规范：分步页左右边距 16、输入框 / 区号下拉 44 高 bg-overlay、整宽主按钮 50', async () => {
        resetState({ pollPlan: ['verified'] });
        const page = mainPage;
        await openRegister(page);
        const paddings = await page.evaluate(() => {
            const body = getComputedStyle(document.querySelector('.fm-register__body'));
            const footer = getComputedStyle(document.querySelector('.fm-register__footer'));
            return {
                bodyLeft: body.paddingLeft, bodyRight: body.paddingRight,
                footerLeft: footer.paddingLeft, footerRight: footer.paddingRight
            };
        });
        assert.deepEqual(paddings, { bodyLeft: '16px', bodyRight: '16px', footerLeft: '16px', footerRight: '16px' }, '分步页左右边距 16');
        const pageBox = await panel(page).boundingBox();
        const buttonBox = await primary(page).boundingBox();
        assert.ok(Math.abs(buttonBox.height - 50) <= 0.6, `主按钮 50 高：${buttonBox.height}`);
        assert.ok(Math.abs(buttonBox.width - (pageBox.width - 32)) <= 1.5, `主按钮整宽：${buttonBox.width} vs ${pageBox.width - 32}`);

        await page.getByRole('checkbox').check();
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.name);
        let metrics = await inspectField(page, '#register-name');
        assert.ok(Math.abs(metrics.height - 44) <= 0.6, `住民名输入框 44 高：${metrics.height}`);
        assert.equal(metrics.background, metrics.colors.overlay, '住民名输入框底色 bg-overlay');
        await page.locator('#register-name').fill('测试住民');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.qq);
        await page.locator('#register-qq').fill('123456789');
        await clickPrimary(page);
        await page.locator('#register-command').waitFor();
        await waitStatus(page, 'QQ 已验证');
        await clickPrimary(page);
        await expectTitle(page, TITLES.zh.phone);
        for (const selector of ['#register-phone-region', '#register-phone']) {
            metrics = await inspectField(page, selector);
            assert.ok(Math.abs(metrics.height - 44) <= 0.6, `${selector} 44 高：${metrics.height}`);
            assert.equal(metrics.background, metrics.colors.overlay, `${selector} 底色 bg-overlay`);
        }
        const shot = await screenshot(page, 'register-steps-19-design-metrics');
        return `左右边距 16、主按钮 50 / 整宽、输入框与区号下拉 44 / bg-overlay；${shot}`;
    }),

    check('请求编号：5xx 用响应体里的编号，响应体没有（反向代理 HTML）时用本次请求自己的编号', async () => {
        resetState();
        const page = mainPage;
        await openAt(page, 'name');
        const input = page.locator('#register-name');
        state.usernameCheckPlan = [{ status: 503, body: { error: '服务暂不可用', requestId: 'srv-request-name-5' } }];
        await input.fill('编号住民');
        await clickPrimary(page);
        await page.waitForFunction(() => (document.querySelector('#auth-notice')?.textContent || '').includes('srv-request-name-5'));
        assert.match(await page.locator('#auth-notice').innerText(), /请求编号/);

        state.usernameCheckPlan = [{ status: 502, html: '<html><body>502 Bad Gateway</body></html>' }];
        await input.fill('编号住民二');
        await clickPrimary(page);
        const clientId = state.usernameCheckRequestIds.at(-1);
        assert.ok(clientId && clientId.length >= 8, '客户端请求编号随请求上报');
        await page.waitForFunction((id) => (document.querySelector('#auth-notice')?.textContent || '').includes(id), clientId);
        assert.match(await page.locator('#auth-notice').innerText(), /请求编号/);
        const shot = await screenshot(page, 'register-steps-20-request-id-5xx');
        return `503 用响应体编号、502 HTML 用本次请求编号 ${clientId}；${shot}`;
    })
];

// ---- 视觉检查：390 深色、320×568 日文浅色 / 深色逐页截图并查溢出 ----
async function visualWalk({ width, height, language, dark }) {
    resetState({ pollPlan: ['verified'] });
    const context = await browser.newContext({
        viewport: { width, height },
        locale: language === 'ja' ? 'ja-JP' : 'zh-CN',
        colorScheme: dark ? 'dark' : 'light'
    });
    await context.addInitScript((lng) => {
        try { localStorage.setItem('foodmap.language', lng); } catch (error) { /* ignore */ }
        window.__openedUrls = [];
        const original = window.open;
        window.open = function (url, ...rest) {
            try { window.__openedUrls.push(String(url)); } catch (error) { /* ignore */ }
            return original.call(window, url, ...rest);
        };
    }, language);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
    await installRoutes(context);
    const page = await context.newPage();
    attachConsole(page);
    page.setDefaultTimeout(15000);
    const titles = TITLES[language];
    const theme = dark ? 'dark' : 'light';
    const shots = [];
    try {
        await openRegister(page, language);
        await expectTitle(page, titles.group);
        for (const [index, step] of STEPS.entries()) {
            await expectTitle(page, titles[step]);
            const metrics = await page.evaluate(() => {
                const doc = document.documentElement;
                const title = document.querySelector('#register-title')?.getBoundingClientRect();
                const button = document.querySelector('.fm-register__footer button[type="submit"]')?.getBoundingClientRect();
                const body = document.querySelector('.fm-register__body');
                const pageElement = document.querySelector('.fm-register__page');
                return {
                    docScrollWidth: doc.scrollWidth,
                    innerWidth: window.innerWidth,
                    innerHeight: window.innerHeight,
                    titleRight: title?.right,
                    buttonTop: button?.top,
                    buttonBottom: button?.bottom,
                    bodyScrollWidth: body?.scrollWidth,
                    bodyClientWidth: body?.clientWidth,
                    pageScrollWidth: pageElement?.scrollWidth,
                    pageClientWidth: pageElement?.clientWidth,
                    visibleText: pageElement?.innerText || ''
                };
            });
            const label = `${language}-${theme}-${step}`;
            const shot = await screenshot(page, `register-steps-${label}`);
            shots.push(shot);
            assert.ok(metrics.docScrollWidth <= metrics.innerWidth + 1, `${label} 页面横向溢出：${metrics.docScrollWidth} > ${metrics.innerWidth}`);
            assert.ok((metrics.titleRight || 0) <= metrics.innerWidth, `${label} 标题溢出`);
            assert.ok(metrics.bodyScrollWidth <= metrics.bodyClientWidth + 1, `${label} 表单横向溢出`);
            assert.ok(metrics.pageScrollWidth <= metrics.pageClientWidth + 1, `${label} 页面内容溢出`);
            assert.ok(metrics.buttonTop >= 0 && metrics.buttonBottom <= metrics.innerHeight + 1, `${label} 主按钮不可见：${metrics.buttonTop}..${metrics.buttonBottom}/${metrics.innerHeight}`);
            assert.equal(/第\s*[0-9一二三四五]+\s*步|共\s*[0-9一二三四五]+\s*步|ステップ/.test(metrics.visibleText), false, `${label} 有步骤文字`);
            if (index === 0) {
                await page.getByRole('checkbox').check();
                await clickPrimary(page);
            } else if (step === 'name') {
                await page.locator('#register-name').fill('テスト住民');
                await clickPrimary(page);
            } else if (step === 'qq') {
                await page.locator('#register-qq').fill('123456789');
                await clickPrimary(page);
                await page.locator('#register-command').waitFor();
                // data-tone=success 对应任何语言的「已验证」，不看具体文案
                await page.waitForFunction(() => document.querySelector('#register-qq-status')?.getAttribute('data-tone') === 'success', null, { timeout: 12000 });
                await clickPrimary(page);
            } else if (step === 'phone') {
                await page.locator('#register-phone').fill('13900000000');
                await clickPrimary(page);
                await page.locator('#register-phone-code').waitFor();
                await page.locator('#register-phone-code').fill('123456');
            }
        }
        return shots;
    } finally {
        await context.close();
    }
}

for (const item of [
    { width: 390, height: 780, language: 'zh', dark: true, label: '390 深色' },
    { width: 320, height: 568, language: 'ja', dark: false, label: '320 日文浅色' },
    { width: 320, height: 568, language: 'ja', dark: true, label: '320 日文深色' }
]) {
    checks.push(check(`视觉：${item.label}五页完整可见且无横向溢出`, async () => {
        const shots = await visualWalk(item);
        return `${shots.length} 页截图：${shots.join('、')}`;
    }));
}

async function preflight() {
    let frontend;
    try {
        frontend = await fetch(`${BASE_URL}/settings`);
    } catch (error) {
        console.log(`SKIP register steps UI: ${BASE_URL} is not running (${error.message}).`);
        return false;
    }
    if (!frontend.ok) {
        console.log(`SKIP register steps UI: ${BASE_URL}/settings returned ${frontend.status}.`);
        return false;
    }
    return true;
}

let mainContext;
let mainPage;

async function main() {
    if (!(await preflight())) return;

    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
    mainContext = await browser.newContext({ viewport: { width: 390, height: 780 }, locale: 'zh-CN', colorScheme: 'light' });
    await mainContext.addInitScript(() => {
        window.__openedUrls = [];
        const original = window.open;
        window.open = function (url, ...rest) {
            try { window.__openedUrls.push(String(url)); } catch (error) { /* ignore */ }
            return original.call(window, url, ...rest);
        };
    });
    await mainContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
    await mainContext.route('https://qm.qq.com/**', (route) => route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<!doctype html><title>QQ group</title><p>intercepted</p>'
    }));
    await installRoutes(mainContext);
    mainPage = await mainContext.newPage();
    attachConsole(mainPage);
    mainPage.setDefaultTimeout(15000);

    const only = process.env.REGISTER_UI_ONLY;
    for (const entry of checks) {
        if (only && !entry.name.includes(only)) continue;
        if (process.env.REGISTER_UI_DEBUG) console.log('[check start]', entry.name);
        try {
            const detail = await entry.run();
            results.push({ name: entry.name, ok: true, detail });
            console.log(`PASS ${entry.name}${detail ? ` — ${detail}` : ''}`);
        } catch (error) {
            results.push({ name: entry.name, ok: false, error });
            console.log(`FAIL ${entry.name}: ${error.message}`);
            await screenshot(mainPage, `register-steps-failed-${results.length}`).catch(() => { });
        }
    }

    const failed = results.filter((item) => !item.ok);
    console.log(`\nRegister steps UI: ${results.length - failed.length} passed, ${failed.length} failed.`);
    if (failed.length) {
        for (const item of failed) console.error(`\n[FAILED] ${item.name}\n${item.error.stack}`);
    }
    const errors = [...consoleErrors].slice(0, 10);
    console.log(`\nConsole errors (${consoleErrors.size} unique, first ${errors.length}):`);
    for (const error of errors) console.log(`- ${error.replace(/\s+/g, ' ').slice(0, 500)}`);
    if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(async () => {
    await browser?.close();
});
