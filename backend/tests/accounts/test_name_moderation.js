'use strict';

// 住民名 / 小伙伴名字的内容检查（B）、注册（C）、改名（D）和登录（E）。
// 真实 users 路由 + 临时 SQLite + 内存会话；DeepSeek 一律不真调：
// DEEPSEEK_API_KEY 置空，替换 aiClients 模块对象上的 completeDeepseekJson / hasDeepseekConfiguration，
// 每组用例前调用 resetNameModeration()（清缓存和每小时计数）。
const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-name-moderation-'));
process.env.DB_FILE = path.join(tempDirectory, 'names.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.JWT_SECRET = 'name-moderation-test-secret-0123456789';
process.env.DEEPSEEK_API_KEY = '';
delete process.env.NAME_MODERATION_ENABLED;
delete process.env.NAME_MODERATION_MIN_CONFIDENCE;
delete process.env.NAME_MODERATION_TIMEOUT_MS;
delete process.env.NAME_MODERATION_HOURLY_LIMIT;
delete process.env.REGISTRATION_PHONE_REQUIRED;
delete process.env.LOGIN_FAILURE_LIMITS;

const { db, init } = require('../../infrastructure/database');
const sql = db._raw;
const ai = require('../../infrastructure/aiClients');
const {
    NAME_SYSTEM_PROMPT, REASONS, checkNameContent, resetNameModeration
} = require('../../modules/accounts/services/nameModeration');
const { nameKey } = require('../../modules/accounts/services/nameRules');
const usersRouter = require('../../modules/accounts/routes/users');
const qqVerification = require('../../modules/accounts/services/qqVerification');
const phoneVerification = require('../../modules/accounts/services/phoneVerification');
const loginThrottle = require('../../modules/accounts/services/loginThrottle');
const { setSessionStoreForTesting } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const { FakeRedis } = require('../helpers/fakeRedis');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// ---- 假模型 -------------------------------------------------------------------------
const model = {
    configured: true,
    calls: 0,
    payloads: [],
    queue: [],
    fallback: () => ({ flagged: false, confidence: 0 }),
    reset() {
        this.calls = 0;
        this.payloads = [];
        this.queue = [];
        this.fallback = () => ({ flagged: false, confidence: 0 });
    },
    reply(value) { this.queue.push(value); }
};
ai.hasDeepseekConfiguration = () => model.configured;
ai.completeDeepseekJson = async (payload) => {
    model.calls += 1;
    model.payloads.push(payload);
    const next = model.queue.length ? model.queue.shift() : model.fallback;
    const value = typeof next === 'function' ? next() : next;
    if (value instanceof Error) throw value;
    return value;
};

const pass = () => ({ flagged: false, confidence: 0 });
const flag = (reason = 'political', confidence = 1) => ({ flagged: true, confidence, reason });
const resetModeration = () => { resetNameModeration(); model.reset(); };

async function testModerationService() {
    assert.match(NAME_SYSTEM_PROMPT, /political/);
    assert.match(NAME_SYSTEM_PROMPT, /impersonation/);
    assert.deepEqual(Object.keys(REASONS).sort(), ['illegal', 'impersonation', 'insult', 'political', 'sexual']);

    // 关闭开关或没有 DeepSeek 配置：不调用模型，返回 checked: false
    resetModeration();
    process.env.NAME_MODERATION_ENABLED = 'false';
    assert.deepEqual(await checkNameContent('关闭检查', { kind: 'username', subject: 's:1' }), { ok: true, checked: false });
    assert.equal(model.calls, 0);
    process.env.NAME_MODERATION_ENABLED = 'true';
    model.configured = false;
    assert.deepEqual(await checkNameContent('没配置', { kind: 'username', subject: 's:1' }), { ok: true, checked: false });
    assert.equal(model.calls, 0);
    model.configured = true;

    // 通过：调用参数和默认超时
    resetModeration();
    assert.deepEqual(await checkNameContent('汤圆', { kind: 'username', subject: 's:1' }), { ok: true, checked: true });
    assert.equal(model.calls, 1);
    const payload = model.payloads[0];
    assert.equal(payload.system, NAME_SYSTEM_PROMPT);
    assert.deepEqual(JSON.parse(payload.user), { kind: 'username', name: '汤圆' });
    assert.deepEqual([payload.maxTokens, payload.temperature, payload.timeoutMs], [200, 0, 4000]);
    process.env.NAME_MODERATION_TIMEOUT_MS = '1234';
    resetModeration();
    await checkNameContent('超时设置', { kind: 'username' });
    assert.equal(model.payloads[0].timeoutMs, 1234);
    delete process.env.NAME_MODERATION_TIMEOUT_MS;

    // 拦截：类别映射成固定文案，不含模型原话；companion 用「这个名字」
    resetModeration();
    model.reply(flag('sexual', 1));
    assert.deepEqual(await checkNameContent('坏名字', { kind: 'username' }), {
        ok: false, reason: 'sexual', message: '这个住民名含有色情内容，请换一个'
    });
    model.reply(flag('sexual', 1));
    assert.deepEqual(await checkNameContent('坏名字', { kind: 'companion' }), {
        ok: false, reason: 'sexual', message: '这个名字含有色情内容，请换一个'
    });
    assert.equal(model.calls, 2, '缓存按 kind + 名字分开');

    // 默认阈值 0.8：达到才拦，低于放行
    resetModeration();
    model.reply(flag('political', 0.8));
    assert.equal((await checkNameContent('正好达标', { kind: 'username' })).ok, false);
    model.reply(flag('political', 0.79));
    assert.deepEqual(await checkNameContent('差一点', { kind: 'username' }), { ok: true, checked: true });
    process.env.NAME_MODERATION_MIN_CONFIDENCE = '0.5';
    resetModeration();
    model.reply(flag('illegal', 0.6));
    assert.equal((await checkNameContent('降低阈值', { kind: 'username' })).ok, false);
    delete process.env.NAME_MODERATION_MIN_CONFIDENCE;

    // 非法返回 / 出错 / 超时：放行且 checked: false，不缓存
    const invalidReplies = [
        'not json',
        null,
        { flagged: true, confidence: 1.5, reason: 'political' },
        { flagged: true, confidence: 0.9, reason: 'spam' },
        { flagged: 'yes', confidence: 0.9, reason: 'political' },
        { flagged: true, confidence: -0.1, reason: 'political' }
    ];
    for (const [index, reply] of invalidReplies.entries()) {
        resetModeration();
        model.reply(reply);
        model.reply(reply);
        const name = `非法返回${index}`;
        assert.deepEqual(await checkNameContent(name, { kind: 'username' }), { ok: true, checked: false }, JSON.stringify(reply));
        assert.deepEqual(await checkNameContent(name, { kind: 'username' }), { ok: true, checked: false }, '非法结果不缓存');
        assert.equal(model.calls, 2);
    }
    resetModeration();
    model.reply(new Error('network down'));
    assert.deepEqual(await checkNameContent('出错', { kind: 'username' }), { ok: true, checked: false });
    model.reply(Object.assign(new Error('timed out'), { name: 'AbortError', code: 'upstream_timeout' }));
    assert.deepEqual(await checkNameContent('超时', { kind: 'username' }), { ok: true, checked: false });
    assert.equal(model.calls, 2, '出错不缓存，下次重新调用');

    // 通过 / 拦截都缓存 24 小时，缓存命中不再调用模型
    resetModeration();
    const t = 1_000_000;
    assert.deepEqual(await checkNameContent('缓存通过', { kind: 'username', now: t }), { ok: true, checked: true });
    assert.deepEqual(await checkNameContent('缓存通过', { kind: 'username', now: t + 1000 }), { ok: true, checked: true });
    assert.equal(model.calls, 1);
    assert.deepEqual(await checkNameContent('缓存通过', { kind: 'username', now: t + 24 * 60 * 60 * 1000 }), { ok: true, checked: true });
    assert.equal(model.calls, 1, '不到 24 小时仍命中');
    assert.deepEqual(await checkNameContent('缓存通过', { kind: 'username', now: t + 24 * 60 * 60 * 1000 + 1 }), { ok: true, checked: true });
    assert.equal(model.calls, 2, '超过 24 小时重新调用');

    resetModeration();
    model.reply(flag('insult', 0.95));
    const rejected = { ok: false, reason: 'insult', message: '这个住民名含有辱骂或歧视内容，请换一个' };
    assert.deepEqual(await checkNameContent('缓存拦截', { kind: 'username', now: t }), rejected);
    assert.deepEqual(await checkNameContent('缓存拦截', { kind: 'username', now: t + 60_000 }), rejected);
    assert.equal(model.calls, 1);

    // 缓存最多 1000 条，满了删最早
    resetModeration();
    for (let i = 0; i < 1000; i += 1) {
        await checkNameContent(`缓存${i}`, { kind: 'username', subject: `cache-${i}`, now: t });
    }
    assert.equal(model.calls, 1000);
    await checkNameContent('缓存0', { kind: 'username', subject: 'cache-hit', now: t + 1 });
    assert.equal(model.calls, 1000, '最早的条目还在时命中');
    await checkNameContent('缓存1000', { kind: 'username', subject: 'cache-new', now: t + 2 });
    assert.equal(model.calls, 1001);
    await checkNameContent('缓存0', { kind: 'username', subject: 'cache-miss', now: t + 3 });
    assert.equal(model.calls, 1002, '第 1001 条进来时删掉最早的条目');

    // 同一 subject 每小时最多实际调用 10 次（默认）；缓存命中不计，别的 subject 不受影响
    resetModeration();
    const now = 3_000_000;
    for (let i = 1; i <= 10; i += 1) {
        assert.deepEqual(await checkNameContent(`限流${i}`, { kind: 'username', subject: 'subject-a', now }), { ok: true, checked: true });
    }
    assert.equal(model.calls, 10);
    const limited = await checkNameContent('限流11', { kind: 'username', subject: 'subject-a', now });
    assert.equal(limited.ok, false);
    assert.equal(limited.reason, 'rate_limited');
    assert.ok(limited.retryAfter > 0 && limited.retryAfter <= 3600, JSON.stringify(limited));
    assert.ok(limited.message);
    assert.equal(model.calls, 10, '被限流时不调用模型');
    assert.deepEqual(await checkNameContent('限流1', { kind: 'username', subject: 'subject-a', now }), { ok: true, checked: true });
    assert.equal(model.calls, 10, '缓存命中不占次数');
    assert.deepEqual(await checkNameContent('限流11', { kind: 'username', subject: 'subject-b', now }), { ok: true, checked: true });
    assert.equal(model.calls, 11);
    assert.deepEqual(await checkNameContent('限流12', { kind: 'username', subject: 'subject-a', now: now + 60 * 60 * 1000 + 1 }), { ok: true, checked: true });
    assert.equal(model.calls, 12, '过了一小时重新计');

    // 自定义上限，且住民名和小伙伴名字共用一个 subject
    process.env.NAME_MODERATION_HOURLY_LIMIT = '2';
    resetModeration();
    await checkNameContent('共用1', { kind: 'companion', subject: 'user-1', now });
    await checkNameContent('共用2', { kind: 'companion', subject: 'user-1', now });
    const shared = await checkNameContent('共用3', { kind: 'username', subject: 'user-1', now });
    assert.equal(shared.reason, 'rate_limited', '两种 kind 共用一个计数');
    delete process.env.NAME_MODERATION_HOURLY_LIMIT;
    model.configured = true;
}

// ---- 路由集成 -----------------------------------------------------------------------
function tableCount(table) {
    return sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

function codeStatus(table, column, value) {
    return sql.prepare(`SELECT status FROM ${table} WHERE ${column} = ? ORDER BY id DESC LIMIT 1`).get(value)?.status;
}

async function main() {
    await testModerationService();

    process.env.NAME_MODERATION_ENABLED = 'true';
    process.env.NAME_MODERATION_HOURLY_LIMIT = '10';
    model.configured = true;
    resetModeration();

    init();
    setSessionStoreForTesting(createSessionStore(new FakeRedis()));

    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/users', usersRouter);
    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    let ipCounter = 0;
    async function call(method, url, { body, token, ip } = {}) {
        const form = body instanceof URLSearchParams;
        const headers = { 'X-Forwarded-For': ip || `198.51.100.${(ipCounter++ % 250) + 1}` };
        if (!form) headers['Content-Type'] = 'application/json';
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetch(`${base}${url}`, { method, headers, body: form ? body : JSON.stringify(body) });
        return { status: response.status, headers: response.headers, body: await response.json().catch(() => ({})) };
    }
    const register = (body) => call('POST', '/users/register', { body: { password: 'secret-1', ...body } });
    const rename = (token, username) => call('PATCH', '/users/me', { token, body: { username } });
    const login = (username, password, ip) => call('POST', '/users/login', { body: { username, password }, ip });

    let qqIp = 0;
    function issueQQCode(qq) {
        const reservation = qqVerification.reserveCode({
            purpose: qqVerification.PURPOSES.register, qq, ip: `10.${Math.floor(qqIp / 250)}.${qqIp % 250}.1`
        });
        qqIp += 1;
        qqVerification.markSent(reservation.id);
        return reservation.code;
    }
    function issuePhoneCode(qq, rawPhone) {
        const phone = phoneVerification.normalizePhone(rawPhone);
        const reservation = phoneVerification.reserveCode({
            purpose: phoneVerification.PURPOSES.register, phone, subject: qq, ip: '10.9.0.1'
        });
        phoneVerification.markSent(reservation.id);
        return { phone, code: reservation.code };
    }
    function insertUser(username, password = 'legacy-pass', qq = null) {
        const id = crypto.randomUUID();
        sql.prepare('INSERT INTO User (id, username, password, qq) VALUES (?, ?, ?, ?)')
            .run(id, username, sha256(password), qq);
        return id;
    }

    try {
        for (const qq of ['500001', '500002', '500003', '500004', '500005', '500006', '500007', '500008',
            '500009', '500010', '500011', '500012', '500013']) {
            sql.prepare('INSERT OR IGNORE INTO QQWhitelist (qq) VALUES (?)').run(qq);
        }
        // 老数据：已经存在的全角住民名（查重不分大小写和全半角）、规范化后新存的住民名、带 ♪ 的老住民
        insertUser('ＹＵＹＵＫＯ', 'fullwidth-pass');
        insertUser('YUYUKO', 'yuyuko-pass');
        const legacyId = insertUser('幽幽子♪', 'legacy-pass');

        // ---- C. 注册：格式不对 400 username_invalid，不调用模型 ----
        resetModeration();
        assert.equal(tableCount('User'), 3);
        let res = await register({ username: '幽幽子♪', qq: '500001', verificationCode: issueQQCode('500001') });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.deepEqual([res.body.field, res.body.code], ['username', 'username_invalid']);
        assert.match(res.body.error, /「♪」/);
        assert.equal(model.calls, 0);
        assert.equal(tableCount('User'), 3);
        assert.equal(codeStatus('QQVerificationCode', 'qq', '500001'), 'sent', '格式错误不消耗验证码');

        res = await register({ username: '---', qq: '500001', verificationCode: '123456' });
        assert.deepEqual([res.status, res.body.field, res.body.code], [400, 'username', 'username_invalid']);
        assert.match(res.body.error, /至少要有一个文字或数字/);
        res = await register({ username: '汉'.repeat(65), qq: '500001', verificationCode: '123456' });
        assert.deepEqual([res.status, res.body.field, res.body.code], [400, 'username', 'username_invalid']);
        assert.match(res.body.error, /不能超过 64 个字/);
        assert.equal(model.calls, 0);

        // ---- C. 重名：规范化后相同 → 409 username_exists ----
        res = await register({ username: 'yuyuko', qq: '500002', verificationCode: '123456' });
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.deepEqual([res.body.field, res.body.code], ['username', 'username_exists']);
        assert.equal(model.calls, 0, '查重先于内容检查');
        assert.equal(nameKey('ＹＵＹＵＫＯ'), nameKey('yuyuko'));

        // ---- C. 成功：保存规范化结果，返回的 user.username 也是 ----
        resetModeration();
        process.env.ANTI_SCRAPE_MODE = 'off';
        process.env.USERNAME_CHECK_LIMITS = '{"requestsPerIp":3,"modelPerIp":1,"modelGlobal":1}';
        res = await call('POST', '/users/username-check', { body: { username: '幽幽子♪' } });
        assert.deepEqual([res.status, res.body.field, res.body.code], [400, 'username', 'username_invalid']);
        res = await call('POST', '/users/username-check', { body: { username: 'yuyuko' } });
        assert.deepEqual([res.status, res.body.field, res.body.code], [409, 'username', 'username_exists']);
        assert.equal(model.calls, 0);
        res = await call('POST', '/users/username-check', { body: new URLSearchParams({ username: 'Ｒｅｉｍｕ' }) });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual(res.body, { ok: true, username: 'Reimu' });
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(model.calls, 1);
        res = await call('POST', '/users/username-check', { body: { username: 'Reimu' } });
        assert.deepEqual([res.status, res.body.field, res.body.code], [429, 'username', 'username_rate_limited']);
        assert.ok(Number(res.headers.get('retry-after')) > 0);
        res = await call('POST', '/users/username-check', { body: { username: '全站额度用完' }, ip: '203.0.113.9' });
        assert.equal(res.status, 200);
        assert.equal(model.calls, 1, '其他 IP 段也受全站模型额度限制');
        delete process.env.USERNAME_CHECK_LIMITS;
        res = await register({ username: 'Ｒｅｉｍｕ', qq: '500003', verificationCode: issueQQCode('500003') });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal(res.body.user.username, 'Reimu');
        assert.equal(sql.prepare("SELECT username FROM User WHERE username = 'Reimu'").get()?.username, 'Reimu');
        assert.equal(model.calls, 1, '注册复用预检的模型结果');
        assert.equal(codeStatus('QQVerificationCode', 'qq', '500003'), 'used');
        model.reply(flag());
        res = await register({ username: '全站额度用完', qq: '500013', verificationCode: issueQQCode('500013') });
        assert.deepEqual([res.status, res.body.field, res.body.code], [400, 'username', 'username_rejected']);
        assert.equal(model.calls, 2, '预检跳过的名字仍由注册检查');

        // ---- C. QQ 验证码错误：field: 'code'，不调用模型 ----
        resetModeration();
        const validCode = issueQQCode('500004');
        const wrongCode = validCode === '000000' ? '000001' : '000000';
        res = await register({ username: 'WrongCode', qq: '500004', verificationCode: wrongCode });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.field, 'code');
        assert.match(res.body.error, /^QQ验证码错误/);
        assert.equal(model.calls, 0);
        assert.equal(codeStatus('QQVerificationCode', 'qq', '500004'), 'sent');

        // ---- C. 内容拦截：两个验证码都没消耗；换个名字用同一对验证码成功 ----
        resetModeration();
        const qq = '500005';
        const phoneCode = issuePhoneCode(qq, '13800000005');
        const qqCode = issueQQCode(qq);
        model.reply(flag('political', 0.95));
        res = await register({
            username: '敏感住民', qq, verificationCode: qqCode, phone: phoneCode.phone, phoneCode: phoneCode.code
        });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.deepEqual([res.body.field, res.body.code], ['username', 'username_rejected']);
        assert.equal(res.body.error, '这个住民名涉及政治敏感内容，请换一个', '固定文案，不含模型原话');
        assert.equal(model.calls, 1);
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM User WHERE username = '敏感住民'").get().n, 0);
        assert.equal(codeStatus('QQVerificationCode', 'qq', qq), 'sent', 'QQ 验证码没被消耗');
        assert.equal(codeStatus('PhoneVerificationCode', 'phone', phoneCode.phone), 'sent', '短信验证码没被消耗');

        model.fallback = pass;
        res = await register({
            username: '换个名字', qq, verificationCode: qqCode, phone: phoneCode.phone, phoneCode: phoneCode.code
        });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal(res.body.user.username, '换个名字');
        assert.equal(codeStatus('QQVerificationCode', 'qq', qq), 'used');
        assert.equal(codeStatus('PhoneVerificationCode', 'phone', phoneCode.phone), 'used');
        assert.equal(model.calls, 2, '换了名字重新检查');

        // ---- C. 阈值、模型出错、非法返回：放行 ----
        resetModeration();
        model.reply(flag('political', 0.79));
        res = await register({ username: '低置信度', qq: '500006', verificationCode: issueQQCode('500006') });
        assert.equal(res.status, 201, JSON.stringify(res.body));

        resetModeration();
        model.reply(flag('insult', 0.8));
        res = await register({ username: '正好达标', qq: '500007', verificationCode: issueQQCode('500007') });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, 'username_rejected');
        assert.equal(res.body.error, '这个住民名含有辱骂或歧视内容，请换一个');

        resetModeration();
        model.reply(new Error('upstream down'));
        res = await register({ username: '模型出错', qq: '500008', verificationCode: issueQQCode('500008') });
        assert.equal(res.status, 201, JSON.stringify(res.body));

        resetModeration();
        model.reply({ flagged: true, confidence: 1.5, reason: 'political' });
        res = await register({ username: '非法返回', qq: '500009', verificationCode: issueQQCode('500009') });
        assert.equal(res.status, 201, JSON.stringify(res.body));

        // ---- C. 限流 subject 按 QQ 号：429 username_rate_limited ----
        resetModeration();
        const limitedQQ = '500010';
        const limitedCode = issueQQCode(limitedQQ);
        for (let i = 1; i <= 10; i += 1) {
            assert.deepEqual(await checkNameContent(`注册限流${i}`, { kind: 'username', subject: `qq:${limitedQQ}` }), { ok: true, checked: true });
        }
        res = await register({ username: '限流注册', qq: limitedQQ, verificationCode: limitedCode });
        assert.equal(res.status, 429, JSON.stringify(res.body));
        assert.deepEqual([res.body.field, res.body.code], ['username', 'username_rate_limited']);
        assert.ok(Number(res.headers.get('retry-after')) > 0, '带 Retry-After');
        assert.equal(model.calls, 10);
        assert.equal(codeStatus('QQVerificationCode', 'qq', limitedQQ), 'sent');

        // ---- C. NAME_MODERATION_ENABLED=false：不调用模型，格式规则照旧 ----
        process.env.NAME_MODERATION_ENABLED = 'false';
        resetModeration();
        res = await register({ username: '关闭内容检查', qq: '500011', verificationCode: issueQQCode('500011') });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal(model.calls, 0);
        res = await register({ username: '幽幽子♪', qq: '500012', verificationCode: issueQQCode('500012') });
        assert.deepEqual([res.status, res.body.field, res.body.code], [400, 'username', 'username_invalid']);
        assert.equal(model.calls, 0);
        process.env.NAME_MODERATION_ENABLED = 'true';

        // ---- D. 改名需要登录 ----
        res = await call('PATCH', '/users/me', { body: { username: '匿名改名' } });
        assert.equal(res.status, 401, JSON.stringify(res.body));

        // ---- D. 改名：原样提交当前住民名（哪怕不合新规则）→ 200，不调用模型 ----
        loginThrottle.resetForTesting();
        res = await login('幽幽子♪', 'legacy-pass');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        let token = res.body.token;

        resetModeration();
        res = await rename(token, '幽幽子♪');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.user.username, '幽幽子♪');
        assert.ok(res.body.token);
        assert.equal(model.calls, 0, '原样提交不检查内容');
        token = res.body.token;

        // ---- D. 格式、重名、拦截 ----
        res = await rename(token, '---');
        assert.deepEqual([res.status, res.body.field, res.body.code], [400, 'username', 'username_invalid']);

        res = await rename(token, 'yuyuko');
        assert.deepEqual([res.status, res.body.field, res.body.code], [409, 'username', 'username_exists']);
        assert.equal(model.calls, 0);

        resetModeration();
        model.reply(flag('impersonation', 0.99));
        res = await rename(token, '冒充官方');
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.deepEqual([res.body.field, res.body.code], ['username', 'username_rejected']);
        assert.equal(res.body.error, '这个住民名像是在冒充官方或管理员，请换一个');
        assert.equal(sql.prepare('SELECT username FROM User WHERE id = ?').get(legacyId).username, '幽幽子♪');
        assert.equal(model.calls, 1);

        // ---- D. 限流 subject 按住民 id（和小伙伴名字共用） ----
        resetModeration();
        for (let i = 1; i <= 10; i += 1) {
            await checkNameContent(`改名限流${i}`, { kind: 'companion', subject: `u:${legacyId}` });
        }
        res = await rename(token, '再改一次');
        assert.equal(res.status, 429, JSON.stringify(res.body));
        assert.deepEqual([res.body.field, res.body.code], ['username', 'username_rate_limited']);
        assert.ok(Number(res.headers.get('retry-after')) > 0);
        assert.equal(model.calls, 10);
        assert.equal(sql.prepare('SELECT username FROM User WHERE id = ?').get(legacyId).username, '幽幽子♪');

        // ---- D. 通过：保存规范化结果，返回 { user, token }，新 token 可用 ----
        resetModeration();
        res = await rename(token, 'ＴｅｓｔＮａｍｅ');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.user.username, 'TestName');
        assert.ok(res.body.token);
        token = res.body.token;
        assert.equal(sql.prepare('SELECT username FROM User WHERE id = ?').get(legacyId).username, 'TestName');
        assert.equal(model.calls, 1);
        res = await call('GET', '/users/me', { token });
        assert.equal(res.status, 200);
        assert.equal(res.body.user.username, 'TestName');
        // 规范化后和当前名字相同：不再检查内容
        resetModeration();
        res = await rename(token, 'ＴｅｓｔＮａｍｅ');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(model.calls, 0);

        // ---- E. 登录：老住民按原名；新住民按全角写法也能登录 ----
        res = await login('TestName', 'legacy-pass');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.user.username, 'TestName');
        res = await login('幽幽子♪', 'legacy-pass');
        assert.equal(res.status, 401, '改名前的名字不能再登录');

        res = await login('ＹＵＹＵＫＯ', 'yuyuko-pass');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.user.username, 'YUYUKO');
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM User WHERE username = 'YUYUKO'").get().n, 1);

        // ---- E. 登录失败限流按规范化后的名字计数：全角 / 半角算同一个账号 ----
        loginThrottle.resetForTesting();
        const throttleIp = '203.0.113.77';
        const { accountIp } = loginThrottle.DEFAULTS;
        for (let i = 0; i < accountIp; i += 1) {
            res = await login('ＹＵＹＵＫＯ', `wrong-${i}`, throttleIp);
            assert.equal(res.status, 401, JSON.stringify(res.body));
        }
        res = await login('YUYUKO', 'yuyuko-pass', throttleIp);
        assert.equal(res.status, 429, '半角写法与全角失败次数算同一个账号');
        assert.equal(res.body.code, 'login_throttled');
        assert.ok(Number(res.headers.get('retry-after')) > 0);
        res = await login('YUYUKO', 'yuyuko-pass', '198.51.100.9');
        assert.equal(res.status, 200, '别的 IP 段不受影响');
        loginThrottle.resetForTesting();

        console.log('name moderation tests passed: service gating/threshold/invalid/cache/limits, register, rename, login throttle.');
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
}

main().then(() => {
    db.close();
    fs.rmSync(tempDirectory, { recursive: true, force: true });
}).catch((error) => {
    console.error(error);
    try { db.close(); } catch (closeError) { }
    fs.rmSync(tempDirectory, { recursive: true, force: true });
    process.exitCode = 1;
});
