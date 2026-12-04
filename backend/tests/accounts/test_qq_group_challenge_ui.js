'use strict';

// 网页注册 / 找回密码面板的群内反向验证浏览器验收。
//
// 前置（由运行者启动，本脚本只连接 localhost）：
//   DB_FILE=<data.sqlite 的副本> QQ_BOT_ENABLED=false node backend/index.js   # 7000
//   node frontend/node_modules/vite/bin/vite.js frontend --port 5174 --strictPort
// 本地没有官方机器人，真实 POST /users/qq-challenge 只会返回 503；
// 其余状态用 Playwright 的 page.route 拦截 /users/qq-challenge* 的假响应驱动。
// 截图与运行产物写入 .claude/relay/runs/dsh-browser/，不访问任何真实站点、不登录真实账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BASE_URL = process.env.QQ_UI_BASE_URL || 'http://localhost:5174';
const BACKEND_URL = process.env.QQ_UI_BACKEND_URL || 'http://127.0.0.1:7000';
const ORIGIN = new URL(BASE_URL).origin;
const ARTIFACT_DIR = process.env.QQ_UI_ARTIFACT_DIR
    || path.resolve(__dirname, '../../../.claude/relay/runs/dsh-browser');
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const results = [];
const consoleErrors = new Set();
let browser;
let context;
let page;
let state;

const COPY = {
    waiting: '等你在群里发送…（10 分钟内有效）。第一次用：先在群里发「/绑定 你的QQ号」，等管理员确认后，再发上面这条。',
    pending: '已收到。正在等群管理员核对你的 QQ 号（只有第一次需要）。核对通过后这里会自动继续，不用刷新。',
    verified: '验证通过，验证码已经自动填好，直接继续就行。',
    rejected: '没有通过核对。检查 QQ 号有没有填错，再点「重新获取」。',
    expired: '已过期。点「重新获取」拿一条新的指令。',
    unavailable: '群内验证暂时不可用，已改为机器人私信验证码。',
    resetWarning: '只在你本人找回密码时发送。别人让你帮忙发的，不要发。'
};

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

function formBody(request) {
    return Object.fromEntries(new URLSearchParams(request.postData() || ''));
}

function resetChallengeState(overrides = {}) {
    state = {
        interceptPost: true,
        postBodies: [],
        polls: [],
        deletes: [],
        phoneCodeBodies: [],
        registerBodies: [],
        resetBodies: [],
        verificationCodeBodies: [],
        pollPlan: ['waiting'],
        pollCode: '654321',
        challengeSeq: 0,
        ...overrides
    };
}

async function installRoutes() {
    await context.route(/\/users\/qq-challenge(?:\/.*)?$/, async (route) => {
        const request = route.request();
        const method = request.method();
        if (method === 'OPTIONS') {
            return route.fulfill({ status: 204, headers: corsHeaders() });
        }
        const url = new URL(request.url());
        if (method === 'POST' && url.pathname === '/users/qq-challenge') {
            const body = JSON.parse(request.postData() || '{}');
            state.postBodies.push(body);
            if (!state.interceptPost) return route.fallback();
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
        if (method === 'GET') {
            state.polls.push({ at: Date.now(), token: request.headers()['x-poll-token'] || null });
            const status = state.pollPlan.length > 1 ? state.pollPlan.shift() : state.pollPlan[0];
            if (process.env.QQ_UI_DEBUG) console.log('[route GET]', url.pathname, '->', status, 'plan left', state.pollPlan);
            if (status === 'http404') return json(route, 404, { code: 'challenge_not_found', error: '验证请求不存在' });
            const body = {
                status,
                expiresIn: status === 'pending_admin' ? 86400 : status === 'verified' ? 1800 : 600
            };
            if (status === 'verified') body.verificationCode = state.pollCode;
            return json(route, 200, body);
        }
        if (method === 'DELETE') {
            state.deletes.push({ at: Date.now(), token: request.headers()['x-poll-token'] || null });
            return json(route, 200, { status: 'cancelled' });
        }
        return route.fallback();
    });

    await context.route('**/users/phone-code*', async (route) => {
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: corsHeaders() });
        state.phoneCodeBodies.push(formBody(route.request()));
        return json(route, 200, { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 });
    });

    await context.route('**/users/register*', async (route) => {
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: corsHeaders() });
        state.registerBodies.push(formBody(route.request()));
        return json(route, 201, { user: { username: '群验证网页住民' } });
    });

    await context.route('**/users/password-reset*', async (route) => {
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: corsHeaders() });
        state.resetBodies.push(formBody(route.request()));
        return json(route, 200, { user: { username: '网页找回住民' } });
    });

    await context.route('**/users/verification-code*', async (route) => {
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: corsHeaders() });
        state.verificationCodeBodies.push(formBody(route.request()));
        return json(route, 200, { success: true, expires_in: 300, resend_after: 60 });
    });
}

async function screenshot(name) {
    const file = path.join(ARTIFACT_DIR, `${name}.png`);
    await page.screenshot({ path: file });
    return path.basename(file);
}

// 每个检查结束后关掉还开着的登录框，让组件卸载、停止旧挑战的轮询，
// 避免下一次导航时旧的 2 秒轮询抢跑发出真实请求（那只存在于拦截器里的假挑战会 404）。
async function settlePage() {
    try {
        const dialog = page.getByRole('dialog', { name: '博丽大结界通行' });
        if (await dialog.isVisible().catch(() => false)) {
            await dialog.getByRole('button', { name: '关闭', exact: true }).click();
            await dialog.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => { });
        }
    } catch (error) { /* 页面已经离开 */ }
    await page.waitForTimeout(150);
}

async function acceptPrivacyOnce() {
    const accept = page.getByRole('button', { name: '同意并继续' });
    const shown = await accept.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
    if (shown) await accept.click();
}

async function openAuthPage() {
    await page.goto(`${BASE_URL}/settings`, { waitUntil: 'domcontentloaded' });
    await acceptPrivacyOnce();
    const dialog = page.getByRole('dialog', { name: '博丽大结界通行' });
    await dialog.waitFor({ timeout: 20000 });
    return dialog;
}

async function openRegisterForm() {
    const dialog = await openAuthPage();
    await page.getByRole('radio', { name: '初入幻想乡' }).click();
    await page.getByRole('button', { name: '已入群，登记名册' }).click();
    await page.locator('#auth-register-qq').waitFor();
    return dialog;
}

async function openResetForm() {
    const dialog = await openAuthPage();
    await page.getByRole('button', { name: '忘记通行密码？' }).click();
    await page.locator('#auth-reset-qq').waitFor();
    return dialog;
}

function panel(prefix) {
    return page.locator(`#${prefix}-group`);
}

function statusOf(prefix) {
    return page.locator(`#${prefix}-group [role="status"]`);
}

async function waitStatus(prefix, text, timeout = 12000) {
    await page.waitForFunction(
        ({ prefix, text }) => (document.querySelector(`#${prefix}-group [role="status"]`)?.textContent || '').includes(text),
        { prefix, text },
        { timeout }
    );
}

async function waitCodeValue(selector, value, timeout = 8000) {
    await page.waitForFunction(
        ({ selector, value }) => document.querySelector(selector)?.value === value,
        { selector, value },
        { timeout }
    );
}

async function waitFor(predicate, timeout = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        if (predicate()) return;
        await page.waitForTimeout(50);
    }
    assert.fail('等待条件超时');
}

function check(name, run) {
    return { name, run };
}

const checks = [
    check('隐私同意 → 登录框 → 注册面板默认按钮', async () => {
        resetChallengeState();
        const dialog = await openAuthPage();
        assert.ok(await dialog.isVisible());
        const screenshotFile = await screenshot('qq-group-ui-01-auth');
        await page.getByRole('radio', { name: '初入幻想乡' }).click();
        await page.getByRole('button', { name: '已入群，登记名册' }).click();
        await page.locator('#auth-register-qq').waitFor();
        const button = page.getByRole('button', { name: '在群里验证', exact: true });
        assert.equal(await button.count(), 1);
        assert.equal(await button.isVisible(), true);
        return `默认显示「在群里验证」；${screenshotFile}`;
    }),

    check('拿到挑战后显示群名 / 指令 / 复制 / waiting 状态', async () => {
        resetChallengeState();
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await panel('auth-register').waitFor();
        await waitFor(() => state.postBodies.length === 1);
        assert.deepEqual(state.postBodies[0], { qq: '123456789', purpose: 'register' });
        assert.match(await panel('auth-register').innerText(), /去「饭联测试群」@超级饭桶，发送下面这条/);
        assert.equal(await page.locator('#auth-register-group code').innerText(), '/验证 123456');
        assert.equal(await page.getByRole('button', { name: '复制', exact: true }).count(), 1);
        assert.equal(await statusOf('auth-register').innerText(), COPY.waiting);
        assert.equal(await page.getByRole('button', { name: '重新获取', exact: true }).count(), 1);

        await page.getByRole('button', { name: '复制', exact: true }).click();
        await page.getByText('已复制。下一步：去群里 @超级饭桶，粘贴发送').waitFor();
        const clipboard = await page.evaluate(() => navigator.clipboard.readText());
        assert.equal(clipboard, '/验证 123456');
        const screenshotFile = await screenshot('qq-group-ui-02-waiting');
        return `群名、指令、复制、waiting 均正确；${screenshotFile}`;
    }),

    check('每 2 秒轮询：waiting → pending_admin → verified，验证码自动填入并停止轮询', async () => {
        resetChallengeState({ pollPlan: ['waiting', 'pending_admin', 'verified', 'verified'], pollCode: '654321' });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await panel('auth-register').waitFor();
        await waitStatus('auth-register', '等你在群里发送');
        await waitStatus('auth-register', '正在等群管理员核对');
        await waitStatus('auth-register', '验证通过，验证码已经自动填好');
        await waitCodeValue('#auth-register-code', '654321');
        assert.ok(state.polls.length >= 3, `轮询次数 ${state.polls.length}`);
        const gap = state.polls[1].at - state.polls[0].at;
        assert.ok(gap >= 1500 && gap <= 3200, `两次轮询间隔 ${gap}ms`);
        const stoppedAt = state.polls.length;
        await page.waitForTimeout(2600);
        assert.equal(state.polls.length, stoppedAt, 'verified 后应停止轮询');
        const screenshotFile = await screenshot('qq-group-ui-03-verified');
        return `3 次轮询间隔 ${gap}ms，验证码已自动填入，verified 后停止；${screenshotFile}`;
    }),

    check('提交短信验证码请求前再轮询一次，使用最新验证码', async () => {
        resetChallengeState({ pollPlan: ['waiting', 'verified'], pollCode: '777777' });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await waitStatus('auth-register', '验证通过，验证码已经自动填好');
        state.pollCode = '777777';
        await page.locator('#auth-register-phone').fill('13900000000');
        await page.getByRole('button', { name: '获取验证码', exact: true }).first().click();
        await waitFor(() => state.phoneCodeBodies.length === 1);
        assert.equal(state.phoneCodeBodies[0].verificationCode, '777777');
        assert.equal(await page.locator('#auth-register-code').inputValue(), '777777');
        await page.getByText(/短信验证码已发到/).waitFor();
        const screenshotFile = await screenshot('qq-group-ui-04-phone-code');
        return `短信请求使用最新码 777777；${screenshotFile}`;
    }),

    check('注册提交前再轮询一次，提交最新验证码', async () => {
        resetChallengeState({ pollPlan: ['waiting', 'verified'], pollCode: '888888' });
        await openRegisterForm();
        await page.locator('#auth-username-register').fill('群验证网页住民');
        await page.locator('#auth-password-register').fill('secret-1');
        await page.locator('#auth-confirm-password-register').fill('secret-1');
        await page.locator('#auth-register-qq').fill('123456789');
        await page.locator('#auth-register-phone').fill('13900000000');
        await page.locator('#auth-register-phone-code').fill('123456');
        await page.locator('#auth-register-qq').locator('xpath=..').getByRole('button').click();
        await waitStatus('auth-register', '验证通过，验证码已经自动填好');
        state.pollCode = '888888';
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '登记并进入', exact: true }).click();
        await waitFor(() => state.registerBodies.length === 1);
        assert.equal(state.registerBodies[0].verificationCode, '888888');
        assert.equal(state.registerBodies[0].qq, '123456789');
        await page.getByText('名册登记成功，请返回幻想乡住民页面继续').waitFor();
        const screenshotFile = await screenshot('qq-group-ui-05-register-submit');
        return `注册请求使用最新码 888888；${screenshotFile}`;
    }),

    check('找回密码面板：指令为 /找回密码，显示防社工提示', async () => {
        resetChallengeState({ pollPlan: ['waiting'] });
        await openResetForm();
        assert.equal(await page.getByRole('button', { name: '在群里验证', exact: true }).count(), 1);
        await page.locator('#auth-reset-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await panel('auth-reset').waitFor();
        await waitFor(() => state.postBodies.length === 1);
        assert.deepEqual(state.postBodies[0], { qq: '123456789', purpose: 'reset_password' });
        assert.equal(await page.locator('#auth-reset-group code').innerText(), '/找回密码 123456');
        assert.match(await panel('auth-reset').innerText(), new RegExp(COPY.resetWarning));
        const screenshotFile = await screenshot('qq-group-ui-06-reset-warning');
        await page.getByRole('button', { name: '返回登录', exact: true }).click();
        await panel('auth-reset').waitFor({ state: 'hidden' });
        await waitFor(() => state.deletes.length === 1);
        await page.waitForTimeout(400);
        const count = state.polls.length;
        await page.waitForTimeout(2400);
        assert.equal(state.polls.length, count, '找回密码标签切回登录后应停止轮询');
        return `找回密码指令与警告正确；返回登录发 DELETE 并停止轮询；${screenshotFile}`;
    }),

    check('找回密码提交前再轮询一次，提交最新验证码', async () => {
        resetChallengeState({ pollPlan: ['waiting', 'verified'], pollCode: '999999' });
        await openResetForm();
        await page.locator('#auth-reset-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await waitStatus('auth-reset', '验证通过，验证码已经自动填好');
        state.pollCode = '999999';
        await page.locator('#auth-password-reset').fill('new-secret');
        await page.locator('#auth-confirm-password-reset').fill('new-secret');
        await page.getByRole('button', { name: '重设并进入', exact: true }).click();
        await waitFor(() => state.resetBodies.length === 1);
        assert.equal(state.resetBodies[0].verificationCode, '999999');
        await page.getByText('通行密码已重设，请用新密码登录').waitFor();
        const screenshotFile = await screenshot('qq-group-ui-07-reset-submit');
        return `重设密码请求使用最新码 999999；${screenshotFile}`;
    }),

    check('rejected 状态显示对应文字并停止轮询', async () => {
        resetChallengeState({ pollPlan: ['waiting', 'rejected'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await waitStatus('auth-register', COPY.rejected);
        const count = state.polls.length;
        await page.waitForTimeout(2600);
        assert.equal(state.polls.length, count, 'rejected 后应停止轮询');
        const screenshotFile = await screenshot('qq-group-ui-08-rejected');
        return `rejected 文案正确且已停止轮询；${screenshotFile}`;
    }),

    check('404 当作 expired 显示对应文字并停止轮询', async () => {
        resetChallengeState({ pollPlan: ['waiting', 'http404'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await waitStatus('auth-register', COPY.expired);
        const count = state.polls.length;
        await page.waitForTimeout(2600);
        assert.equal(state.polls.length, count, 'expired 后应停止轮询');
        const screenshotFile = await screenshot('qq-group-ui-09-expired');
        return `404 → expired 文案正确且已停止轮询；${screenshotFile}`;
    }),

    check('改 QQ 号发 DELETE、清空面板并停止轮询', async () => {
        resetChallengeState({ pollPlan: ['waiting'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await panel('auth-register').waitFor();
        assert.equal(state.deletes.length, 0);
        await page.locator('#auth-register-qq').fill('123456788');
        await panel('auth-register').waitFor({ state: 'hidden' });
        await waitFor(() => state.deletes.length === 1);
        assert.equal(state.deletes[0].token, 'ui-poll-token-1');
        await page.waitForTimeout(400);
        const count = state.polls.length;
        await page.waitForTimeout(2400);
        assert.equal(state.polls.length, count, '改 QQ 后应停止轮询');
        const screenshotFile = await screenshot('qq-group-ui-10-change-qq');
        return `DELETE 已发、面板清空、轮询停止；${screenshotFile}`;
    }),

    check('切换「注册 / 登录」标签发 DELETE 并停止轮询', async () => {
        resetChallengeState({ pollPlan: ['waiting'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await panel('auth-register').waitFor();
        await page.getByRole('radio', { name: '幻想乡住民' }).click();
        await panel('auth-register').waitFor({ state: 'hidden' });
        await waitFor(() => state.deletes.length === 1);
        await page.waitForTimeout(400);
        const count = state.polls.length;
        await page.waitForTimeout(2400);
        assert.equal(state.polls.length, count, '切换标签后应停止轮询');
        await page.getByRole('radio', { name: '初入幻想乡' }).click();
        await page.getByRole('button', { name: '已入群，登记名册' }).waitFor();
        const screenshotFile = await screenshot('qq-group-ui-11-switch-tab');
        return `DELETE ${state.deletes.length} 次、切换后回到二维码步骤；${screenshotFile}`;
    }),

    check('关闭面板发 DELETE、停止轮询', async () => {
        resetChallengeState({ pollPlan: ['waiting'] });
        const dialog = await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await panel('auth-register').waitFor();
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        await waitFor(() => state.deletes.length === 1);
        const countAfterClose = state.polls.length;
        await page.waitForTimeout(2500);
        assert.equal(state.polls.length, countAfterClose, '关闭后应停止轮询');
        const screenshotFile = await screenshot('qq-group-ui-12-closed');
        return `DELETE 已发、关闭后停止轮询；${screenshotFile}`;
    }),

    check('真实 503 回退为私信验证码，按钮改调 /users/verification-code', async () => {
        resetChallengeState({ interceptPost: false, pollPlan: ['waiting'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await page.getByRole('button', { name: '在群里验证', exact: true }).click();
        await page.getByText(COPY.unavailable).waitFor({ timeout: 15000 });
        const sendButton = page.getByRole('button', { name: '获取验证码', exact: true }).first();
        await sendButton.waitFor();
        assert.equal(await sendButton.isEnabled(), true);
        const screenshotFile = await screenshot('qq-group-ui-13-503-fallback');
        await sendButton.click();
        await waitFor(() => state.verificationCodeBodies.length === 1);
        assert.equal(state.verificationCodeBodies[0].qq, '123456789');
        assert.equal(state.verificationCodeBodies[0].purpose, 'register');
        await page.getByText(/验证码已由饭联机器人私聊发到 QQ 123456789/).waitFor();
        const screenshot2 = await screenshot('qq-group-ui-14-private-code');
        return `503 文案与按钮回退正确，已调用 /users/verification-code；${screenshotFile}、${screenshot2}`;
    })
];

async function preflight() {
    // 这套浏览器验收依赖任务指定的独立后端 / Vite（7000 / 5174）。它们没起时
    // 明确跳过，避免 npm run test:ui 在没有本地服务时直接报连接错误。
    let frontend;
    try {
        frontend = await fetch(`${BASE_URL}/settings`);
    } catch (error) {
        console.log(`SKIP QQ group challenge UI: ${BASE_URL} is not running (${error.message}).`);
        return false;
    }
    if (!frontend.ok) {
        console.log(`SKIP QQ group challenge UI: ${BASE_URL}/settings returned ${frontend.status}.`);
        return false;
    }
    let response;
    try {
        response = await fetch(`${BACKEND_URL}/users/qq-challenge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ qq: '123456789', purpose: 'register' })
        });
    } catch (error) {
        console.log(`SKIP QQ group challenge UI: ${BACKEND_URL} is not running (${error.message}).`);
        return false;
    }
    const body = await response.json().catch(() => ({}));
    assert.equal(response.status, 503, '本地后端应关闭官方机器人，真实挑战接口返回 503');
    assert.equal(body.code, 'group_verify_unavailable');
    return true;
}

async function main() {
    if (!(await preflight())) return;

    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
    context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, locale: 'zh-CN' });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
    page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.add(message.text());
    });
    page.on('pageerror', (error) => consoleErrors.add(`pageerror: ${error.message}`));
    if (process.env.QQ_UI_DEBUG) {
        page.on('response', (response) => {
            if (response.status() >= 400) {
                console.log('[http >=400]', Date.now(), response.status(), response.request().method(), response.url());
            }
        });
        page.on('requestfailed', (request) => {
            if (request.url().includes('/users/')) {
                console.log('[requestfailed]', request.url(), request.failure()?.errorText);
            }
        });
    }
    await installRoutes();

    const only = process.env.QQ_UI_ONLY;
    for (const entry of checks) {
        if (only && !entry.name.includes(only)) continue;
        if (process.env.QQ_UI_DEBUG) console.log('[check start]', entry.name);
        try {
            const detail = await entry.run();
            results.push({ name: entry.name, ok: true, detail });
            console.log(`PASS ${entry.name}${detail ? ` — ${detail}` : ''}`);
        } catch (error) {
            results.push({ name: entry.name, ok: false, error });
            console.log(`FAIL ${entry.name}: ${error.message}`);
            await screenshot(`qq-group-ui-failed-${results.length}`).catch(() => { });
        } finally {
            await settlePage();
        }
    }

    const failed = results.filter((item) => !item.ok);
    console.log(`\nQQ group challenge UI: ${results.length - failed.length} passed, ${failed.length} failed.`);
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
