// 登录 / 注册 / 找回密码的请求与 QQ 群内验证状态（auth/services/authSession.js），
// 以及分步注册草稿（auth/services/registerDraft.js）的保存 / 恢复 / 过期 / 清除。
// 用假 fetch、假存储和可控时钟覆盖：登录、住民名检查、群内验证轮询（乱序、回到前台、404、503 退回私信）、
// 短信、注册、重设、取消、超时、草稿。运行：npm run test:auth
import assert from 'node:assert/strict';

// ---- 假浏览器：document 可见性（回到前台）、window 存储与定时器 ----
const realSetImmediate = setImmediate;
const store = new Map();
const makeStorage = (map) => ({
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    clear: () => map.clear()
});
const documentListeners = new Set();
globalThis.document = {
    visibilityState: 'visible',
    addEventListener(type, handler) { if (type === 'visibilitychange') documentListeners.add(handler); },
    removeEventListener(type, handler) { documentListeners.delete(handler); }
};

function createClock() {
    let now = 0;
    let sequence = 0;
    let timers = new Map();
    const schedule = (fn, ms, interval) => {
        const id = ++sequence;
        timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), run: fn, interval });
        return id;
    };
    return {
        setTimeout: (fn, ms) => schedule(fn, ms, 0),
        clearTimeout: (id) => { timers.delete(id); },
        setInterval: (fn, ms) => schedule(fn, ms, Math.max(1, Number(ms) || 1)),
        clearInterval: (id) => { timers.delete(id); },
        pendingTimers: () => timers.size,
        reset() { timers = new Map(); now = 0; sequence = 0; },
        async advance(ms) {
            const target = now + ms;
            for (;;) {
                let next = null;
                for (const timer of timers.values()) {
                    if (timer.at <= target && (!next || timer.at < next.at)) next = timer;
                }
                if (!next) break;
                now = Math.max(now, next.at);
                if (next.interval) next.at = now + next.interval;
                else timers.delete(next.id);
                next.run();
                await flush();
            }
            now = target;
            await flush();
        }
    };
}
const clock = createClock();
globalThis.window = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
    clearInterval: (id) => globalThis.clearInterval(id),
    sessionStorage: makeStorage(store),
    localStorage: makeStorage(new Map()),
    dispatchEvent() { }
};
globalThis.setTimeout = clock.setTimeout;
globalThis.clearTimeout = clock.clearTimeout;
globalThis.setInterval = clock.setInterval;
globalThis.clearInterval = clock.clearInterval;

const flush = async () => { await new Promise((resolve) => realSetImmediate(resolve)); };

function setVisibility(state) {
    document.visibilityState = state;
    for (const handler of [...documentListeners]) handler();
}

// ---- 假 fetch：按测试给的 handler 返回响应，可保持未完成以便乱序 / 取消 ----
const server = { handler: null, requests: [] };
function fakeResponse({ status = 200, body = {}, headers = {} } = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
        text: async () => text
    };
}
function parseBody(call) {
    const raw = call.options.body;
    if (typeof raw !== 'string' || !raw) return null;
    const type = String(call.options.headers?.['Content-Type'] || '');
    if (type.includes('json')) {
        try { return JSON.parse(raw); } catch { return null; }
    }
    return Object.fromEntries(new URLSearchParams(raw));
}
globalThis.fetch = (input, options = {}) => {
    const call = {
        url: String(input),
        method: String(options.method || 'GET').toUpperCase(),
        options,
        headers: options.headers || {},
        body: null,
        pending: false
    };
    call.body = parseBody(call);
    server.requests.push(call);
    return new Promise((resolve, reject) => {
        call.resolve = (spec) => resolve(fakeResponse(spec));
        call.reject = (error) => reject(error);
        const outcome = server.handler ? server.handler(call) : { status: 200, body: {} };
        if (outcome === 'pending') { call.pending = true; return; }
        if (outcome && outcome.reject) { reject(outcome.reject); return; }
        resolve(fakeResponse(outcome || { status: 200, body: {} }));
    });
};

const pathOf = (call) => new URL(call.url).pathname;
const callsTo = (path) => server.requests.filter((call) => pathOf(call) === path);
const lastCallTo = (path) => callsTo(path).at(-1);
const liveCallsTo = (path) => callsTo(path).filter((call) => call.pending);

const { createAuthSession, PURPOSE, PASSWORD_MIN_LENGTH, CODE_LENGTH } = await import('../../../src/auth/services/authSession.js');
const { loadRegisterDraft, saveRegisterDraft, clearRegisterDraft } = await import('../../../src/auth/services/registerDraft.js');

const DRAFT_KEY = 'foodmap.registerDraft';
const baseChallenge = (overrides = {}) => ({
    challengeId: 'ch-1',
    pollToken: 'poll-1',
    code: '482913',
    command: '/验证 482913',
    expiresIn: 600,
    groupLabel: '东方project饭联2群',
    ...overrides
});
const verifiedPoll = (code = '654321', overrides = {}) => ({
    status: 'verified', expiresIn: 1800, verificationCode: code, ...overrides
});

function resetAll(handler) {
    server.requests = [];
    server.handler = handler || (() => ({ status: 200, body: {} }));
    store.clear();
    clock.reset();
    document.visibilityState = 'visible';
}
function sessionHarness() {
    const states = [];
    const session = createAuthSession({
        backendUrl: 'http://api.test',
        onChange: (state) => states.push({
            ...state,
            challenge: state.challenge ? { ...state.challenge } : null
        })
    });
    return {
        session,
        states,
        last: () => states.at(-1),
        /** 关闭面板，清掉回调和定时器，避免影响下一组 */
        settle() { session.dispose(); }
    };
}
const pendingCall = async (path, index = -1) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
        const calls = liveCallsTo(path);
        const call = index < 0 ? calls.at(-1) : calls[index];
        if (call) return call;
        await flush();
    }
    assert.fail(`没有等到未完成的请求：${path}`);
};

// ---- A. 本地校验：不合法输入不发请求 ----
{
    resetAll();
    const h = sessionHarness();
    let result = await h.session.login({ username: '', password: '' });
    assert.deepEqual(result.fields, ['username', 'password']);
    assert.equal(result.message, '请输入住民名和通行密码');

    result = await h.session.login({ username: 'x'.repeat(65), password: 'secret-1' });
    assert.deepEqual(result.fields, ['username']);
    assert.equal(result.message, '住民名不能超过 64 个字符');

    result = await h.session.login({ username: '住民', password: 'x'.repeat(129) });
    assert.deepEqual(result.fields, ['password']);
    assert.equal(result.message, '通行密码不能超过 128 个字符');

    result = await h.session.checkUsername({ username: '😀' });
    assert.deepEqual(result.fields, ['username']);
    assert.match(result.message, /无法显示|不能使用/);

    // 只收 { username } 对象：iOS 以前传对象、方法却收字符串，名字永远被当成空的
    result = await h.session.checkUsername('住民');
    assert.deepEqual(result.fields, ['username']);
    assert.equal(result.message, '请输入住民名');
    assert.equal(callsTo('/users/username-check').length, 0, '字符串参数不会被当成空名字发给后端');

    for (const qq of ['', '1234', '0123456', '1234567890123456']) {
        result = await h.session.startQQ({ qq, purpose: PURPOSE.register });
        assert.deepEqual(result.fields, ['qq'], `QQ ${qq}`);
        assert.equal(result.message, '请输入正确的QQ号');
    }

    result = await h.session.sendPhoneCode({ qq: '123456789', code: '123456', countryCode: '86', phone: '12345' });
    assert.deepEqual(result.fields, ['phone']);

    result = await h.session.verifyPhone({ qq: '123456789', code: '123456', countryCode: '86', phone: '13900000000', phoneCode: '12345' });
    assert.deepEqual(result.fields, ['phoneCode']);
    assert.equal(result.message, '短信验证码是 6 位数字');

    result = await h.session.resetPassword({ qq: '1234', password: 'secret-1', confirmPassword: 'secret-1' });
    assert.deepEqual(result.fields, ['qq']);
    result = await h.session.resetPassword({ qq: '123456789', password: '123', confirmPassword: '123' });
    assert.deepEqual(result.fields, ['password']);
    result = await h.session.resetPassword({ qq: '123456789', password: 'secret-1', confirmPassword: 'secret-2' });
    assert.deepEqual(result.fields, ['confirmPassword']);
    assert.equal(result.message, '两次输入的通行密码不一致');

    assert.equal(server.requests.length, 0, '本地校验不请求');
    assert.equal(h.states.length, 0, '本地校验不改变进行中状态');
    h.settle();
}

// ---- B. 登录：成功、payload 校验、服务端错误、请求编号、重试倒计时 ----
{
    resetAll((call) => {
        if (pathOf(call) === '/diagnostics/client-auth') return { status: 204, body: '' };
        if (pathOf(call) !== '/users/login') return { status: 200, body: {} };
        const attempt = callsTo('/users/login').length;
        if (attempt === 1) {
            return { status: 200, headers: { 'X-Request-ID': 'srv-request-0001' }, body: { user: { id: 'u1', username: '住民' }, token: 'jwt-token' } };
        }
        if (attempt === 2) return { status: 200, body: { user: { id: 'u1', username: '住民' } } };
        if (attempt === 3) return { status: 401, body: {} };
        if (attempt === 4) return { status: 409, body: { error: '住民名已被使用', code: 'username_exists', field: 'username' } };
        if (attempt === 5) return { status: 429, body: { error: '请求过于频繁', retry_after: 30 } };
        if (attempt === 6) return { status: 429, body: { error: '请求过于频繁', retry_after: 600 } };
        if (attempt === 7) return { status: 400, body: { error: '验证码错误', field: 'password', requestId: 'bad id' } };
        if (attempt === 8) return { status: 503, body: { error: '服务暂不可用', requestId: 'srv-request-0008' } };
        return { reject: new TypeError('boom') };
    });
    const h = sessionHarness();

    let result = await h.session.login({ username: '  住民  ', password: 'secret-1' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.user, { id: 'u1', username: '住民' });
    assert.equal(result.token, 'jwt-token');
    assert.equal(result.requestId, 'srv-request-0001', '响应头里的安全 requestId 交给调用方');
    const loginCall = lastCallTo('/users/login');
    assert.deepEqual(loginCall.body, { username: '住民', password: 'secret-1', 'client[platform]': 'web', 'client[app_version]': 'dev' });
    assert.match(loginCall.url, /[?&]request_id=[A-Za-z0-9._:-]{8,}/, '客户端请求编号随查询串上报');
    assert.equal(h.last().pending, null);
    assert.equal(h.last().slow, false);

    result = await h.session.login({ username: '住民', password: 'secret-1' });
    assert.equal(result.ok, false);
    assert.equal(result.message, '通行凭证核验成功，但未收到住民信息');

    result = await h.session.login({ username: '住民', password: 'wrong' });
    assert.deepEqual(result.fields, ['username', 'password']);
    assert.equal(result.message, '住民名或通行密码错误');

    result = await h.session.login({ username: '住民', password: 'wrong' });
    assert.equal(result.message, '住民名已被使用');
    assert.deepEqual(result.fields, ['username']);

    result = await h.session.login({ username: '住民', password: 'wrong' });
    assert.equal(result.retryAfter, 30);
    assert.equal(result.message, '请求过于频繁');
    result = await h.session.login({ username: '住民', password: 'wrong' });
    assert.equal(result.retryAfter, 0, '超过两分钟的长等待只提示，不按钮倒计时');

    result = await h.session.login({ username: '住民', password: 'wrong' });
    assert.deepEqual(result.fields, ['password']);
    assert.ok(!result.message.includes('bad id'), '不安全的 requestId 不展示');

    result = await h.session.login({ username: '住民', password: 'wrong' });
    assert.equal(result.message, '服务暂不可用（请求编号：srv-request-0008）');

    result = await h.session.login({ username: '住民', password: 'wrong' });
    assert.match(result.message, /^网络错误：boom/);
    h.settle();
}

// ---- B2. 请求编号只跟 5xx / 超时 / 断网：任何 4xx 都不带，即使响应里有合法的 requestId ----
{
    resetAll((call) => {
        if (pathOf(call) === '/diagnostics/client-auth') return { status: 204, body: '' };
        if (pathOf(call) !== '/users/login') return { status: 200, body: {} };
        const attempt = callsTo('/users/login').length;
        if (attempt === 1) return { status: 401, body: { error: '住民名或通行密码错误', requestId: 'srv-request-4010' } };
        if (attempt === 2) return { status: 409, body: { error: '住民名已被使用', code: 'username_exists', field: 'username', requestId: 'srv-request-4090' } };
        if (attempt === 3) return { status: 429, body: { error: '请求过于频繁', retry_after: 30, requestId: 'srv-request-4290' } };
        if (attempt === 4) return { status: 409, body: { error: '这个QQ号已绑定其他住民', code: 'qq_already_bound', field: 'qq', requestId: 'srv-request-qq4090' } };
        if (attempt === 5) return { status: 503, body: { error: '服务暂不可用', requestId: 'srv-request-5030' } };
        return { status: 502, headers: { 'content-type': 'text/html' }, body: '<html><body>502 Bad Gateway</body></html>' };
    });
    const h = sessionHarness();
    const login = () => h.session.login({ username: '住民', password: 'wrong' });

    let result = await login();
    assert.equal(result.message, '住民名或通行密码错误');
    assert.ok(!result.message.includes('请求编号') && !result.message.includes('srv-request-4010'), '密码错 401 不带请求编号');

    result = await login();
    assert.equal(result.message, '住民名已被使用');
    assert.ok(!result.message.includes('请求编号') && !result.message.includes('srv-request-4090'), '重名 409 不带请求编号');

    result = await login();
    assert.equal(result.message, '请求过于频繁');
    assert.ok(!result.message.includes('请求编号') && !result.message.includes('srv-request-4290'), '限流 429 不带请求编号');

    result = await login();
    assert.equal(result.message, '这个QQ号已绑定其他住民');
    assert.ok(!result.message.includes('请求编号') && !result.message.includes('srv-request-qq4090'), 'QQ 已绑定 409 不带请求编号');

    result = await login();
    assert.equal(result.message, '服务暂不可用（请求编号：srv-request-5030）', '5xx 用响应体里的请求编号');

    result = await login();
    const clientId = new URL(lastCallTo('/users/login').url).searchParams.get('request_id');
    assert.ok(clientId && clientId.length >= 8, '客户端请求编号随请求上报');
    assert.ok(result.message.includes('请求编号') && result.message.includes(clientId), '5xx 没有 requestId（反向代理 HTML）时用本次请求的编号');
    h.settle();
}

// ---- B3. POST /users/phone-code 409 phone_already_bound：固定文案、号码框标红、不带请求编号、没有倒计时（中文 / 日文） ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/diagnostics/client-auth') return { status: 204, body: '' };
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return { status: 200, body: verifiedPoll('123456') };
        if (path === '/users/phone-code') {
            return { status: 409, body: { error: '该手机号已绑定其他住民', code: 'phone_already_bound', field: 'phone', requestId: 'srv-request-bind-1' } };
        }
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register });
    await clock.advance(2000);
    assert.equal(h.last().challenge.status, 'verified');

    let result = await h.session.sendPhoneCode({ qq: '123456789', code: '', countryCode: '86', phone: '13900000000' });
    assert.equal(result.ok, false);
    assert.deepEqual(result.fields, ['phone'], '号码框标红');
    assert.equal(result.message, '该手机号已绑定现有账号', '用前端固定文案，不显示服务端的旧文案');
    assert.equal(result.retryAfter, 0, '没有倒计时，换号码可以立刻再发');
    assert.ok(!result.message.includes('请求编号') && !result.message.includes('srv-request-bind-1'), '409 不带请求编号');
    assert.equal(lastCallTo('/users/phone-code').body.verificationCode, '123456', 'QQ 验证码照常提交');

    const i18n = (await import('../../../src/i18n/index.js')).default;
    await i18n.changeLanguage('ja');
    try {
        result = await h.session.sendPhoneCode({ qq: '123456789', code: '', countryCode: '86', phone: '13900000000' });
        assert.equal(result.message, 'この電話番号はすでに登録されています');
        assert.deepEqual(result.fields, ['phone']);
        assert.equal(result.retryAfter, 0);
    } finally {
        await i18n.changeLanguage('zh-CN');
    }
    h.settle();
}

// ---- C. 同一时间只有一个请求：重复点击、取消、迟到响应、关闭后不再回调 ----
{
    resetAll((call) => {
        if (pathOf(call) === '/diagnostics/client-auth') return { status: 204, body: '' };
        if (pathOf(call) === '/users/login') return callsTo('/users/login').length === 1 ? 'pending' : { status: 200, body: { user: { id: 'u1' }, token: 'tok' } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    const first = h.session.login({ username: '住民', password: 'secret-1' });
    await flush();
    const duplicate = await h.session.login({ username: '住民', password: 'secret-1' });
    assert.equal(duplicate.cancelled, true, '进行中再调立即返回 cancelled');
    assert.equal(callsTo('/users/login').length, 1, '重复点击不发第二个请求');

    // 取消后迟到的成功响应不能登录
    h.session.cancel();
    assert.equal(h.last().pending, null);
    const call = await pendingCall('/users/login');
    call.resolve({ status: 200, body: { user: { id: 'u1' }, token: 'late-token' } });
    const cancelled = await first;
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.token, undefined, '取消后到的响应不能带回凭证');

    // 取消后可以正常重试
    const retry = await h.session.login({ username: '住民', password: 'secret-1' });
    assert.equal(retry.ok, true);
    assert.equal(retry.token, 'tok');

    // dispose：进行中的请求作废，之后不再有回调
    resetAll((c) => (pathOf(c) === '/users/login' ? 'pending' : { status: 204, body: '' }));
    const d = sessionHarness();
    const pendingLogin = d.session.login({ username: '住民', password: 'secret-1' });
    await flush();
    const before = d.states.length;
    d.session.dispose();
    const late = await pendingCall('/users/login');
    late.resolve({ status: 200, body: { user: { id: 'u1' }, token: 'late' } });
    const afterDispose = await pendingLogin;
    assert.equal(afterDispose.cancelled, true);
    assert.equal(d.states.length, before, 'dispose 后不再回调界面');
    d.session.dispose(); // 再关一次也不出错
    d.session.cancel();
    assert.equal(callsTo('/users/login').length, 1, 'dispose 后不再发请求');
    const afterClose = await d.session.login({ username: '住民', password: 'secret-1' });
    assert.equal(afterClose.cancelled, true, 'dispose 后的登录直接返回 cancelled');
    assert.equal(callsTo('/users/login').length, 1);
}

// ---- D. 超时、慢提示与重试：只结束对应当前请求 ----
{
    resetAll((call) => {
        if (pathOf(call) === '/diagnostics/client-auth') return { status: 204, body: '' };
        if (pathOf(call) === '/users/login') return callsTo('/users/login').length === 1 ? 'pending' : { status: 200, body: { user: { id: 'u1' }, token: 'tok' } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    const login = h.session.login({ username: '住民', password: 'secret-1' });
    await flush();
    await clock.advance(3900);
    assert.equal(h.last().slow, false, '4 秒内不提示慢');
    await clock.advance(100);
    assert.equal(h.last().slow, true, '4 秒后提示连接较慢');
    assert.equal(h.last().pending, 'login');
    await clock.advance(8000);
    const timedOut = await login;
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.message, /^请求超时，请检查网络后重试（请求编号：/);
    const timeoutClientId = new URL(lastCallTo('/users/login').url).searchParams.get('request_id');
    assert.ok(timedOut.message.includes(timeoutClientId), '超时用本次请求的编号');
    assert.equal(h.last().slow, false);
    assert.equal(h.last().pending, null);

    const retry = await h.session.login({ username: '住民', password: 'secret-1' });
    assert.equal(retry.ok, true, '超时后重试成功，不被旧定时器取消');
    assert.equal(callsTo('/users/login').length, 2);
    h.settle();
}

// ---- E. 住民名检查：规范化、服务端错误、验证后改名更新草稿 ----
{
    resetAll((call) => {
        if (pathOf(call) === '/users/username-check') {
            const attempt = callsTo('/users/username-check').length;
            if (attempt === 1) return { status: 200, body: { ok: true, username: 'YUYUKO' } };
            if (attempt === 2) return { status: 409, body: { error: '住民名已被使用', code: 'username_exists', field: 'username', requestId: 'srv-request-name-1' } };
            return { status: 400, body: { error: '住民名里有看不见或无法显示的字符，请删掉后再试', field: 'username' } };
        }
        if (pathOf(call) === '/users/qq-challenge') return { status: 200, body: baseChallenge() };
        if (pathOf(call).startsWith('/users/qq-challenge/')) return { status: 200, body: { status: 'waiting', expiresIn: 600 } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    let result = await h.session.checkUsername({ username: 'ＹＵＹＵＫＯ' });
    assert.equal(result.ok, true);
    assert.equal(result.username, 'YUYUKO');
    assert.deepEqual(lastCallTo('/users/username-check').body, { username: 'YUYUKO' }, '提交规范化后的名字');

    result = await h.session.checkUsername({ username: '重复住民' });
    assert.equal(result.ok, false);
    assert.equal(result.message, '住民名已被使用');
    assert.deepEqual(result.fields, ['username']);
    assert.ok(!result.message.includes('srv-request-name-1'), '4xx 即使响应里有合法 requestId 也不显示');

    result = await h.session.checkUsername({ username: '怪名字' });
    assert.equal(result.ok, false);
    assert.match(result.message, /看不见/);
    assert.deepEqual(result.fields, ['username']);

    // 验证 QQ 之后又回来改名：草稿里的住民名跟着更新
    const start = await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: '旧名字' });
    assert.equal(start.ok, true);
    assert.equal(JSON.parse(store.get(DRAFT_KEY)).username, '旧名字');
    resetAll((call) => {
        if (pathOf(call) === '/users/username-check') return { status: 200, body: { ok: true, username: '新名字2' } };
        if (pathOf(call).startsWith('/users/qq-challenge/')) return { status: 200, body: { status: 'waiting', expiresIn: 600 } };
        return { status: 200, body: {} };
    });
    // resetAll 不会清掉这个 session 已保存的草稿（store 已清），重新存一份再验证
    saveRegisterDraft({ username: '旧名字', challenge: { id: 'ch-1', pollToken: 'poll-1', qq: '123456789', command: '/验证 482913', groupLabel: '饭联', status: 'waiting' }, expiresAt: Date.now() + 600000 });
    const restored = h.session.restoreDraft();
    assert.deepEqual(restored, { username: '旧名字', qq: '123456789' });
    await flush();
    result = await h.session.checkUsername({ username: '新名字' });
    assert.equal(result.username, '新名字2');
    assert.equal(JSON.parse(store.get(DRAFT_KEY)).username, '新名字2', '改名后草稿同步');
    h.settle();
    assert.equal(store.has(DRAFT_KEY), false, '关闭面板删掉草稿');
}

// ---- F. 群内验证：指令、轮询、通过后再取最新验证码，界面上没有验证码 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) {
            const polls = callsTo(path).length;
            if (polls === 1) return { status: 200, body: { status: 'waiting', expiresIn: 600 } };
            return { status: 200, body: verifiedPoll('654321') };
        }
        if (path === '/users/phone-code') return { status: 200, body: { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    const start = await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: '幽幽子' });
    assert.equal(start.ok, true);
    assert.equal(start.sent, undefined, '群内验证不发私信');
    assert.deepEqual(h.last().challenge, {
        qq: '123456789', purpose: PURPOSE.register, command: '/验证 482913', groupLabel: '东方project饭联2群', status: 'waiting'
    });
    assert.equal('code' in h.last().challenge, false, '界面拿不到验证码');
    assert.equal('verificationCode' in h.last().challenge, false, '界面拿不到验证码');
    assert.equal(lastCallTo('/users/qq-challenge').body.purpose, 'register');

    await clock.advance(2000);
    assert.equal(callsTo('/users/qq-challenge/ch-1').length, 1, '每 2 秒查一次');
    assert.equal(lastCallTo('/users/qq-challenge/ch-1').headers['X-Poll-Token'], 'poll-1');
    assert.equal(h.last().challenge.status, 'waiting');

    await clock.advance(2000);
    assert.equal(h.last().challenge.status, 'verified');
    assert.equal(callsTo('/users/qq-challenge/ch-1').length, 2);
    const pollsAtVerified = callsTo('/users/qq-challenge/ch-1').length;
    await clock.advance(10000);
    assert.equal(callsTo('/users/qq-challenge/ch-1').length, pollsAtVerified, '通过后停止轮询');

    // 短信发码前再查一次，用刚拿到的验证码
    server.handler = (call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge/ch-1') return { status: 200, body: verifiedPoll('777777') };
        if (path === '/users/phone-code') return { status: 200, body: { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 } };
        return { status: 200, body: {} };
    };
    const before = callsTo('/users/qq-challenge/ch-1').length;
    const sent = await h.session.sendPhoneCode({ qq: '123456789', code: '', countryCode: '86', phone: '13900000000' });
    assert.equal(sent.ok, true);
    assert.equal(callsTo('/users/qq-challenge/ch-1').length, before + 1, '发送短信前再查一次状态');
    assert.deepEqual(sent, { ok: true, phone: '+86 13900000000', masked: '139****0000', resendAfter: 60, minutes: 5 });
    assert.deepEqual(lastCallTo('/users/phone-code').body, {
        qq: '123456789', verificationCode: '777777', countryCode: '86', phone: '13900000000'
    });
    h.settle();
}

// ---- G. 几次查询同时在路上：晚发的先回来，早发的后到要丢掉；回到前台立刻查 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return 'pending';
        if (path === '/users/phone-code') return { status: 200, body: { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: '妖梦' });
    await clock.advance(2000);
    const firstPoll = await pendingCall('/users/qq-challenge/ch-1');

    // 切到后台再回来：立即再查一次（不等下一个 2 秒）
    setVisibility('hidden');
    setVisibility('visible');
    await flush();
    assert.equal(callsTo('/users/qq-challenge/ch-1').length, 2, '回到前台立刻查');
    const secondPoll = liveCallsTo('/users/qq-challenge/ch-1').at(-1);
    assert.notEqual(firstPoll, secondPoll);

    // 晚发的先回来：verified
    secondPoll.resolve({ status: 200, body: verifiedPoll('222222') });
    await flush();
    assert.equal(h.last().challenge.status, 'verified');
    // 早发的后到：不能把已验证改回 waiting
    firstPoll.resolve({ status: 200, body: { status: 'waiting', expiresIn: 600 } });
    await flush();
    assert.equal(h.last().challenge.status, 'verified', '乱序的旧响应被丢弃');

    server.handler = (call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge/ch-1') return { status: 200, body: verifiedPoll('222222') };
        if (path === '/users/phone-code') return { status: 200, body: { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 } };
        return { status: 200, body: {} };
    };
    const sent = await h.session.sendPhoneCode({ qq: '123456789', code: '', countryCode: '86', phone: '13900000000' });
    assert.equal(sent.ok, true);
    assert.equal(lastCallTo('/users/phone-code').body.verificationCode, '222222');

    // 提交前的查询更新成新码
    const before = callsTo('/users/qq-challenge/ch-1').length;
    server.handler = (call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge/ch-1') return { status: 200, body: verifiedPoll('333333') };
        if (path === '/users/phone-code') return { status: 200, body: { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 } };
        return { status: 200, body: {} };
    };
    await h.session.sendPhoneCode({ qq: '123456789', code: '', countryCode: '86', phone: '13900000000' });
    assert.ok(callsTo('/users/qq-challenge/ch-1').length > before);
    assert.equal(lastCallTo('/users/phone-code').body.verificationCode, '333333');
    h.settle();
}

// ---- H. 404 → expired 并停止轮询；轮询临时失败不影响等待 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return { status: 404, body: { code: 'challenge_not_found', error: '验证请求不存在' } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register });
    await clock.advance(2000);
    assert.equal(h.last().challenge.status, 'expired');
    const counted = callsTo('/users/qq-challenge/ch-1').length;
    await clock.advance(6000);
    assert.equal(callsTo('/users/qq-challenge/ch-1').length, counted, '过期后停止轮询');
    h.settle();

    // 轮询网络错误：继续等，下次成功后更新
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) {
            if (callsTo(path).length === 1) return { reject: new TypeError('offline') };
            return { status: 200, body: verifiedPoll('444444') };
        }
        return { status: 200, body: {} };
    });
    const h2 = sessionHarness();
    await h2.session.startQQ({ qq: '123456789', purpose: PURPOSE.register });
    await clock.advance(2000);
    assert.equal(h2.last().challenge.status, 'waiting', '查询失败保持等待');
    await clock.advance(2000);
    assert.equal(h2.last().challenge.status, 'verified');
    h2.settle();
}

// ---- I. 503 group_verify_unavailable 退回机器人私信验证码 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge') return { status: 503, body: { code: 'group_verify_unavailable', error: '群内验证暂不可用' } };
        if (path === '/users/verification-code') return { status: 200, body: { success: true, expires_in: 300, resend_after: 60 } };
        if (path === '/users/phone-code') return { status: 200, body: { success: true, phone: '139****0000', expires_in: 300, resend_after: 45 } };
        if (path === '/users/register') return { status: 201, body: { user: { username: '私信住民' }, token: 'tok' } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    const failed = await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register });
    assert.equal(failed.ok, false);
    assert.equal(failed.message, '群里验证暂时用不了，改由机器人私信验证码。');
    assert.equal(h.last().groupUnavailable, true);
    assert.equal(h.last().challenge, null);
    assert.equal(callsTo('/users/verification-code').length, 0, '503 那次不自动发私信');

    const sent = await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register });
    assert.deepEqual(sent, { ok: true, sent: { resendAfter: 60, minutes: 5 } });
    assert.deepEqual(lastCallTo('/users/verification-code').body, { qq: '123456789', purpose: 'register' });

    // 私信码只留数字、必须 6 位；界面才需要验证码输入框
    let sms = await h.session.sendPhoneCode({ qq: '123456789', code: '12345', countryCode: '86', phone: '13900000000' });
    assert.deepEqual(sms.fields, ['code']);
    assert.equal(sms.message, '验证码是 6 位数字');
    assert.equal(callsTo('/users/phone-code').length, 0);
    sms = await h.session.sendPhoneCode({ qq: '123456789', code: '123456', countryCode: '86', phone: '13900000000' });
    assert.equal(sms.ok, true);
    assert.equal(sms.resendAfter, 45);
    assert.equal(lastCallTo('/users/phone-code').body.verificationCode, '123456');

    // 注册与重设都用填写的私信码
    const registered = await h.session.register({
        username: '私信住民', password: 'secret-1', confirmPassword: 'secret-1', qq: '123456789',
        code: '654321', countryCode: '86', phone: '13900000000', phoneCode: '111111'
    });
    assert.equal(registered.ok, true);
    assert.equal(lastCallTo('/users/register').body.verificationCode, '654321');
    assert.equal(registered.token, 'tok');
    h.settle();
}

// ---- J. 短信验证：“填满 6 位只核对一次”的数据面、改号重新获取 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return { status: 200, body: verifiedPoll('123456') };
        if (path === '/users/phone-code') return { status: 200, body: { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 } };
        if (path === '/users/phone-code/verify') {
            if (lastCallTo('/users/phone-code/verify').body.phoneCode === '000000') {
                return { status: 400, body: { error: '短信验证码错误', field: 'phoneCode' } };
            }
            return { status: 200, body: { ok: true } };
        }
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: '手机住民' });
    await clock.advance(2000);
    assert.equal(h.last().challenge.status, 'verified');

    let result = await h.session.verifyPhone({ qq: '123456789', code: '', countryCode: '86', phone: '13900000000', phoneCode: '000000' });
    assert.equal(result.ok, false);
    assert.deepEqual(result.fields, ['phoneCode']);
    assert.equal(result.message, '短信验证码错误');
    assert.equal(callsTo('/users/phone-code/verify').length, 1);
    assert.equal(lastCallTo('/users/phone-code/verify').body.verificationCode, '123456');

    result = await h.session.verifyPhone({ qq: '123456789', code: '', countryCode: '86', phone: '13900000000', phoneCode: '123456' });
    assert.equal(result.ok, true);
    // 同一组号码重试也只核对一次；换号码后验证码要重新获取（界面行为，接口这里只核对提交值）
    result = await h.session.sendPhoneCode({ qq: '123456789', code: '', countryCode: '852', phone: '61234567' });
    assert.equal(result.ok, true);
    assert.deepEqual(lastCallTo('/users/phone-code').body, {
        qq: '123456789', verificationCode: '123456', countryCode: '852', phone: '61234567'
    });
    assert.equal(result.phone, '+852 61234567');
    h.settle();
}

// ---- K. 注册：本地校验、成功（规范化住民名）、失败字段、验证码被拒后挑战作废 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return { status: 200, body: verifiedPoll('888888') };
        if (path === '/users/register') {
            const attempt = callsTo('/users/register').length;
            if (attempt === 1) return { status: 201, body: { user: { username: 'YUYUKO' }, token: 'tok-new' } };
            if (attempt === 2) return { status: 400, body: { error: '验证码错误', field: 'code' } };
            if (attempt === 3) return { status: 400, body: { error: '短信验证码错误', field: 'phoneCode' } };
            return { status: 409, body: { error: '这个手机号已被其他住民绑定', field: 'phone' } };
        }
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    const form = {
        username: 'ＹＵＹＵＫＯ', password: 'secret-1', confirmPassword: 'secret-1', qq: '123456789',
        code: '', countryCode: '86', phone: '13900000000', phoneCode: '123456'
    };
    let result = await h.session.register({ ...form, password: '123' });
    assert.deepEqual(result.fields, ['password']);
    result = await h.session.register({ ...form, confirmPassword: 'other-1' });
    assert.deepEqual(result.fields, ['confirmPassword']);
    result = await h.session.register({ ...form, username: '😀' });
    assert.deepEqual(result.fields, ['username']);
    result = await h.session.register({ ...form, phone: '123' });
    assert.deepEqual(result.fields, ['phone']);
    result = await h.session.register({ ...form, phoneCode: '12' });
    assert.deepEqual(result.fields, ['phoneCode']);
    result = await h.session.register(form);
    assert.deepEqual(result.fields, ['qq']);
    assert.equal(result.message, '请先完成 QQ 验证', '没有群内验证时先验证 QQ');
    assert.equal(callsTo('/users/register').length, 0);

    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: 'YUYUKO' });
    await clock.advance(2000);
    assert.equal(h.last().challenge.status, 'verified');
    saveRegisterDraft({ username: 'YUYUKO', challenge: { id: 'ch-1', pollToken: 'poll-1', qq: '123456789', command: '/验证 482913', groupLabel: '饭联', status: 'verified' }, expiresAt: Date.now() + 600000 });

    result = await h.session.register(form);
    assert.equal(result.ok, true);
    assert.equal(result.savedAs, 'YUYUKO', '住民名被规范化过时告诉界面保存成了什么');
    assert.equal(result.token, 'tok-new');
    assert.equal(store.has(DRAFT_KEY), false, '注册成功删掉草稿');
    const body = lastCallTo('/users/register').body;
    assert.equal(body.username, 'YUYUKO');
    assert.equal(body.verificationCode, '888888');
    assert.equal(body.phoneCode, '123456');
    assert.equal(body.password, 'secret-1');
    assert.equal(body['client[platform]'], 'web');

    // 验证码被拒：这次群内验证作废（回「还没验证」并 DELETE）
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: 'YUYUKO' });
    await clock.advance(2000);
    result = await h.session.register(form);
    assert.equal(result.ok, false);
    assert.deepEqual(result.fields, ['code']);
    assert.equal(h.last().challenge, null, '验证码被拒后回到还没验证');
    assert.equal(callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'DELETE').length, 1);

    // 其他字段错误保留挑战
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: 'YUYUKO' });
    await clock.advance(2000);
    result = await h.session.register(form);
    assert.deepEqual(result.fields, ['phoneCode']);
    assert.equal(h.last().challenge.status, 'verified');

    result = await h.session.register(form);
    assert.deepEqual(result.fields, ['phone']);
    assert.equal(result.message, '这个手机号已被其他住民绑定');
    h.settle();
}

// ---- L. 找回密码：验证码来自群内验证，字段错误回到 QQ ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge({ command: '/找回密码 482913' }) };
        if (path.startsWith('/users/qq-challenge/')) return { status: 200, body: verifiedPoll('999999') };
        if (path === '/users/password-reset') {
            const attempt = callsTo('/users/password-reset').length;
            if (attempt === 1) return { status: 200, body: { user: { username: '找回住民' }, token: 'reset-token' } };
            return { status: 400, body: { error: '验证码错误', field: 'code' } };
        }
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    const start = await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.reset });
    assert.equal(start.ok, true);
    assert.equal(lastCallTo('/users/qq-challenge').body.purpose, PURPOSE.reset);
    assert.equal(h.last().challenge.command, '/找回密码 482913');
    await clock.advance(2000);
    assert.equal(h.last().challenge.status, 'verified');

    const result = await h.session.resetPassword({ qq: '123456789', code: '', password: 'new-secret', confirmPassword: 'new-secret' });
    assert.equal(result.ok, true);
    assert.equal(result.token, 'reset-token');
    assert.equal(lastCallTo('/users/password-reset').body.verificationCode, '999999');
    assert.equal(lastCallTo('/users/password-reset').body.newPassword, 'new-secret');
    assert.equal(h.last().challenge, null, '重设成功结束这次验证');

    // 验证码被拒：作废旧挑战；下一次提交提示先验证 QQ
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.reset });
    await clock.advance(2000);
    const rejected = await h.session.resetPassword({ qq: '123456789', code: '', password: 'new-secret', confirmPassword: 'new-secret' });
    assert.deepEqual(rejected.fields, ['code']);
    assert.equal(h.last().challenge, null);
    const noProof = await h.session.resetPassword({ qq: '123456789', code: '', password: 'new-secret', confirmPassword: 'new-secret' });
    assert.deepEqual(noProof.fields, ['qq']);
    assert.equal(noProof.message, '请先完成 QQ 验证');
    h.settle();
}

// ---- M. 草稿：保存 / 恢复 / 过期 / 损坏 / 清除 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return { status: 200, body: { status: 'waiting', expiresIn: 600 } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    // 没有住民名时不写草稿（宽屏注册只在输入名字后需要）
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register });
    assert.equal(store.has(DRAFT_KEY), false, '没有住民名不保存草稿');
    h.settle();

    // 分步注册第三页拿到指令后保存；只有住民名、QQ 和这次验证，存不下密码 / 手机 / 验证码
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return { status: 200, body: { status: 'waiting', expiresIn: 600 } };
        return { status: 200, body: {} };
    });
    const first = sessionHarness();
    await first.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: '草稿住民' });
    const saved = JSON.parse(store.get(DRAFT_KEY));
    assert.equal(saved.username, '草稿住民');
    assert.ok(saved.expiresAt > Date.now());
    assert.deepEqual(Object.keys(saved).sort(), ['challenge', 'expiresAt', 'username']);
    assert.deepEqual(Object.keys(saved.challenge).sort(), ['command', 'groupLabel', 'id', 'pollToken', 'qq', 'status']);
    const serialized = JSON.stringify(saved);
    assert.ok(!serialized.includes('password') && !serialized.includes('phone') && !serialized.includes('verificationCode'));

    // 新 session（WebView 被回收后）接上：回到验证 QQ，并立刻查一次状态
    const restoredSession = sessionHarness();
    const draft = restoredSession.session.restoreDraft();
    assert.deepEqual(draft, { username: '草稿住民', qq: '123456789' });
    assert.equal(restoredSession.last().challenge.qq, '123456789');
    assert.equal(restoredSession.last().challenge.status, 'waiting');
    await flush();
    assert.equal(callsTo('/users/qq-challenge/ch-1').length, 1, '恢复草稿立刻查状态');
    restoredSession.session.dispose();
    first.session.dispose();
    assert.equal(store.has(DRAFT_KEY), false, '关闭时删除草稿');

    // 过期：不再回到注册，草稿删除
    saveRegisterDraft({
        username: '过期住民',
        challenge: { id: 'ch-old', pollToken: 'poll-old', qq: '123456789', command: '/验证 1', groupLabel: '饭联', status: 'waiting' },
        expiresAt: Date.now() - 1000
    });
    const expiredHarness = sessionHarness();
    assert.equal(expiredHarness.session.restoreDraft(), null);
    assert.equal(store.has(DRAFT_KEY), false, '过期草稿删除');
    expiredHarness.session.dispose();

    // 损坏 / 缺字段：都按没有草稿处理；能解析但缺字段的顺手删掉
    store.set(DRAFT_KEY, '{');
    const corruptHarness = sessionHarness();
    assert.equal(corruptHarness.session.restoreDraft(), null, 'JSON 损坏按没有草稿处理');
    corruptHarness.session.dispose();
    for (const broken of [
        JSON.stringify({ username: 'x', challenge: { id: 'a', qq: '1' }, expiresAt: Date.now() + 1000 }),
        JSON.stringify({ username: '', challenge: { id: 'a', pollToken: 'b', qq: '1' }, expiresAt: Date.now() + 1000 })
    ]) {
        store.set(DRAFT_KEY, broken);
        const brokenHarness = sessionHarness();
        assert.equal(brokenHarness.session.restoreDraft(), null, '缺字段的草稿不能恢复');
        assert.equal(store.has(DRAFT_KEY), false, '缺字段的草稿删除');
        brokenHarness.session.dispose();
    }

    // 存储写不进去时不影响注册
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge') return { status: 200, body: baseChallenge() };
        return { status: 200, body: {} };
    });
    const throwing = sessionHarness();
    const originalSetItem = window.sessionStorage.setItem;
    window.sessionStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    try {
        const result = await throwing.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: '存不下' });
        assert.equal(result.ok, true);
    } finally {
        window.sessionStorage.setItem = originalSetItem;
        throwing.session.dispose();
    }
}

// ---- N. 作废群内验证：改 QQ / 开关面板时的 DELETE、dispose 后不再轮询 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/') && call.method === 'GET') return { status: 200, body: { status: 'waiting', expiresIn: 600 } };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: '作废住民' });
    h.session.dropChallenge();
    assert.equal(h.last().challenge, null);
    assert.equal(callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'DELETE').length, 1, '改 QQ / 切换用途时作废');
    assert.equal(callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'DELETE')[0].headers['X-Poll-Token'], 'poll-1');
    assert.equal(store.has(DRAFT_KEY), false, '作废后删掉草稿');
    const counted = callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'GET').length;
    await clock.advance(6000);
    assert.equal(callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'GET').length, counted, '作废后停止轮询');
    h.session.dropChallenge(); // 没有挑战时什么都不做

    // 关闭面板：DELETE、停止轮询、不再回调
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register, username: '关闭住民' });
    const statesBefore = h.states.length;
    h.session.dispose();
    assert.equal(callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'DELETE').length, 2);
    assert.equal(callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'GET').length, counted);
    await clock.advance(10000);
    assert.equal(callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'GET').length, counted, '关闭后不再轮询');
    assert.equal(h.states.length, statesBefore, '关闭后不再回调');
    assert.equal(store.has(DRAFT_KEY), false);

    // 已验证的挑战关闭时也要作废（状态还没有被结果接口结束）
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return { status: 200, body: verifiedPoll('123456') };
        return { status: 200, body: {} };
    });
    const verified = sessionHarness();
    await verified.session.startQQ({ qq: '123456789', purpose: PURPOSE.register });
    await clock.advance(2000);
    assert.equal(verified.last().challenge.status, 'verified');
    verified.session.dispose();
    assert.equal(callsTo('/users/qq-challenge/ch-1').filter((call) => call.method === 'DELETE').length, 1);
}

// ---- O. 回前台只查还在等待的验证；已验证时不再轮询 ----
{
    resetAll((call) => {
        const path = pathOf(call);
        if (path === '/users/qq-challenge' && call.method === 'POST') return { status: 200, body: baseChallenge() };
        if (path.startsWith('/users/qq-challenge/')) return { status: 200, body: verifiedPoll('123456') };
        return { status: 200, body: {} };
    });
    const h = sessionHarness();
    await h.session.startQQ({ qq: '123456789', purpose: PURPOSE.register });
    await clock.advance(2000);
    assert.equal(h.last().challenge.status, 'verified');
    const counted = callsTo('/users/qq-challenge/ch-1').length;
    setVisibility('hidden');
    setVisibility('visible');
    await flush();
    assert.equal(callsTo('/users/qq-challenge/ch-1').length, counted, '已验证时回前台不再查');
    h.settle();
}

assert.equal(CODE_LENGTH, 6);
assert.equal(PASSWORD_MIN_LENGTH, 6);
console.log('auth session tests passed: login, username check, group challenge polling, SMS, register, reset, cancel, timeout, draft.');
