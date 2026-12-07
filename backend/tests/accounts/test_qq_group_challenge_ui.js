'use strict';

// 网页登录面板的 QQ 群内反向验证浏览器验收（AUTH-C07）。
//
// 前置（由运行者启动，本脚本只连接 localhost）：
//   node frontend/node_modules/vite/bin/vite.js frontend --port 5174 --strictPort
// 所有 /users/* 响应都由 Playwright 拦截，不需要后端；不访问任何真实站点、不登录真实账号。
// 页面只显示 QQ 是否完成验证，没有验证码输入框；只有接口返回 503 group_verify_unavailable 后
// 才出现机器人私信的验证码输入框。截图写入 .claude/relay/runs/dsh-browser/。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BASE_URL = process.env.QQ_UI_BASE_URL || 'http://localhost:5174';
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

// i18n 文案（frontend/src/i18n/locales/zh-CN/auth.json）
const COPY = {
    none: '还没验证',
    waiting: '等你在群里发送',
    pending: '等群管理员核对 QQ 号',
    verified: 'QQ 已验证',
    rejected: '没有通过核对，请检查 QQ 号',
    expired: '指令已过期，请重新获取',
    resetWarning: '只在你本人找回密码时发送。别人让你帮忙发的，不要发。',
    unavailable: '群里验证暂时用不了，改由机器人私信验证码。'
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

function json(route, status, body, extraHeaders = {}) {
    return route.fulfill({
        status,
        headers: corsHeaders({ 'content-type': 'application/json; charset=utf-8', ...extraHeaders }),
        body: JSON.stringify(body)
    });
}

function formBody(request) {
    return Object.fromEntries(new URLSearchParams(request.postData() || ''));
}

function take(plan) {
    return plan.length > 1 ? plan.shift() : plan[0];
}

function resetState(overrides = {}) {
    state = {
        postStatus: 200,
        postBodies: [],
        polls: [],
        deletes: [],
        phoneCodeBodies: [],
        phoneVerifyBodies: [],
        registerBodies: [],
        resetBodies: [],
        verificationCodeBodies: [],
        loginBodies: [],
        loginRequestIds: [],
        loginPlan: [{ status: 401, body: { error: '住民名或通行密码错误' } }],
        pollPlan: ['waiting'],
        pollCode: '654321',
        challengeSeq: 0,
        // 注册页的群：默认返回 null = 用网页内置的群
        registerGroup: { status: 200, body: { group: null } },
        ...overrides
    };
}

async function installRoutes(targetContext = context) {
    // 一个总入口：所有 /users/* 都由假响应回答，绝不连真实后端
    await targetContext.route('**/users/**', async (route) => {
        const request = route.request();
        const method = request.method();
        if (method === 'OPTIONS') {
            return route.fulfill({ status: 204, headers: corsHeaders() });
        }
        const url = new URL(request.url());
        const path = url.pathname;

        if (path === '/users/login' && method === 'POST') {
            state.loginBodies.push(formBody(request));
            state.loginRequestIds.push(url.searchParams.get('request_id'));
            const reply = take(state.loginPlan);
            if (reply.html !== undefined) {
                return route.fulfill({
                    status: reply.status,
                    headers: corsHeaders({ 'content-type': 'text/html; charset=utf-8' }),
                    body: reply.html
                });
            }
            return json(route, reply.status, reply.body);
        }
        if (path === '/users/register-group') {
            if (state.registerGroup && state.registerGroup.network) return route.abort('failed');
            return json(route, state.registerGroup.status, state.registerGroup.body);
        }
        if (path === '/users/qq-challenge' && method === 'POST') {
            const body = JSON.parse(request.postData() || '{}');
            state.postBodies.push(body);
            if (state.postStatus !== 200) {
                return json(route, state.postStatus, { code: 'group_verify_unavailable', error: '群内验证暂不可用，请稍后重试' });
            }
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
                if (process.env.QQ_UI_DEBUG) console.log('[route GET]', path, '->', status, 'plan left', state.pollPlan);
                if (status === 'http404') return json(route, 404, { code: 'challenge_not_found', error: '验证请求不存在' });
                const body = { status, expiresIn: status === 'pending_admin' ? 86400 : status === 'verified' ? 1800 : 600 };
                if (status === 'verified') body.verificationCode = state.pollCode;
                return json(route, 200, body);
            }
            if (method === 'DELETE') {
                state.deletes.push({ at: Date.now(), token: request.headers()['x-poll-token'] || null });
                return json(route, 200, { status: 'cancelled' });
            }
        }
        if (path === '/users/phone-code') {
            state.phoneCodeBodies.push(formBody(request));
            return json(route, 200, { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 });
        }
        if (path === '/users/phone-code/verify') {
            state.phoneVerifyBodies.push(formBody(request));
            return json(route, 200, { ok: true });
        }
        if (path === '/users/register') {
            state.registerBodies.push(formBody(request));
            return json(route, 201, {
                user: { id: 'ui-user', username: '群验证网页住民', admin_level: 0, map_settings: {} },
                token: 'ui-token'
            });
        }
        if (path === '/users/password-reset') {
            state.resetBodies.push(formBody(request));
            return json(route, 200, {
                user: { id: 'ui-user', username: '网页找回住民', admin_level: 0, map_settings: {} },
                token: 'ui-token'
            });
        }
        if (path === '/users/verification-code') {
            state.verificationCodeBodies.push(formBody(request));
            return json(route, 200, { success: true, expires_in: 300, resend_after: 60 });
        }
        if (path === '/users/me') {
            return json(route, 200, { user: { id: 'ui-user', username: '群验证网页住民', admin_level: 0, map_settings: {} } });
        }
        if (path === '/users/me/session') {
            return json(route, 200, {});
        }
        return json(route, 404, { error: 'not found' });
    });
}

async function screenshot(name, target = page) {
    const file = path.join(ARTIFACT_DIR, `${name}.png`);
    await target.screenshot({ path: file });
    return path.basename(file);
}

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

async function clearRegisterDraft() {
    await page.evaluate(() => {
        try { sessionStorage.removeItem('foodmap.registerDraft'); } catch (error) { /* ignore */ }
        try { localStorage.removeItem('foodmap.registerDraft'); } catch (error) { /* ignore */ }
    }).catch(() => { });
}

// 上一个检查里的成功注册 / 重设会真的把假 token 存进本地；清掉再导航，
// 否则后面的检查打开的是已登录页面，不会再弹登录面板。
async function clearStoredAuth() {
    await page.evaluate(() => {
        try { localStorage.removeItem('token'); } catch (error) { /* ignore */ }
    }).catch(() => { });
}

async function openAuthPage() {
    await clearStoredAuth();
    await page.goto(`${BASE_URL}/settings`, { waitUntil: 'domcontentloaded' });
    await acceptPrivacyOnce();
    const dialog = page.getByRole('dialog', { name: '博丽大结界通行' });
    await dialog.waitFor({ timeout: 20000 });
    await clearRegisterDraft();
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

const commandPanel = (prefix) => page.locator(`#${prefix}-command`);
const statusOf = (prefix) => page.locator(`#${prefix}-qq-status`);

function qqRowButton(prefix, name) {
    return page.locator(`#${prefix}-qq`).locator('xpath=..').getByRole('button', { name, exact: true });
}

function phoneCodeButton(prefix) {
    return page.locator(`#${prefix}-phone-code`).locator('xpath=..').getByRole('button');
}

async function waitStatus(prefix, text, timeout = 12000) {
    await page.waitForFunction(
        ({ selector, text }) => (document.querySelector(selector)?.textContent || '').includes(text),
        { selector: `#${prefix}-qq-status`, text },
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

const dialogOf = (p = page) => p.locator('[role="dialog"]:has(.fm-auth-page)');
const footerSubmit = (p = page) => dialogOf(p).locator('.fm-auth-page__footer button[type="submit"]');
const agreeRow = (p = page) => dialogOf(p).locator('.fm-auth-agree');

// 用 requestAnimationFrame 采样勾选那一行的 translateX：不能只看有没有动画
async function sampleShake(target, triggerSelector, duration = 750) {
    return target.evaluate(async ({ triggerSelector, duration }) => {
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

async function inspectField(target, selector) {
    return target.evaluate((selector) => {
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
            height: box.height, width: box.width,
            border: style.borderTopColor, background: style.backgroundColor, boxShadow: style.boxShadow,
            colors
        };
    }, selector);
}

// 新开一个页面（用于减少动态效果等需要独立 context 的检查）
async function openRegisterFormIn(target) {
    await target.goto(`${BASE_URL}/settings`, { waitUntil: 'domcontentloaded' });
    const accept = target.locator('.fm-consent-accept');
    const shown = await accept.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
    if (shown) await accept.click();
    const dialog = dialogOf(target);
    await dialog.waitFor({ timeout: 20000 });
    await target.evaluate(() => {
        try { sessionStorage.removeItem('foodmap.registerDraft'); } catch (error) { /* ignore */ }
        try { localStorage.removeItem('foodmap.registerDraft'); localStorage.removeItem('token'); } catch (error) { /* ignore */ }
    }).catch(() => { });
    await target.getByRole('radio', { name: '初入幻想乡' }).click();
    await target.getByRole('button', { name: '已入群，登记名册' }).click();
    await target.locator('#auth-register-qq').waitFor();
    return dialog;
}

function check(name, run) {
    return { name, run };
}

const checks = [
    check('宽屏注册面板：没有验证码输入框，状态「还没验证」', async () => {
        resetState();
        const dialog = await openRegisterForm();
        assert.ok(await dialog.isVisible());
        assert.equal(await page.locator('#auth-register-code').count(), 0, '不能有 QQ 验证码输入框');
        assert.match(await statusOf('auth-register').innerText(), new RegExp(COPY.none));
        const screenshotFile = await screenshot('auth-qq-01-register-form');
        return `注册表单在对话框里，无验证码框，状态「${COPY.none}」；${screenshotFile}`;
    }),

    check('拿到指令后显示群名 / 指令 / 复制，状态 waiting，仍然没有验证码框', async () => {
        resetState();
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await qqRowButton('auth-register', '在群里验证').click();
        await commandPanel('auth-register').waitFor();
        await waitFor(() => state.postBodies.length === 1);
        assert.deepEqual(state.postBodies[0], { qq: '123456789', purpose: 'register' });
        const text = await commandPanel('auth-register').innerText();
        assert.match(text, /在「饭联测试群」@超级饭桶，发送：/);
        assert.equal(await page.locator('#auth-register-command code').innerText(), '/验证 123456');
        assert.match(await statusOf('auth-register').innerText(), new RegExp(COPY.waiting));
        assert.equal(await qqRowButton('auth-register', '重新获取').count(), 1);
        assert.equal(await page.locator('#auth-register-code').count(), 0, '等待时也没有验证码输入框');

        await commandPanel('auth-register').getByRole('button', { name: '复制指令', exact: true }).click();
        const copiedToast = page.locator('.fm-toast-layer [role="status"]');
        await copiedToast.getByText('已复制，去群里 @超级饭桶 粘贴发送', { exact: true }).waitFor();
        assert.equal(await page.locator('#auth-notice').count(), 0, '复制指令成功不再留一行绿字');
        const clipboard = await page.evaluate(() => navigator.clipboard.readText());
        assert.equal(clipboard, '/验证 123456');

        // 复制失败仍然是面板里的行内红字
        await page.evaluate(() => { window.__originalExecCommand = document.execCommand; document.execCommand = () => false; });
        try {
            await commandPanel('auth-register').getByRole('button', { name: '复制指令', exact: true }).click();
            await page.locator('#auth-notice').getByText('复制失败，请手动输入这条指令', { exact: true }).waitFor();
        } finally {
            await page.evaluate(() => { document.execCommand = window.__originalExecCommand; });
        }
        const screenshotFile = await screenshot('auth-qq-02-waiting');
        return `群名、指令、复制 toast、复制失败行内红字、waiting 正确，无验证码框；${screenshotFile}`;
    }),

    check('轮询 waiting → pending_admin → verified，状态行依次更新，通过后停止轮询', async () => {
        resetState({ pollPlan: ['waiting', 'pending_admin', 'verified'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await qqRowButton('auth-register', '在群里验证').click();
        await commandPanel('auth-register').waitFor();
        await waitStatus('auth-register', COPY.waiting);
        await waitStatus('auth-register', COPY.pending);
        await waitStatus('auth-register', COPY.verified);
        assert.ok(state.polls.length >= 3, `轮询次数 ${state.polls.length}`);
        const gap = state.polls[1].at - state.polls[0].at;
        assert.ok(gap >= 1500 && gap <= 3200, `两次轮询间隔 ${gap}ms`);
        const stoppedAt = state.polls.length;
        await page.waitForTimeout(2600);
        assert.equal(state.polls.length, stoppedAt, 'verified 后应停止轮询');
        assert.equal(await page.locator('#auth-register-code').count(), 0, '通过后也不会出现验证码输入框');
        const screenshotFile = await screenshot('auth-qq-03-verified');
        return `3 次轮询间隔 ${gap}ms，状态依次更新，verified 后停止；${screenshotFile}`;
    }),

    check('提交短信验证码请求前再轮询一次，使用最新验证码', async () => {
        resetState({ pollPlan: ['waiting', 'verified'], pollCode: '777777' });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await qqRowButton('auth-register', '在群里验证').click();
        await waitStatus('auth-register', COPY.verified);
        state.pollCode = '777777';
        await page.locator('#auth-register-phone').fill('13900000000');
        await phoneCodeButton('auth-register').click();
        await waitFor(() => state.phoneCodeBodies.length === 1);
        assert.equal(state.phoneCodeBodies[0].verificationCode, '777777');
        assert.equal(state.phoneCodeBodies[0].qq, '123456789');
        assert.equal(state.phoneCodeBodies[0].countryCode, '86');
        assert.equal(state.phoneCodeBodies[0].phone, '13900000000');
        await page.getByText(/短信验证码已发到/).waitFor();
        const screenshotFile = await screenshot('auth-qq-04-phone-code');
        return `短信请求使用最新码 777777；${screenshotFile}`;
    }),

    check('注册提交前再轮询一次，提交最新验证码', async () => {
        resetState({ pollPlan: ['waiting', 'verified'], pollCode: '888888' });
        await openRegisterForm();
        await page.locator('#auth-username-register').fill('群验证网页住民');
        await page.locator('#auth-register-password').fill('secret-1');
        await page.locator('#auth-register-confirm-password').fill('secret-1');
        await page.locator('#auth-register-qq').fill('123456789');
        await page.locator('#auth-register-phone').fill('13900000000');
        await page.locator('#auth-register-phone-code').fill('123456');
        await qqRowButton('auth-register', '在群里验证').click();
        await waitStatus('auth-register', COPY.verified);
        state.pollCode = '888888';
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '登记并进入', exact: true }).click();
        await waitFor(() => state.registerBodies.length === 1);
        assert.equal(state.registerBodies[0].verificationCode, '888888');
        assert.equal(state.registerBodies[0].qq, '123456789');
        assert.equal(state.registerBodies[0].phoneCode, '123456');
        await page.getByText('名册登记成功，通行凭证已核验').waitFor();
        const screenshotFile = await screenshot('auth-qq-05-register-submit');
        return `注册请求使用最新码 888888；${screenshotFile}`;
    }),

    check('找回密码面板：指令为 /找回密码，显示代发提醒，无验证码框', async () => {
        resetState({ pollPlan: ['waiting'] });
        await openResetForm();
        assert.equal(await page.locator('#auth-reset-code').count(), 0, '不能有 QQ 验证码输入框');
        await page.locator('#auth-reset-qq').fill('123456789');
        await qqRowButton('auth-reset', '在群里验证').click();
        await commandPanel('auth-reset').waitFor();
        await waitFor(() => state.postBodies.length === 1);
        assert.deepEqual(state.postBodies[0], { qq: '123456789', purpose: 'reset_password' });
        assert.equal(await page.locator('#auth-reset-command code').innerText(), '/找回密码 123456');
        assert.match(await commandPanel('auth-reset').innerText(), new RegExp(COPY.resetWarning));
        assert.match(await statusOf('auth-reset').innerText(), new RegExp(COPY.waiting));
        const screenshotFile = await screenshot('auth-qq-06-reset-warning');
        return `找回密码指令与防社工提醒正确；${screenshotFile}`;
    }),

    check('找回密码提交前再轮询一次，提交最新验证码', async () => {
        resetState({ pollPlan: ['waiting', 'verified'], pollCode: '999999' });
        await openResetForm();
        await page.locator('#auth-reset-qq').fill('123456789');
        await qqRowButton('auth-reset', '在群里验证').click();
        await waitStatus('auth-reset', COPY.verified);
        state.pollCode = '999999';
        await page.locator('#auth-reset-password').fill('new-secret');
        await page.locator('#auth-reset-confirm-password').fill('new-secret');
        await page.getByRole('button', { name: '重设并进入', exact: true }).click();
        await waitFor(() => state.resetBodies.length === 1);
        assert.equal(state.resetBodies[0].verificationCode, '999999');
        assert.equal(state.resetBodies[0].newPassword, 'new-secret');
        await page.getByText('通行密码已重设，其他设备需要重新登录').waitFor();
        const screenshotFile = await screenshot('auth-qq-07-reset-submit');
        return `重设请求使用最新码 999999；${screenshotFile}`;
    }),

    check('rejected 状态显示对应文字并停止轮询', async () => {
        resetState({ pollPlan: ['waiting', 'rejected'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await qqRowButton('auth-register', '在群里验证').click();
        await waitStatus('auth-register', COPY.rejected);
        const count = state.polls.length;
        await page.waitForTimeout(2600);
        assert.equal(state.polls.length, count, 'rejected 后应停止轮询');
        assert.equal(await qqRowButton('auth-register', '重新获取').count(), 1);
        const screenshotFile = await screenshot('auth-qq-08-rejected');
        return `rejected 文案正确且已停止轮询；${screenshotFile}`;
    }),

    check('404 当作 expired 显示对应文字并停止轮询', async () => {
        resetState({ pollPlan: ['waiting', 'http404'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await qqRowButton('auth-register', '在群里验证').click();
        await waitStatus('auth-register', COPY.expired);
        const count = state.polls.length;
        await page.waitForTimeout(2600);
        assert.equal(state.polls.length, count, 'expired 后应停止轮询');
        assert.equal(await qqRowButton('auth-register', '重新获取').count(), 1);
        const screenshotFile = await screenshot('auth-qq-09-expired');
        return `404 → expired 文案正确且已停止轮询；${screenshotFile}`;
    }),

    check('改 QQ 号发 DELETE、状态回到「还没验证」并停止轮询', async () => {
        resetState({ pollPlan: ['waiting'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await qqRowButton('auth-register', '在群里验证').click();
        await commandPanel('auth-register').waitFor();
        assert.equal(state.deletes.length, 0);
        await page.locator('#auth-register-qq').fill('123456788');
        await commandPanel('auth-register').waitFor({ state: 'hidden' });
        await waitStatus('auth-register', COPY.none);
        await waitFor(() => state.deletes.length === 1);
        assert.equal(state.deletes[0].token, 'ui-poll-token-1');
        await page.waitForTimeout(400);
        const count = state.polls.length;
        await page.waitForTimeout(2400);
        assert.equal(state.polls.length, count, '改 QQ 后应停止轮询');
        assert.equal(await page.locator('#auth-register-code').count(), 0, '换号后不会冒出验证码框');
        const screenshotFile = await screenshot('auth-qq-10-change-qq');
        return `DELETE 已发、状态清空、轮询停止；${screenshotFile}`;
    }),

    check('切换「注册 / 登录」标签发 DELETE 并停止轮询', async () => {
        resetState({ pollPlan: ['waiting'] });
        await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await qqRowButton('auth-register', '在群里验证').click();
        await commandPanel('auth-register').waitFor();
        await page.getByRole('radio', { name: '幻想乡住民' }).click();
        await page.locator('#auth-register-qq').waitFor({ state: 'hidden' });
        await waitFor(() => state.deletes.length === 1);
        await page.waitForTimeout(400);
        const count = state.polls.length;
        await page.waitForTimeout(2400);
        assert.equal(state.polls.length, count, '切换标签后应停止轮询');
        await page.getByRole('radio', { name: '初入幻想乡' }).click();
        await page.getByRole('button', { name: '已入群，登记名册' }).waitFor();
        const screenshotFile = await screenshot('auth-qq-11-switch-tab');
        return `DELETE ${state.deletes.length} 次、切换后回到加群步骤；${screenshotFile}`;
    }),

    check('找回密码切回登录发 DELETE 并停止轮询', async () => {
        resetState({ pollPlan: ['waiting'] });
        await openResetForm();
        await page.locator('#auth-reset-qq').fill('123456789');
        await qqRowButton('auth-reset', '在群里验证').click();
        await commandPanel('auth-reset').waitFor();
        await page.getByRole('button', { name: '返回登录', exact: true }).click();
        await page.locator('#auth-reset-qq').waitFor({ state: 'hidden' });
        await waitFor(() => state.deletes.length === 1);
        await page.waitForTimeout(400);
        const count = state.polls.length;
        await page.waitForTimeout(2400);
        assert.equal(state.polls.length, count, '返回登录后应停止轮询');
        const screenshotFile = await screenshot('auth-qq-12-back-to-login');
        return `返回登录发 DELETE 并停止轮询；${screenshotFile}`;
    }),

    check('关闭面板发 DELETE、停止轮询', async () => {
        resetState({ pollPlan: ['waiting'] });
        const dialog = await openRegisterForm();
        await page.locator('#auth-register-qq').fill('123456789');
        await qqRowButton('auth-register', '在群里验证').click();
        await commandPanel('auth-register').waitFor();
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        await waitFor(() => state.deletes.length === 1);
        const countAfterClose = state.polls.length;
        await page.waitForTimeout(2500);
        assert.equal(state.polls.length, countAfterClose, '关闭后应停止轮询');
        const screenshotFile = await screenshot('auth-qq-13-closed');
        return `DELETE 已发、关闭后停止轮询；${screenshotFile}`;
    }),

    check('503 回退为私信验证码：出现输入框和「获取验证码」，按私信流程重设密码', async () => {
        resetState({ postStatus: 503 });
        await openResetForm();
        await page.locator('#auth-reset-qq').fill('123456789');
        await qqRowButton('auth-reset', '在群里验证').click();
        await page.getByText(COPY.unavailable).waitFor({ timeout: 10000 });
        await page.locator('#auth-reset-code').waitFor();
        assert.equal(await statusOf('auth-reset').count(), 0, '私信模式不再显示群内验证状态行');
        assert.ok(await page.getByRole('button', { name: '获取验证码', exact: true }).count() >= 1, 'QQ 与手机两处都有获取验证码');
        const before = await screenshot('auth-qq-14-503-fallback');
        await qqRowButton('auth-reset', '获取验证码').click();
        await waitFor(() => state.verificationCodeBodies.length === 1);
        assert.deepEqual(state.verificationCodeBodies[0], { qq: '123456789', purpose: 'reset_password' });
        await page.getByText(/验证码已由饭联机器人私聊发到 QQ 123456789/).waitFor();
        await page.locator('#auth-reset-code').fill('123456');
        await page.locator('#auth-reset-password').fill('private-secret');
        await page.locator('#auth-reset-confirm-password').fill('private-secret');
        await page.getByRole('button', { name: '重设并进入', exact: true }).click();
        await waitFor(() => state.resetBodies.length === 1);
        assert.equal(state.resetBodies[0].verificationCode, '123456');
        await page.getByText('通行密码已重设，其他设备需要重新登录').waitFor();
        const done = await screenshot('auth-qq-15-private-code');
        return `503 提示、验证码输入框、获取验证码、私信重设均正确；${before}、${done}`;
    }),

    check('390 宽屏下找回密码仍是面板里的表单，同样没有验证码输入框', async () => {
        resetState({ pollPlan: ['waiting'] });
        await page.setViewportSize({ width: 390, height: 780 });
        try {
            const dialog = await openResetForm();
            assert.ok(await dialog.isVisible());
            assert.equal(await page.locator('#auth-reset-qq').isVisible(), true);
            assert.equal(await page.locator('#auth-reset-code').count(), 0, '窄屏找回密码也没有 QQ 验证码输入框');
            assert.match(await statusOf('auth-reset').innerText(), new RegExp(COPY.none));
            const screenshotFile = await screenshot('auth-qq-16-narrow-reset');
            return `窄屏找回密码是底部面板表单，无验证码框；${screenshotFile}`;
        } finally {
            await page.setViewportSize({ width: 1280, height: 1000 });
        }
    }),

    check('宽屏登记表单：没勾协议红字在勾选上一行、勾选行抖动、勾上后消失', async () => {
        resetState();
        await page.setViewportSize({ width: 1100, height: 760 });
        try {
            const dialog = await openRegisterForm();
            const submit = footerSubmit();
            const row = agreeRow();
            const notice = dialog.locator('#auth-notice');
            await submit.click();
            await notice.waitFor();
            assert.equal(await notice.innerText(), '请先阅读并勾选同意用户协议和隐私权政策');
            const noticeBox = await notice.boundingBox();
            const rowBox = await row.boundingBox();
            assert.ok(noticeBox.y + noticeBox.height <= rowBox.y + 1, `红字在勾选上一行：${noticeBox.y}+${noticeBox.height} vs ${rowBox.y}`);
            assert.ok(noticeBox.y >= 0 && rowBox.y + rowBox.height <= 760, '红字和勾选都在 1100×760 的可见区域内');

            const first = await sampleShake(page, '.fm-auth-page__footer button[type="submit"]');
            const firstPeak = Math.max(...first.map(Math.abs));
            assert.ok(firstPeak > 4, `勾选那一行左右抖动（峰值 ${firstPeak}px）`);
            assert.ok(Math.abs(first.at(-1)) < 0.6, `抖动最后停在原位（最后 ${first.at(-1)}px）`);
            const second = await sampleShake(page, '.fm-auth-page__footer button[type="submit"]');
            const secondPeak = Math.max(...second.map(Math.abs));
            assert.ok(secondPeak > 4, '每点一次抖一次');
            await row.getByRole('checkbox').check();
            await page.waitForFunction(() => !document.querySelector('.fm-auth-page__footer #auth-notice'));
            const shot = await screenshot('auth-qq-17-wide-terms-shake');
            return `红字在勾选上方，两次抖动峰值 ${firstPeak.toFixed(1)} / ${secondPeak.toFixed(1)}px 且归位，勾上后红字消失；${shot}`;
        } finally {
            await page.setViewportSize({ width: 1280, height: 1000 });
        }
    }),

    check('宽屏登记表单：prefers-reduced-motion 时不抖，红字照常', async () => {
        resetState();
        const reduced = await browser.newContext({ viewport: { width: 1100, height: 760 }, locale: 'zh-CN', reducedMotion: 'reduce' });
        await installRoutes(reduced);
        const reducedPage = await reduced.newPage();
        reducedPage.setDefaultTimeout(15000);
        reducedPage.on('console', (message) => {
            if (message.type() === 'error') consoleErrors.add(message.text());
        });
        reducedPage.on('pageerror', (error) => consoleErrors.add(`pageerror: ${error.message}`));
        try {
            const dialog = await openRegisterFormIn(reducedPage);
            const notice = dialog.locator('#auth-notice');
            await footerSubmit(reducedPage).click();
            await notice.waitFor();
            assert.equal(await notice.innerText(), '请先阅读并勾选同意用户协议和隐私权政策');
            const samples = await sampleShake(reducedPage, null);
            const peak = Math.max(...samples.map(Math.abs));
            assert.ok(peak < 0.6, `减少动态效果时不抖（峰值 ${peak}px）`);
            assert.equal(await reducedPage.evaluate(() => document.documentElement.dataset.motion), 'reduced');
            const shot = await screenshot('auth-qq-18-wide-terms-reduced', reducedPage);
            return `减少动态效果时红字照常、勾选行不抖；${shot}`;
        } finally {
            await reduced.close();
        }
    }),

    check('宽屏登记表单：底栏固定、输入框 44 / bg-overlay、主按钮 50，560 高仍可见且中间滚动', async () => {
        resetState();
        await page.setViewportSize({ width: 1100, height: 760 });
        try {
            const dialog = await openRegisterForm();
            const footer = dialog.locator('.fm-auth-page__footer');
            const header = dialog.locator('.fm-panel__header');
            const body = dialog.locator('.fm-auth-page__body');
            const submit = footerSubmit();
            const submitBox = await submit.boundingBox();
            assert.ok(Math.abs(submitBox.height - 50) <= 0.6, `宽屏主按钮 50 高：${submitBox.height}`);
            const footerBox = await footer.boundingBox();
            const footerPadding = await footer.evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft));
            assert.ok(Math.abs(submitBox.width - (footerBox.width - footerPadding * 2)) <= 1.5, '主按钮整宽');
            assert.equal(await dialog.locator('.fm-button--primary').count(), 1, '一个界面只有一个主色按钮');
            const qqSend = dialog.getByRole('button', { name: '在群里验证', exact: true });
            assert.ok((await qqSend.getAttribute('class')).includes('fm-button--secondary'), '「在群里验证」是次要按钮');
            const phoneSend = dialog.getByRole('button', { name: '获取验证码', exact: true });
            assert.ok((await phoneSend.getAttribute('class')).includes('fm-button--secondary'), '「获取验证码」是次要按钮');
            for (const selector of ['#auth-username-register', '#auth-register-qq', '#auth-register-phone', '#auth-register-phone-code', '#auth-register-phone-region']) {
                const metrics = await inspectField(page, selector);
                assert.ok(Math.abs(metrics.height - 44) <= 0.6, `${selector} 高 44：${metrics.height}`);
                assert.equal(metrics.background, metrics.colors.overlay, `${selector} 底色 --color-bg-overlay`);
            }
            assert.equal(await footer.locator('.fm-auth-agree').count(), 1, '协议勾选在底栏');
            assert.equal(await footer.locator('button[type="submit"]').count(), 1, '主按钮在底栏');
            assert.equal(await body.locator('.fm-auth-agree').count(), 0, '勾选不在滚动区');
            const headerBox = await header.boundingBox();
            assert.ok(headerBox.y >= 0 && headerBox.y + headerBox.height <= 760, '标题栏可见');
            assert.ok(footerBox.y + footerBox.height <= 760, '底栏可见');
            const before = { header: headerBox.y, footer: footerBox.y };
            await body.evaluate((element) => { element.scrollTop = element.scrollHeight; });
            await page.waitForTimeout(100);
            const afterHeader = await header.boundingBox();
            const afterFooter = await footer.boundingBox();
            assert.ok(Math.abs(afterHeader.y - before.header) < 0.6 && Math.abs(afterFooter.y - before.footer) < 0.6, '滚动时标题栏和底栏固定');

            await page.setViewportSize({ width: 1100, height: 560 });
            await page.waitForTimeout(200);
            const shortHeader = await header.boundingBox();
            const shortFooter = await footer.boundingBox();
            const shortSubmit = await submit.boundingBox();
            const shortBody = await body.evaluate((element) => ({ scrollHeight: element.scrollHeight, clientHeight: element.clientHeight }));
            assert.ok(shortHeader && shortHeader.y >= 0 && shortHeader.y + shortHeader.height <= 561, `560 高标题栏可见：${JSON.stringify(shortHeader)}`);
            assert.ok(shortSubmit && shortSubmit.y >= 0 && shortSubmit.y + shortSubmit.height <= 561, `560 高主按钮可见：${JSON.stringify(shortSubmit)}`);
            assert.ok(shortFooter.y >= 0 && shortFooter.y + shortFooter.height <= 561, '560 高底栏可见');
            assert.ok(shortBody.scrollHeight > shortBody.clientHeight + 1, `560 高时表单中间可滚动：${shortBody.scrollHeight}/${shortBody.clientHeight}`);
            const shot = await screenshot('auth-qq-19-wide-footer-560');
            return `主按钮 50、输入 44 / bg-overlay、底栏固定，560 高仍可见且中间滚动（${shortBody.scrollHeight}/${shortBody.clientHeight}）；${shot}`;
        } finally {
            await page.setViewportSize({ width: 1280, height: 1000 });
        }
    }),

    check('宽屏登录面板：主按钮 50；请求编号只在 5xx；App 外观聚焦主色描边、出错红色描边', async () => {
        resetState({
            loginPlan: [
                { status: 401, body: { error: '住民名或通行密码错误', requestId: 'srv-request-login-1' } },
                { status: 429, body: { error: '请求过于频繁', retry_after: 30, requestId: 'srv-request-login-2' } },
                { status: 503, body: { error: '服务暂不可用', requestId: 'srv-request-login-3' } },
                { status: 502, html: '<html><body>502 Bad Gateway</body></html>' }
            ]
        });
        await page.setViewportSize({ width: 1100, height: 760 });
        try {
            await openAuthPage();
            const dialog = dialogOf();
            const submit = dialog.locator('button[type="submit"]');
            const submitBox = await submit.boundingBox();
            assert.ok(Math.abs(submitBox.height - 50) <= 0.6, `登录主按钮 50 高：${submitBox.height}`);

            // App 外观：聚焦是主色描边加外圈，出错是红色描边（以前被 App 样式盖掉）
            await page.evaluate(() => {
                document.documentElement.dataset.platform = 'android';
                document.querySelector('#auth-username').focus();
            });
            await page.waitForTimeout(300);
            const focused = await inspectField(page, '#auth-username');
            assert.equal(focused.border, focused.colors.primary, `聚焦是主色描边：${focused.border} vs ${focused.colors.primary}`);
            assert.match(focused.boxShadow, /3px/, `聚焦有 3px 外圈：${focused.boxShadow}`);

            await page.locator('#auth-username').fill('网页住民');
            await page.locator('#auth-password-login').fill('wrong-password');
            const notice = dialog.locator('#auth-notice');
            await submit.click();
            await notice.getByText('住民名或通行密码错误', { exact: true }).waitFor();
            assert.equal(await page.locator('#auth-username').getAttribute('aria-invalid'), 'true');
            // field.css 的边框颜色有 150ms 过渡，等过渡结束再量
            await page.waitForTimeout(300);
            const invalid = await inspectField(page, '#auth-username');
            assert.equal(invalid.border, invalid.colors.danger, `出错是红色描边：${invalid.border} vs ${invalid.colors.danger}`);
            assert.ok(!(await notice.innerText()).includes('srv-request-login-1') && !(await notice.innerText()).includes('请求编号'), '401 即使带 requestId 也不显示');

            await submit.click();
            await notice.getByText('请求过于频繁', { exact: true }).waitFor();
            assert.ok(!(await notice.innerText()).includes('请求编号'), '429 不带请求编号');

            await submit.click();
            await notice.getByText('服务暂不可用（请求编号：srv-request-login-3）', { exact: true }).waitFor();

            await submit.click();
            const clientId = state.loginRequestIds.at(-1);
            assert.ok(clientId && clientId.length >= 8, '客户端请求编号随请求上报');
            await page.waitForFunction((expected) => (document.querySelector('#auth-notice')?.textContent || '').includes(expected), clientId);
            assert.match(await notice.innerText(), /请求编号/);

            const shot = await screenshot('auth-qq-21-appfield-requestid');
            return `主按钮 50，4xx 不带请求编号、5xx 用响应体或本次请求编号，App 外观焦点 / 错误描边正确；${shot}`;
        } finally {
            await page.evaluate(() => { delete document.documentElement.dataset.platform; }).catch(() => { });
            await page.setViewportSize({ width: 1280, height: 1000 });
        }
    }),

    check('宽屏密码框：两个都有按住显示按钮，只显示自己，松开 / 滑出 / 失焦归位，回车不提交', async () => {
        resetState();
        await page.setViewportSize({ width: 1100, height: 760 });
        try {
            const dialog = await openRegisterForm();
            const password = page.locator('#auth-register-password');
            const confirm = page.locator('#auth-register-confirm-password');
            const reveals = dialog.locator('.fm-auth-reveal');
            assert.equal(await reveals.count(), 2, '两个密码框各有一个按住显示的按钮');
            assert.equal(await reveals.first().getAttribute('aria-label'), '按住显示密码');
            await password.fill('secret-1');
            await confirm.fill('secret-2');
            await password.click();
            assert.equal(await page.evaluate(() => document.activeElement.id), 'auth-register-password');

            await reveals.first().hover();
            await page.mouse.down();
            await page.waitForTimeout(80);
            assert.equal(await password.getAttribute('type'), 'text', '按住只显示这一个框');
            assert.equal(await confirm.getAttribute('type'), 'password', '另一个仍是密文');
            assert.equal(await page.evaluate(() => document.activeElement.id), 'auth-register-password', '按住时输入框不丢焦点');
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
            assert.equal(state.registerBodies.length, 0, '回车不会提交注册');

            await reveals.nth(1).focus();
            await page.keyboard.down('Space');
            await page.waitForTimeout(50);
            assert.equal(await confirm.getAttribute('type'), 'text');
            await page.evaluate(() => document.activeElement.blur());
            await page.waitForTimeout(80);
            assert.equal(await confirm.getAttribute('type'), 'password', '失去焦点变回密文');

            await openResetForm();
            const resetDialog = dialogOf();
            assert.equal(await resetDialog.locator('.fm-auth-reveal').count(), 2, '找回密码两个框都有按钮');
            await page.locator('#auth-reset-password').fill('new-secret');
            await page.locator('#auth-reset-password').locator('xpath=..').locator('.fm-auth-reveal').hover();
            await page.mouse.down();
            await page.waitForTimeout(50);
            assert.equal(await page.locator('#auth-reset-password').getAttribute('type'), 'text');
            assert.equal(await page.locator('#auth-reset-confirm-password').getAttribute('type'), 'password');
            await page.mouse.up();
            const shot = await screenshot('auth-qq-20-password-reveal');
            return `两个框按住显示、松开 / 滑出 / 失焦归位、回车不提交均正确；${shot}`;
        } finally {
            await page.setViewportSize({ width: 1280, height: 1000 });
        }
    })
];

async function preflight() {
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
            await screenshot(`auth-qq-failed-${results.length}`).catch(() => { });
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
