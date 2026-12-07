'use strict';

// 分步注册的后端接口验收用例。
//
// 设计时只按接口和验收标准列出用例，再看实现补齐：
//   A. /users/username-check：JSON / 表单、规范化、格式 / 重名 / 内容拦截、no-store；
//      请求频控按 IPv4 /24、IPv6 /64，且不受 ANTI_SCRAPE_MODE 影响；
//      模型额度按 IP 段和全站，与注册（QQ）、改名（住民）额度分开；
//      缓存命中 / 格式错误 / 重名不占模型额度，跳过检查不缓存。
//   B. /users/phone-code/verify：字段校验与 /users/register 同样的状态码和文案；
//      不消费、不延期任何验证码；错码和注册共用次数；发码后号码被绑定，短信码正确时返回 409；
//      别的 QQ 申请的短信码不可用；并发错码最多计 5 次；群内挑战码不查白名单、私信码查。
//   C. /users/register：旧客户端无手机号、密码 6–128 不 trim 且先于所有验证码检查、
//      可归因失败带 field。
//   D. /users/password-reset：可归因失败带 field，短密码不消耗验证码。
//
// 真实 users 路由 + 临时 SQLite + 内存会话，假 DeepSeek、假短信发送端，不访问网络。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-register-steps-'));
process.env.DB_FILE = path.join(tempDirectory, 'register-steps.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.JWT_SECRET = 'register-steps-test-secret-0123456789abcdef';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
process.env.NAME_MODERATION_ENABLED = 'true';
delete process.env.NAME_MODERATION_MIN_CONFIDENCE;
delete process.env.NAME_MODERATION_TIMEOUT_MS;
delete process.env.NAME_MODERATION_HOURLY_LIMIT;
delete process.env.USERNAME_CHECK_LIMITS;
delete process.env.REGISTRATION_PHONE_REQUIRED;
delete process.env.ANTI_SCRAPE_MODE;

const { db, init } = require('../../infrastructure/database');
const sql = db._raw;
const ai = require('../../infrastructure/aiClients');
const sms = require('../../infrastructure/aliyunSms');
const { setSessionStoreForTesting } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const { FakeRedis } = require('../helpers/fakeRedis');
const qqVerification = require('../../modules/accounts/services/qqVerification');
const phoneVerification = require('../../modules/accounts/services/phoneVerification');
const {
    checkNameContent, resetNameModeration, takeUsernameCheckRequest
} = require('../../modules/accounts/services/nameModeration');
const loginThrottle = require('../../modules/accounts/services/loginThrottle');
const usersRouter = require('../../modules/accounts/routes/users');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const BOUND_PHONE_ERROR = { error: '该手机号已绑定现有账号', code: 'phone_already_bound', field: 'phone' };

// ---- 假模型 -------------------------------------------------------------------------
const pass = () => ({ flagged: false, confidence: 0 });
const flag = (reason = 'political', confidence = 1) => ({ flagged: true, confidence, reason });
const model = {
    configured: true,
    calls: 0,
    payloads: [],
    queue: [],
    fallback: () => pass(),
    reset() {
        this.calls = 0;
        this.payloads = [];
        this.queue = [];
        this.fallback = () => pass();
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

// ---- 假短信 -------------------------------------------------------------------------
const smsSent = [];
const fakeSms = {
    configured: true,
    intlConfigured: false,
    failure: null,
    supports() { return this.configured; },
    async sendVerifyCode(message) {
        if (this.failure) throw this.failure;
        smsSent.push(message);
        return { bizId: `biz-${smsSent.length}`, requestId: `req-${smsSent.length}`, channel: 'dypns' };
    }
};

// ---- 测试数据 -----------------------------------------------------------------------
let qqSequence = 700001;
let phoneSequence = 0;
let nameSequence = 0;
let storeIpSequence = 0;
let clientIpSequence = 0;
let challengeSequence = 0;

function freshQQ() { return String(qqSequence++); }
function freshPhone() { return `139${String(phoneSequence++).padStart(8, '0')}`; }
function freshName(label) { return `${label}${++nameSequence}`; }
function codeStoreIp() {
    const n = storeIpSequence++;
    return `10.${Math.floor(n / 60000) % 250}.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`;
}
function freshClientIp() {
    const n = clientIpSequence++;
    return `198.18.${Math.floor(n / 250) % 256}.${(n % 250) + 1}`;
}
function wrongCode(code) { return code === '000000' ? '000001' : '000000'; }

const knownWhitelist = new Set();
function whitelist(qq) {
    if (!knownWhitelist.has(qq)) {
        sql.prepare('INSERT OR IGNORE INTO QQWhitelist (qq) VALUES (?)').run(qq);
        knownWhitelist.add(qq);
    }
    return qq;
}

function insertUser({ username, password = 'legacy-pass', qq = null, phone = null }) {
    const id = crypto.randomUUID();
    sql.prepare('INSERT INTO User (id, username, password, qq, phone) VALUES (?, ?, ?, ?, ?)')
        .run(id, username, sha256(password), qq, phone);
    return id;
}

function issueQQCode(qq) {
    const { id, code } = qqVerification.reserveCode({
        purpose: qqVerification.PURPOSES.register, qq, ip: codeStoreIp()
    });
    qqVerification.markSent(id);
    return code;
}

function issueChallengeQQCode(qq) {
    return qqVerification.issueChallengeCode({
        purpose: qqVerification.PURPOSES.register,
        qq,
        challengeId: `test-challenge-${++challengeSequence}`,
        now: new Date(),
        expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString()
    });
}

function issuePhoneCode(qq, phone = freshPhone()) {
    const normalized = phoneVerification.normalizePhone(phone);
    assert.ok(normalized, `invalid test phone ${phone}`);
    const reservation = phoneVerification.reserveCode({
        purpose: phoneVerification.PURPOSES.register, phone: normalized, subject: qq, ip: codeStoreIp()
    });
    phoneVerification.markSent(reservation.id);
    return { phone: normalized, code: reservation.code };
}

function issueResetCode(qq) {
    const reservation = qqVerification.reserveCode({
        purpose: qqVerification.PURPOSES.resetPassword, qq, ip: codeStoreIp()
    });
    qqVerification.markSent(reservation.id);
    return reservation.code;
}

function qqCodeRow(qq, purpose = qqVerification.PURPOSES.register) {
    return sql.prepare('SELECT * FROM QQVerificationCode WHERE qq = ? AND purpose = ? ORDER BY id DESC LIMIT 1')
        .get(qq, purpose);
}
function phoneCodeRow(phone) {
    return sql.prepare('SELECT * FROM PhoneVerificationCode WHERE phone = ? ORDER BY id DESC LIMIT 1').get(phone);
}
function codeState(row) {
    return row ? { status: row.status, attempts: row.attempts, expires_at: row.expires_at } : null;
}
const lastSms = () => smsSent[smsSent.length - 1];

function setCheckLimits(overrides = {}) {
    process.env.USERNAME_CHECK_LIMITS = JSON.stringify({
        windowSeconds: 3600,
        requestsPerIp: 120,
        modelPerIp: 40,
        modelGlobal: 400,
        ...overrides
    });
}

function resetCase() {
    process.env.NAME_MODERATION_ENABLED = 'true';
    process.env.REGISTRATION_PHONE_REQUIRED = 'false';
    delete process.env.NAME_MODERATION_MIN_CONFIDENCE;
    delete process.env.NAME_MODERATION_TIMEOUT_MS;
    delete process.env.NAME_MODERATION_HOURLY_LIMIT;
    delete process.env.USERNAME_CHECK_LIMITS;
    delete process.env.ANTI_SCRAPE_MODE;
    model.configured = true;
    model.reset();
    resetNameModeration();
    loginThrottle.resetForTesting();
    fakeSms.configured = true;
    fakeSms.intlConfigured = false;
    fakeSms.failure = null;
    smsSent.length = 0;
}

// ---- 请求 ---------------------------------------------------------------------------
let base;
async function call(method, url, { body, token, ip, form } = {}) {
    const headers = { 'X-Forwarded-For': ip || freshClientIp() };
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload;
    if (body instanceof URLSearchParams) {
        payload = body;
    } else if (form) {
        payload = new URLSearchParams(body || {});
    } else if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
    }
    const response = await fetch(`${base}${url}`, { method, headers, body: payload });
    const text = await response.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : {}; } catch (error) { parsed = { raw: text }; }
    return { status: response.status, headers: response.headers, body: parsed };
}

const usernameCheck = (username, options = {}) => call('POST', '/users/username-check', { body: { username }, ...options });
const usernameCheckForm = (username, options = {}) => call('POST', '/users/username-check', {
    body: new URLSearchParams({ username }), ...options
});
const requestSms = (body, options = {}) => call('POST', '/users/phone-code', { body, ...options });
const verifyPhone = (body, options = {}) => call('POST', '/users/phone-code/verify', { body, ...options });
const register = (body, options = {}) => call('POST', '/users/register', {
    body: { password: 'secret-1', ...body }, ...options
});
const passwordReset = (body, options = {}) => call('POST', '/users/password-reset', { body, ...options });

function assertStatus(response, status, label = '') {
    assert.equal(response.status, status, `${label} ${JSON.stringify(response.body)}`);
}
function assertNoStore(response) {
    assert.equal(response.headers.get('cache-control'), 'no-store');
}
function assertField(response, field, code) {
    assert.equal(response.body.field, field, JSON.stringify(response.body));
    if (code) assert.equal(response.body.code, code, JSON.stringify(response.body));
    assert.equal(typeof response.body.error, 'string');
}
function assertSameFailure(left, right) {
    assert.equal(left.status, right.status, `verify=${JSON.stringify(left.body)} register=${JSON.stringify(right.body)}`);
    assert.equal(left.body.field, right.body.field,
        `verify=${JSON.stringify(left.body)} register=${JSON.stringify(right.body)}`);
    assert.equal(left.body.error, right.body.error,
        `verify=${JSON.stringify(left.body)} register=${JSON.stringify(right.body)}`);
}

// ---- 用例 ---------------------------------------------------------------------------
const checks = [];
function testCase(name, run) { checks.push({ name, run }); }

testCase('username-check：JSON 成功、规范化、无需登录、no-store', async () => {
    const response = await usernameCheck('Ｒｅｉｍｕ');
    assertStatus(response, 200);
    assert.deepEqual(response.body, { ok: true, username: 'Reimu' });
    assertNoStore(response);
});

testCase('username-check：urlencoded 表单同样可用', async () => {
    const response = await usernameCheckForm('Ｋｏｉｓｈｉ');
    assertStatus(response, 200);
    assert.deepEqual(response.body, { ok: true, username: 'Koishi' });
    assertNoStore(response);
});

testCase('username-check：格式错误 400 username_invalid，不调用模型', async () => {
    let response = await usernameCheck(undefined);
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
    assert.equal(response.body.error, '缺少字段');

    response = await usernameCheck('幽幽子♪');
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
    assert.match(response.body.error, /♪/);

    response = await usernameCheck('---');
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
    assert.match(response.body.error, /至少要有一个文字或数字/);

    response = await usernameCheck('汉'.repeat(65));
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
    assert.match(response.body.error, /不能超过 64 个字/);
    assertNoStore(response);
    assert.equal(model.calls, 0);
});

testCase('username-check：重名 409 username_exists（不分大小写和全半角），不调用模型', async () => {
    insertUser({ username: 'ＹＵＹＵＫＯ' });
    const response = await usernameCheck('yuyuko');
    assertStatus(response, 409);
    assertField(response, 'username', 'username_exists');
    assert.equal(response.body.error, '住民名已被使用');
    assertNoStore(response);
    assert.equal(model.calls, 0);
});

testCase('username-check：内容拦截 400 username_rejected，固定文案不含模型原话', async () => {
    model.reply(flag('political', 0.99));
    const response = await usernameCheck('FlaggedPrecheck');
    assertStatus(response, 400);
    assertField(response, 'username', 'username_rejected');
    assert.equal(response.body.error, '这个住民名涉及政治敏感内容，请换一个');
    assertNoStore(response);
    assert.equal(model.calls, 1);
});

testCase('USERNAME_CHECK_LIMITS：windowSeconds 控制请求计数窗口', async () => {
    process.env.USERNAME_CHECK_LIMITS = JSON.stringify({
        windowSeconds: 1, requestsPerIp: 1, modelPerIp: 100, modelGlobal: 100
    });
    resetNameModeration();
    const ip = '203.0.113.222';
    const now = 1_000_000;
    assert.equal(takeUsernameCheckRequest(ip, now), 0, '窗口内第一次放行');
    assert.ok(takeUsernameCheckRequest(ip, now + 1) > 0, '同一秒第二次被限');
    assert.equal(takeUsernameCheckRequest(ip, now + 1001), 0, '下一个窗口重新计数');
});

testCase('username-check：请求频控按 IPv4 /24 合并，别的段不受影响', async () => {
    setCheckLimits({ requestsPerIp: 2, modelPerIp: 100, modelGlobal: 100 });
    let response = await usernameCheck('bad♪', { ip: '192.0.2.10' });
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
    response = await usernameCheck('bad♪', { ip: '192.0.2.11' });
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
    response = await usernameCheck('bad♪', { ip: '192.0.2.12' });
    assertStatus(response, 429);
    assertField(response, 'username', 'username_rate_limited');
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    assertNoStore(response);
    response = await usernameCheck('bad♪', { ip: '198.51.100.7' });
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
    assert.equal(model.calls, 0);
});

testCase('username-check：请求频控按 IPv6 /64 合并，别的 /64 不受影响', async () => {
    setCheckLimits({ requestsPerIp: 2, modelPerIp: 100, modelGlobal: 100 });
    let response = await usernameCheck('bad♪', { ip: '2001:db8:1:2::1' });
    assertStatus(response, 400);
    response = await usernameCheck('bad♪', { ip: '2001:db8:1:2::abcd' });
    assertStatus(response, 400);
    response = await usernameCheck('bad♪', { ip: '2001:db8:1:2::99' });
    assertStatus(response, 429);
    assertField(response, 'username', 'username_rate_limited');
    response = await usernameCheck('bad♪', { ip: '2001:db8:1:3::1' });
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
});

testCase('username-check：请求频控始终拦截，不看 ANTI_SCRAPE_MODE', async () => {
    setCheckLimits({ requestsPerIp: 1, modelPerIp: 100, modelGlobal: 100 });
    for (const mode of ['off', 'observe']) {
        process.env.ANTI_SCRAPE_MODE = mode;
        resetNameModeration();
        let response = await usernameCheck('bad♪', { ip: '203.0.113.70' });
        assertStatus(response, 400, mode);
        response = await usernameCheck('bad♪', { ip: '203.0.113.71' });
        assertStatus(response, 429, mode);
        assertField(response, 'username', 'username_rate_limited');
    }
});

testCase('username-check：格式错误、重名、缓存命中不占模型额度', async () => {
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 2, modelGlobal: 10 });
    insertUser({ username: 'TakenQuotaName' });
    const ip = '203.0.113.80';
    let response = await usernameCheck('bad♪', { ip });
    assertStatus(response, 400);
    assert.equal(model.calls, 0);
    response = await usernameCheck('takenquotaname', { ip });
    assertStatus(response, 409);
    assert.equal(model.calls, 0);
    response = await usernameCheck('QuotaOne', { ip });
    assertStatus(response, 200);
    assert.deepEqual(response.body, { ok: true, username: 'QuotaOne' });
    assert.equal(model.calls, 1);
    response = await usernameCheck('QuotaOne', { ip });
    assertStatus(response, 200);
    assert.equal(model.calls, 1, '缓存命中不调用模型');
    response = await usernameCheck('QuotaTwo', { ip });
    assertStatus(response, 200);
    assert.equal(model.calls, 2, '第二个额度给新名字');
    response = await usernameCheck('QuotaThree', { ip });
    assertStatus(response, 200, '模型额度用完也放行');
    assert.deepEqual(response.body, { ok: true, username: 'QuotaThree' });
    assert.equal(model.calls, 2, '额度用完时跳过模型');
    response = await usernameCheck('QuotaOne', { ip: '198.51.100.80' });
    assertStatus(response, 200);
    assert.equal(model.calls, 2, '缓存跨 IP 段命中');
});

testCase('username-check：模型额度按 IP 段和全站各自计算，超限放行 200', async () => {
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 1, modelGlobal: 10 });
    let response = await usernameCheck('SegmentA', { ip: '203.0.113.10' });
    assertStatus(response, 200);
    assert.equal(model.calls, 1);
    response = await usernameCheck('SegmentB', { ip: '203.0.113.11' });
    assertStatus(response, 200);
    assert.equal(model.calls, 1, '同一 /24 共用每段额度');
    response = await usernameCheck('SegmentC', { ip: '203.0.113.12' });
    assertStatus(response, 200);
    assert.equal(model.calls, 1);
    response = await usernameCheck('SegmentD', { ip: '198.51.100.10' });
    assertStatus(response, 200);
    assert.equal(model.calls, 2, '另一 /24 有自己的额度');

    resetNameModeration();
    model.reset();
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 10, modelGlobal: 1 });
    response = await usernameCheck('GlobalA', { ip: '203.0.113.20' });
    assertStatus(response, 200);
    assert.equal(model.calls, 1);
    response = await usernameCheck('GlobalB', { ip: '198.51.100.20' });
    assertStatus(response, 200);
    assert.equal(model.calls, 1, '全站额度用完时其他段也跳过模型');
    response = await usernameCheck('GlobalC', { ip: '192.0.2.20' });
    assertStatus(response, 200);
    assert.equal(model.calls, 1);
});

testCase('username-check：额度用完跳过的结果不进缓存', async () => {
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 1, modelGlobal: 10 });
    const ip = '203.0.113.30';
    // 先用另一个名字把本段模型额度用掉，目标名字此时是第一次出现，必然走“额度用完跳过”分支。
    let response = await usernameCheck('SkipQuotaFiller', { ip });
    assertStatus(response, 200);
    assert.equal(model.calls, 1);
    response = await usernameCheck('SkipNotCached', { ip });
    assertStatus(response, 200);
    assert.equal(model.calls, 1, '跳过时不调用模型');
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 2, modelGlobal: 10 });
    response = await usernameCheck('SkipNotCached', { ip });
    assertStatus(response, 200);
    assert.equal(model.calls, 2, '额度恢复后仍重新调用，说明跳过的结果没被缓存');
});

testCase('username-check：模型没配置、出错、超时、非法返回都放行且不缓存', async () => {
    model.configured = false;
    let response = await usernameCheck('NoConfigName');
    assertStatus(response, 200);
    assert.equal(model.calls, 0);
    response = await usernameCheck('NoConfigName');
    assertStatus(response, 200);
    assert.equal(model.calls, 0);
    model.configured = true;
    response = await usernameCheck('NoConfigName');
    assertStatus(response, 200);
    assert.equal(model.calls, 1, '没配置时不缓存');

    model.reply(new Error('upstream down'));
    response = await usernameCheck('ModelErrorName');
    assertStatus(response, 200);
    assert.equal(model.calls, 2);
    response = await usernameCheck('ModelErrorName');
    assertStatus(response, 200);
    assert.equal(model.calls, 3, '出错不缓存');

    model.reply(Object.assign(new Error('timed out'), { name: 'AbortError', code: 'upstream_timeout' }));
    response = await usernameCheck('ModelTimeoutName');
    assertStatus(response, 200);
    assert.equal(model.calls, 4);
    response = await usernameCheck('ModelTimeoutName');
    assertStatus(response, 200);
    assert.equal(model.calls, 5, '超时不缓存');

    model.reply('not json');
    response = await usernameCheck('ModelInvalidName');
    assertStatus(response, 200);
    assert.equal(model.calls, 6);
    response = await usernameCheck('ModelInvalidName');
    assertStatus(response, 200);
    assert.equal(model.calls, 7, '非法返回不缓存');
});

testCase('username-check：预检通过的名字注册时复用模型结果，不产生第二次调用', async () => {
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 10, modelGlobal: 10 });
    const response = await usernameCheck('PrecheckCacheName');
    assertStatus(response, 200);
    assert.equal(model.calls, 1);

    const qq = whitelist(freshQQ());
    const code = issueQQCode(qq);
    const registered = await register({ username: 'PrecheckCacheName', qq, verificationCode: code });
    assertStatus(registered, 201);
    assert.equal(registered.body.user.username, 'PrecheckCacheName');
    assert.equal(model.calls, 1, '注册复用了预检的缓存，没有第二次模型调用');
    assert.equal(qqCodeRow(qq).status, 'used');
});

testCase('username-check：预检额度用完放行的违规名字，注册仍调模型并拦下', async () => {
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 1, modelGlobal: 10 });
    model.fallback = () => pass();
    let response = await usernameCheck('QuotaFiller', { ip: '203.0.113.90' });
    assertStatus(response, 200);
    assert.equal(model.calls, 1);
    model.fallback = () => flag('political', 0.99);
    response = await usernameCheck('QuotaSkippedViolation', { ip: '203.0.113.91' });
    assertStatus(response, 200, '同一 /24 的模型额度已用完，预检应放行');
    assert.equal(model.calls, 1, '预检跳过模型');

    const qq = whitelist(freshQQ());
    const code = issueQQCode(qq);
    const registered = await register({ username: 'QuotaSkippedViolation', qq, verificationCode: code });
    assertStatus(registered, 400);
    assertField(registered, 'username', 'username_rejected');
    assert.equal(model.calls, 2, '注册仍然调用模型');
    assert.equal(qqCodeRow(qq).status, 'sent');
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM User WHERE username = 'QuotaSkippedViolation'").get().n, 0);
});

testCase('模型额度分开：预检不占注册 / 改名的 subject 额度', async () => {
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 100, modelGlobal: 100 });
    process.env.NAME_MODERATION_HOURLY_LIMIT = '1';
    const qq = freshQQ();
    const registerSubject = `qq:${qq}`;
    assert.equal((await checkNameContent('RegisterSubjectOne', { kind: 'username', subject: registerSubject })).ok, true);
    const registerLimited = await checkNameContent('RegisterSubjectTwo', { kind: 'username', subject: registerSubject });
    assert.equal(registerLimited.ok, false);
    assert.equal(registerLimited.reason, 'rate_limited');
    assert.equal(model.calls, 1);

    const renameSubject = `u:${crypto.randomUUID()}`;
    assert.equal((await checkNameContent('RenameSubjectOne', { kind: 'username', subject: renameSubject })).ok, true);
    const renameLimited = await checkNameContent('RenameSubjectTwo', { kind: 'username', subject: renameSubject });
    assert.equal(renameLimited.ok, false);
    assert.equal(renameLimited.reason, 'rate_limited');
    assert.equal(model.calls, 2);

    const response = await usernameCheck('PrecheckStillCalls', { ip: '203.0.113.95' });
    assertStatus(response, 200);
    assert.equal(model.calls, 3, '预检使用自己的 IP / 全站额度，不受 subject 额度影响');
});

testCase('模型额度分开：注册的模型调用不占预检 IP 额度', async () => {
    setCheckLimits({ requestsPerIp: 100, modelPerIp: 1, modelGlobal: 10 });
    const qq = whitelist(freshQQ());
    const code = issueQQCode(qq);
    let response = await register({ username: 'RegisterBeforePrecheck', qq, verificationCode: code });
    assertStatus(response, 201);
    assert.equal(model.calls, 1, '注册自己调用模型');

    response = await usernameCheck('PrecheckAfterRegister', { ip: '203.0.113.100' });
    assertStatus(response, 200);
    assert.equal(model.calls, 2, '注册调用没有消耗预检额度');
    response = await usernameCheck('PrecheckAfterRegisterTwo', { ip: '203.0.113.100' });
    assertStatus(response, 200);
    assert.equal(model.calls, 2, '预检自己的额度现在才用完');
});

testCase('/phone-code：失败都带 field、no-store，QQ 码错误计次且不发短信', async () => {
    const qq = whitelist(freshQQ());
    const qqCode = issueQQCode(qq);
    let response = await requestSms({ qq, verificationCode: '', phone: freshPhone() });
    assertStatus(response, 400);
    assertField(response, 'code');
    assertNoStore(response);
    assert.equal(smsSent.length, 0);

    response = await requestSms({ qq, verificationCode: qqCode, phone: '123' });
    assertStatus(response, 400);
    assertField(response, 'phone');
    assert.equal(qqCodeRow(qq).attempts, 0, '手机号格式错误不核对 QQ 码');

    response = await requestSms({ qq: 'abc', verificationCode: qqCode, phone: freshPhone() });
    assertStatus(response, 400);
    assertField(response, 'qq');
    assert.equal(qqCodeRow(qq).attempts, 0);

    const boundPhone = freshPhone();
    const canonicalPhone = phoneVerification.normalizePhone(boundPhone);
    insertUser({ username: 'PhoneCodeBoundOwner', phone: canonicalPhone });
    const findUserByPhone = phoneVerification.findUserByPhone;
    let phoneLookups = 0;
    phoneVerification.findUserByPhone = (phone) => {
        phoneLookups += 1;
        return findUserByPhone(phone);
    };
    try {
        response = await requestSms({ qq, verificationCode: wrongCode(qqCode), phone: boundPhone });
        assertStatus(response, 400);
        assert.deepEqual(response.body, { error: 'QQ验证码错误，还可以再试 4 次', field: 'code' });
        assert.equal(qqCodeRow(qq).attempts, 1);

        fakeSms.configured = false;
        response = await requestSms({ qq, verificationCode: qqCode, phone: boundPhone });
        assertStatus(response, 503);
        assertField(response, 'phone');
        assert.equal(phoneLookups, 0, 'QQ 码错误或短信通道不可用时不查号码占用');
        assert.equal(phoneCodeRow(canonicalPhone), undefined);
        assert.equal(smsSent.length, 0);
    } finally {
        phoneVerification.findUserByPhone = findUserByPhone;
        fakeSms.configured = true;
    }

    const boundQQ = freshQQ();
    insertUser({ username: 'PhoneCodeBoundQQ', qq: boundQQ });
    response = await requestSms({ qq: boundQQ, verificationCode: '123456', phone: freshPhone() });
    assertStatus(response, 400);
    assertField(response, 'qq');
    assert.match(response.body.error, /已被其他住民绑定/);
    assert.equal(smsSent.length, 0);

    response = await requestSms({ qq, verificationCode: qqCode, phone: boundPhone });
    assertStatus(response, 409);
    assert.deepEqual(response.body, BOUND_PHONE_ERROR);
    assertNoStore(response);
    assert.equal(phoneCodeRow(canonicalPhone).status, 'failed');
    assert.equal(smsSent.length, 0);

    const phone = freshPhone();
    response = await requestSms({ qq, verificationCode: qqCode, countryCode: '86', phone });
    assertStatus(response, 200, '换一个可用号码可以立即发码');
    assertNoStore(response);
    assert.equal(qqCodeRow(qq).status, 'sent', '发短信不消费 QQ 码');
    const smsRow = phoneCodeRow(lastSms().phone);
    assert.equal(smsRow.status, 'sent');
    assert.equal(smsSent.length, 1);
    assert.equal(lastSms().purpose, 'register');
});

testCase('/phone-code：依次尝试不同的已绑定号码会用完同一 QQ 的配额', async () => {
    const qq = whitelist(freshQQ());
    const verificationCode = issueQQCode(qq);
    const limit = phoneVerification.LIMITS.perSubject;
    for (let i = 0; i < limit; i += 1) {
        const phone = freshPhone();
        const canonicalPhone = phoneVerification.normalizePhone(phone);
        insertUser({ username: freshName('SmsQuotaOwner'), phone: canonicalPhone });
        const response = await requestSms({ qq, verificationCode, phone });
        assertStatus(response, 409);
        assert.deepEqual(response.body, BOUND_PHONE_ERROR);
        assert.equal(phoneCodeRow(canonicalPhone).status, 'failed');
    }

    const phone = freshPhone();
    const canonicalPhone = phoneVerification.normalizePhone(phone);
    insertUser({ username: 'SmsQuotaLastOwner', phone: canonicalPhone });
    const response = await requestSms({ qq, verificationCode, phone });
    assertStatus(response, 429);
    assertField(response, 'phone');
    assert.equal(response.body.code, undefined);
    assert.match(response.body.error, /获取短信验证码的次数过多，请一小时后再试/);
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    assertNoStore(response);
    assert.equal(phoneCodeRow(canonicalPhone), undefined);
    assert.equal(smsSent.length, 0);
    assert.equal(qqCodeRow(qq).status, 'sent');
});

testCase('/phone-code/verify：格式与 QQ 字段失败和 /users/register 一致', async () => {
    let verified = await verifyPhone({
        qq: 'abc', verificationCode: '123456', phone: '13900000001', phoneCode: '123456'
    });
    let registered = await register({
        username: freshName('ParityQQ'), qq: 'abc', verificationCode: '123456', phone: '13900000001', phoneCode: '123456'
    });
    assertSameFailure(verified, registered);
    assertStatus(verified, 400);
    assertField(verified, 'qq');
    assertNoStore(verified);

    const qq = freshQQ();
    verified = await verifyPhone({ qq, verificationCode: '12', phone: freshPhone(), phoneCode: '123456' });
    registered = await register({ username: freshName('ParityCode'), qq, verificationCode: '12', phone: freshPhone(), phoneCode: '123456' });
    assertSameFailure(verified, registered);
    assertStatus(verified, 400);
    assertField(verified, 'code');
    assert.match(verified.body.error, /验证码是 6 位数字/);

    const boundQQ = freshQQ();
    insertUser({ username: 'ParityBoundQQ', qq: boundQQ });
    verified = await verifyPhone({
        qq: boundQQ, verificationCode: '123456', phone: freshPhone(), phoneCode: '123456'
    });
    registered = await register({
        username: freshName('ParityBoundQQ'), qq: boundQQ, verificationCode: '123456',
        phone: freshPhone(), phoneCode: '123456'
    });
    assertSameFailure(verified, registered);
    assertStatus(verified, 400);
    assertField(verified, 'qq');
    assert.match(verified.body.error, /已被其他住民绑定/);
    assertNoStore(verified);

    verified = await verifyPhone({ qq: freshQQ(), verificationCode: '123456', phone: '123', phoneCode: '123456' });
    registered = await register({ username: freshName('ParityPhone'), qq: freshQQ(), verificationCode: '123456', phone: '123', phoneCode: '123456' });
    assertSameFailure(verified, registered);
    assertStatus(verified, 400);
    assertField(verified, 'phone');

    verified = await verifyPhone({ qq: freshQQ(), verificationCode: '123456', phone: freshPhone(), phoneCode: '12' });
    registered = await register({ username: freshName('ParityPhoneCode'), qq: freshQQ(), verificationCode: '123456', phone: freshPhone(), phoneCode: '12' });
    assertSameFailure(verified, registered);
    assertStatus(verified, 400);
    assertField(verified, 'phoneCode');
    assert.match(verified.body.error, /短信验证码是 6 位数字/);
});

testCase('/phone-code/verify：错 QQ 码、错短信码的文案和注册一致', async () => {
    const qqA = whitelist(freshQQ());
    const codeA = issueQQCode(qqA);
    const verified = await verifyPhone({
        qq: qqA, verificationCode: wrongCode(codeA), phone: freshPhone(), phoneCode: '123456'
    });
    const qqB = whitelist(freshQQ());
    const codeB = issueQQCode(qqB);
    const registered = await register({
        username: freshName('ParityWrongQQ'), qq: qqB, verificationCode: wrongCode(codeB), phone: freshPhone(), phoneCode: '123456'
    });
    assertSameFailure(verified, registered);
    assertStatus(verified, 400);
    assertField(verified, 'code');
    assert.match(verified.body.error, /^QQ验证码错误，还可以再试 4 次/);
    assert.equal(qqCodeRow(qqA).attempts, 1);
    assert.equal(qqCodeRow(qqB).attempts, 1);
    assert.equal(model.calls, 0);

    const qqC = whitelist(freshQQ());
    const codeC = issueQQCode(qqC);
    const smsC = issuePhoneCode(qqC);
    const verifiedSms = await verifyPhone({
        qq: qqC, verificationCode: codeC, phone: smsC.phone, phoneCode: wrongCode(smsC.code)
    });
    const qqD = whitelist(freshQQ());
    const codeD = issueQQCode(qqD);
    const smsD = issuePhoneCode(qqD);
    const registeredSms = await register({
        username: freshName('ParityWrongSms'), qq: qqD, verificationCode: codeD, phone: smsD.phone,
        phoneCode: wrongCode(smsD.code)
    });
    assertSameFailure(verifiedSms, registeredSms);
    assertStatus(verifiedSms, 400);
    assertField(verifiedSms, 'phoneCode');
    assert.match(verifiedSms.body.error, /^短信验证码错误，还可以再试 4 次/);
    assert.equal(phoneCodeRow(smsC.phone).attempts, 1);
    assert.equal(phoneCodeRow(smsD.phone).attempts, 1);
});

testCase('/phone-code/verify 和 /register：发码后号码被绑定，两个码都正确时返回 409 且不消费', async () => {
    const phone = freshPhone();
    const canonicalPhone = phoneVerification.normalizePhone(phone);
    const qq = whitelist(freshQQ());
    const verificationCode = issueQQCode(qq);
    const request = { qq, verificationCode, phone };
    assertStatus(await requestSms(request), 200);
    const phoneCode = lastSms().code;
    const phoneBefore = codeState(phoneCodeRow(canonicalPhone));
    const qqBefore = codeState(qqCodeRow(qq));
    const ownerId = insertUser({ username: 'BoundPhoneOwner', phone: canonicalPhone });

    let response = await verifyPhone({ ...request, phoneCode: wrongCode(phoneCode) });
    assertStatus(response, 400);
    assertField(response, 'phoneCode', undefined);
    assert.doesNotMatch(response.body.error, /已绑定/);

    response = await verifyPhone({ ...request, phoneCode });
    assertStatus(response, 409);
    assert.deepEqual(response.body, BOUND_PHONE_ERROR);
    assertNoStore(response);
    assert.deepEqual(codeState(phoneCodeRow(canonicalPhone)), { ...phoneBefore, attempts: 1 });
    assert.deepEqual(codeState(qqCodeRow(qq)), qqBefore);

    const username = freshName('BoundPhoneNew');
    const registered = await register({ ...request, username, phoneCode });
    assertStatus(registered, 409);
    assert.deepEqual(registered.body, BOUND_PHONE_ERROR);
    assert.deepEqual(codeState(phoneCodeRow(canonicalPhone)), { ...phoneBefore, attempts: 1 }, '两个码都没消费');
    assert.deepEqual(codeState(qqCodeRow(qq)), qqBefore);
    assert.equal(sql.prepare('SELECT phone FROM User WHERE id = ?').get(ownerId).phone, canonicalPhone);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM User WHERE username = ?').get(username).n, 0);
});

testCase('/phone-code/verify：成功不消费、不延长期限，多次预检后同一组码仍可注册', async () => {
    const qq = whitelist(freshQQ());
    const qqCode = issueQQCode(qq);
    const smsInfo = issuePhoneCode(qq);
    const qqBefore = codeState(qqCodeRow(qq));
    const phoneBefore = codeState(phoneCodeRow(smsInfo.phone));

    let response = await usernameCheck('StepCodesName');
    assertStatus(response, 200);
    assert.deepEqual(codeState(qqCodeRow(qq)), qqBefore);
    assert.deepEqual(codeState(phoneCodeRow(smsInfo.phone)), phoneBefore);

    for (let i = 0; i < 3; i += 1) {
        response = await verifyPhone({
            qq, verificationCode: qqCode, countryCode: '86', phone: smsInfo.phone, phoneCode: smsInfo.code
        });
        assertStatus(response, 200, `第 ${i + 1} 次预检`);
        assert.deepEqual(response.body, { ok: true });
        assertNoStore(response);
        assert.deepEqual(codeState(qqCodeRow(qq)), qqBefore, '预检不消费、不改 QQ 码');
        assert.deepEqual(codeState(phoneCodeRow(smsInfo.phone)), phoneBefore, '预检不消费、不改短信码');
    }

    response = await register({
        username: 'StepCodesName', qq, verificationCode: qqCode, countryCode: '86', phone: smsInfo.phone,
        phoneCode: smsInfo.code
    });
    assertStatus(response, 201);
    assert.equal(response.body.user.phone_masked, phoneVerification.maskPhone(smsInfo.phone));
    assert.equal(sql.prepare('SELECT phone FROM User WHERE username = ?').get('StepCodesName').phone, smsInfo.phone);
    assert.equal(qqCodeRow(qq).status, 'used');
    assert.equal(phoneCodeRow(smsInfo.phone).status, 'used');
    assert.equal(model.calls, 1, '预检结果被注册复用');
});

testCase('错短信码在 verify 和 register 合计 5 次后作废，之后正确码也失败', async () => {
    const qq = whitelist(freshQQ());
    const qqCode = issueQQCode(qq);
    const smsInfo = issuePhoneCode(qq);
    const wrong = wrongCode(smsInfo.code);
    const username = 'FiveAttemptsUser';

    let response = await verifyPhone({ qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: wrong });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /还可以再试 4 次/);

    response = await register({ username, qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: wrong });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /还可以再试 3 次/);

    response = await verifyPhone({ qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: wrong });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /还可以再试 2 次/);

    response = await register({ username, qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: wrong });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /还可以再试 1 次/);

    response = await verifyPhone({ qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: wrong });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /错误次数过多/);
    assert.equal(phoneCodeRow(smsInfo.phone).attempts, 5);

    response = await verifyPhone({ qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: smsInfo.code });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /错误次数过多/);

    response = await register({ username, qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: smsInfo.code });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /错误次数过多/);
    assert.equal(qqCodeRow(qq).status, 'sent', 'QQ 码没有因为短信码作废而消费');
    assert.equal(phoneCodeRow(smsInfo.phone).status, 'sent');
});

testCase('QQ 码错误不扣短信码错误次数', async () => {
    const qq = whitelist(freshQQ());
    const qqCode = issueQQCode(qq);
    const smsInfo = issuePhoneCode(qq);

    let response = await verifyPhone({
        qq, verificationCode: wrongCode(qqCode), phone: smsInfo.phone, phoneCode: smsInfo.code
    });
    assertStatus(response, 400);
    assertField(response, 'code');
    assert.equal(phoneCodeRow(smsInfo.phone).attempts, 0, 'QQ 码错误时短信码次数不变');
    assert.equal(qqCodeRow(qq).attempts, 1);

    response = await verifyPhone({ qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: smsInfo.code });
    assertStatus(response, 200);
    assert.deepEqual(response.body, { ok: true });
    assert.equal(phoneCodeRow(smsInfo.phone).attempts, 0);
    assert.equal(phoneCodeRow(smsInfo.phone).status, 'sent');
    assert.equal(qqCodeRow(qq).status, 'sent');
});

testCase('并发提交同一个错误短信码 10 次：最多计 5 次错误，之后正确码也不能猜', async () => {
    const qq = whitelist(freshQQ());
    const qqCode = issueQQCode(qq);
    const smsInfo = issuePhoneCode(qq);
    const wrong = wrongCode(smsInfo.code);
    const responses = await Promise.all(Array.from({ length: 10 }, () => verifyPhone({
        qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: wrong
    })));
    for (const response of responses) {
        assertStatus(response, 400);
        assertField(response, 'phoneCode');
    }
    assert.equal(phoneCodeRow(smsInfo.phone).attempts, 5, `实际计了 ${phoneCodeRow(smsInfo.phone).attempts} 次`);
    assert.equal(responses.filter((response) => /还可以再试/.test(response.body.error)).length, 4);
    assert.equal(responses.filter((response) => /错误次数过多/.test(response.body.error)).length, 6);

    let response = await verifyPhone({ qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: smsInfo.code });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /错误次数过多/);

    response = await register({
        username: 'ConcurrentWrongSms', qq, verificationCode: qqCode, phone: smsInfo.phone, phoneCode: smsInfo.code
    });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
    assert.match(response.body.error, /错误次数过多/);
    assert.equal(phoneCodeRow(smsInfo.phone).attempts, 5);
    assert.equal(qqCodeRow(qq).status, 'sent');
});

testCase('别的 QQ 申请的短信码用不了，且不影响原码', async () => {
    const qqA = whitelist(freshQQ());
    const codeA = issueQQCode(qqA);
    const sms = issuePhoneCode(qqA);
    const qqB = whitelist(freshQQ());
    const codeB = issueQQCode(qqB);

    let verified = await verifyPhone({
        qq: qqB, verificationCode: codeB, phone: sms.phone, phoneCode: sms.code
    });
    let registered = await register({
        username: freshName('OtherQQSms'), qq: qqB, verificationCode: codeB, phone: sms.phone, phoneCode: sms.code
    });
    assertSameFailure(verified, registered);
    assertStatus(verified, 400);
    assertField(verified, 'phoneCode');
    assert.match(verified.body.error, /过期或尚未获取/);
    assert.equal(phoneCodeRow(sms.phone).attempts, 0, '别人的短信码不计错误次数');
    assert.equal(qqCodeRow(qqB).attempts, 0);

    verified = await verifyPhone({ qq: qqA, verificationCode: codeA, phone: sms.phone, phoneCode: sms.code });
    assertStatus(verified, 200);
    assert.deepEqual(verified.body, { ok: true });
    assert.equal(phoneCodeRow(sms.phone).status, 'sent');
    assert.equal(qqCodeRow(qqA).status, 'sent');
});

testCase('群内验证换来的 QQ 码（challenge_id 有值）不查白名单，phone-code / verify / register 一致', async () => {
    const qq = freshQQ();
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get(qq).n, 0);
    const challengeCode = issueChallengeQQCode(qq);
    assert.ok(qqCodeRow(qq).challenge_id, '挑战码应有 challenge_id');

    const phone = freshPhone();
    let response = await requestSms({ qq, verificationCode: challengeCode, phone });
    assertStatus(response, 200, JSON.stringify(response.body));
    assertNoStore(response);
    const smsCode = lastSms().code;
    assert.equal(lastSms().phone, phoneVerification.normalizePhone(phone));

    for (let i = 0; i < 2; i += 1) {
        response = await verifyPhone({ qq, verificationCode: challengeCode, phone, phoneCode: smsCode });
        assertStatus(response, 200);
        assert.deepEqual(response.body, { ok: true });
    }

    response = await register({
        username: 'GroupChallengeStepUser', qq, verificationCode: challengeCode, phone, phoneCode: smsCode
    });
    assertStatus(response, 201, JSON.stringify(response.body));
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get(qq).n, 0);
    assert.equal(sql.prepare('SELECT qq FROM User WHERE username = ?').get('GroupChallengeStepUser').qq, qq);
    assert.equal(qqCodeRow(qq).status, 'used');
    assert.equal(phoneCodeRow(phoneVerification.normalizePhone(phone)).status, 'used');
});

testCase('NapCat 私信码仍查白名单，phone-code / verify / register 一致', async () => {
    const qq = freshQQ();
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get(qq).n, 0);
    const privateCode = issueQQCode(qq);
    const phone = freshPhone();
    const beforeSms = smsSent.length;

    let response = await requestSms({ qq, verificationCode: privateCode, phone });
    assertStatus(response, 400);
    assertField(response, 'qq');
    assert.match(response.body.error, /白名单/);
    assert.equal(smsSent.length, beforeSms);
    assert.equal(qqCodeRow(qq).attempts, 0);

    const verified = await verifyPhone({
        qq, verificationCode: privateCode, phone, phoneCode: '123456'
    });
    const registered = await register({
        username: freshName('PrivateCodeNoWhitelist'), qq, verificationCode: privateCode, phone, phoneCode: '123456'
    });
    assertSameFailure(verified, registered);
    assertStatus(verified, 400);
    assertField(verified, 'qq');
    assert.match(verified.body.error, /白名单/);
    assert.equal(qqCodeRow(qq).attempts, 0);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM User WHERE qq = ?").get(qq).n, 0);
});

testCase('旧客户端（不带手机号）仍可注册，手机号留空', async () => {
    const qq = whitelist(freshQQ());
    const code = issueQQCode(qq);
    const response = await register({
        username: 'OldClientResident', qq, verificationCode: code,
        client: { platform: 'android', app_version: '1.0.0' }
    });
    assertStatus(response, 201, JSON.stringify(response.body));
    assert.equal(response.body.user.phone_masked, null);
    assert.equal(sql.prepare('SELECT phone FROM User WHERE username = ?').get('OldClientResident').phone, null);
    assert.equal(qqCodeRow(qq).status, 'used');
});

testCase('注册密码 6–128 位、不 trim，且先于任何验证码检查', async () => {
    const qq = whitelist(freshQQ());
    const code = issueQQCode(qq);
    const badPhone = '123';
    const badPhoneCode = '12';

    let response = await register({
        username: 'ShortPassword', password: '12345', qq, verificationCode: code, phone: badPhone, phoneCode: badPhoneCode
    });
    assertStatus(response, 400);
    assertField(response, 'password');
    assert.match(response.body.error, /至少 6 位/);
    assert.equal(qqCodeRow(qq).attempts, 0, '密码太短时不核对任何验证码');
    assert.equal(model.calls, 0);

    response = await register({
        username: 'LongPassword', password: 'x'.repeat(129), qq, verificationCode: code, phone: badPhone, phoneCode: badPhoneCode
    });
    assertStatus(response, 400);
    assertField(response, 'password');
    assert.match(response.body.error, /不能超过 128 个字符/);
    assert.equal(qqCodeRow(qq).attempts, 0);
    assert.equal(model.calls, 0);

    response = await register({ username: 'SpacePassword', password: ' 12345', qq, verificationCode: code });
    assertStatus(response, 201, JSON.stringify(response.body));
    assert.equal(sql.prepare('SELECT password FROM User WHERE username = ?').get('SpacePassword').password, sha256(' 12345'));
    assert.equal(model.calls, 1);
    assert.equal(qqCodeRow(qq).status, 'used');

    const exactLogin = await call('POST', '/users/login', { body: { username: 'SpacePassword', password: ' 12345' } });
    assertStatus(exactLogin, 200);
    const trimmedLogin = await call('POST', '/users/login', { body: { username: 'SpacePassword', password: '12345' } });
    assertStatus(trimmedLogin, 401);

    const qq128 = whitelist(freshQQ());
    const code128 = issueQQCode(qq128);
    response = await register({ username: 'Exact128Password', password: 'y'.repeat(128), qq: qq128, verificationCode: code128 });
    assertStatus(response, 201, JSON.stringify(response.body));
});

testCase('/users/register：可归因失败都带 field', async () => {
    const whitelistedQQ = whitelist(freshQQ());
    insertUser({ username: 'RegisterFieldTaken' });

    let response = await register({
        username: 'bad♪', qq: whitelistedQQ, verificationCode: '123456'
    });
    assertStatus(response, 400);
    assertField(response, 'username', 'username_invalid');
    assert.equal(model.calls, 0);

    response = await register({
        username: 'registerfieldtaken', qq: whitelistedQQ, verificationCode: '123456'
    });
    assertStatus(response, 409);
    assertField(response, 'username', 'username_exists');
    assert.equal(model.calls, 0);

    const rejectedQQ = whitelist(freshQQ());
    const rejectedCode = issueQQCode(rejectedQQ);
    model.fallback = () => flag('insult', 0.99);
    response = await register({
        username: 'RegisterFieldRejected', qq: rejectedQQ, verificationCode: rejectedCode
    });
    assertStatus(response, 400);
    assertField(response, 'username', 'username_rejected');
    assert.equal(qqCodeRow(rejectedQQ).status, 'sent');
    assert.equal(model.calls, 1);

    response = await register({ username: 'RegisterFieldQQ', qq: 'abc', verificationCode: '123456' });
    assertStatus(response, 400);
    assertField(response, 'qq');

    response = await register({ username: 'RegisterFieldWhitelist', qq: freshQQ(), verificationCode: '123456' });
    assertStatus(response, 400);
    assertField(response, 'qq');
    assert.match(response.body.error, /白名单/);

    response = await register({
        username: 'RegisterFieldCode', qq: whitelist(freshQQ()), verificationCode: '12'
    });
    assertStatus(response, 400);
    assertField(response, 'code');

    const wrongQQ = whitelist(freshQQ());
    const wrongQQCode = issueQQCode(wrongQQ);
    response = await register({
        username: 'RegisterFieldWrongCode', qq: wrongQQ, verificationCode: wrongCode(wrongQQCode)
    });
    assertStatus(response, 400);
    assertField(response, 'code');
    assert.match(response.body.error, /^QQ验证码错误/);

    response = await register({
        username: 'RegisterFieldPhone', qq: whitelist(freshQQ()), verificationCode: '123456',
        phone: '123', phoneCode: '123456'
    });
    assertStatus(response, 400);
    assertField(response, 'phone');

    response = await register({
        username: 'RegisterFieldPhoneCode', qq: whitelist(freshQQ()), verificationCode: '123456',
        phone: freshPhone(), phoneCode: '12'
    });
    assertStatus(response, 400);
    assertField(response, 'phoneCode');
});

testCase('/users/password-reset：可归因失败都带 field，短密码不核对验证码', async () => {
    const qq = freshQQ();
    insertUser({ username: 'ResetFieldResident', qq });
    const code = issueResetCode(qq);

    let response = await passwordReset({ qq: 'abc', verificationCode: '123456', newPassword: 'new-secret' });
    assertStatus(response, 400);
    assertField(response, 'qq');

    response = await passwordReset({ qq, verificationCode: '12', newPassword: 'new-secret' });
    assertStatus(response, 400);
    assertField(response, 'code');

    response = await passwordReset({ qq, verificationCode: code, newPassword: '12345' });
    assertStatus(response, 400);
    assertField(response, 'password');
    assert.equal(qqCodeRow(qq, qqVerification.PURPOSES.resetPassword).attempts, 0);

    response = await passwordReset({ qq: '999998', verificationCode: '123456', newPassword: 'new-secret' });
    assertStatus(response, 404);
    assertField(response, 'qq');

    response = await passwordReset({ qq, verificationCode: wrongCode(code), newPassword: 'new-secret' });
    assertStatus(response, 400);
    assertField(response, 'code');
    assert.equal(qqCodeRow(qq, qqVerification.PURPOSES.resetPassword).attempts, 1);

    response = await passwordReset({ qq, verificationCode: code, newPassword: 'new-secret' });
    assertStatus(response, 200, JSON.stringify(response.body));
    assertNoStore(response);
    assert.equal(qqCodeRow(qq, qqVerification.PURPOSES.resetPassword).status, 'used');
});

// ---- 运行 ---------------------------------------------------------------------------
let server;
async function main() {
    init();
    setSessionStoreForTesting(createSessionStore(new FakeRedis()));
    sms.setSmsClientForTesting(fakeSms);

    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/users', usersRouter);
    server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    base = `http://127.0.0.1:${server.address().port}`;

    let passed = 0;
    let failed = 0;
    for (const entry of checks) {
        resetCase();
        try {
            await entry.run();
            passed += 1;
            console.log(`PASS ${entry.name}`);
        } catch (error) {
            failed += 1;
            console.log(`FAIL ${entry.name}: ${error.message}`);
            console.error(`\n[FAILED] ${entry.name}\n${error.stack}\n`);
        }
    }
    console.log(`\nregister steps tests: ${passed} passed, ${failed} failed.`);
    if (failed) process.exitCode = 1;
}

main().finally(async () => {
    sms.setSmsClientForTesting(null);
    if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    try { db.close(); } catch (error) { }
    fs.rmSync(tempDirectory, { recursive: true, force: true });
}).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
