'use strict';

// 群内反向验证（注册 / 找回密码）的接口验收用例。
//
// 只根据验收标准设计：POST /users/qq-challenge、GET /users/qq-challenge/:id、
// DELETE /users/qq-challenge/:id、/users/me/qq-bind-code、/users/me/qq-binding、
// 后台绑定接口，以及挑战码与现有 /users/phone-code、/users/register、
// /users/password-reset 的衔接。官方机器人用假网关事件驱动，不连接真实 QQ。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-qq-challenge-'));
const GROUP_ID = '30001';
const GROUP_OPENID = 'challenge-group-openid';
const GROUP_LABEL = '饭联验证群';
process.env.DB_FILE = path.join(tempDirectory, 'challenge.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
// 真实密钥要求 32 位以上；测试里固定，保证 JWT 与 HMAC 一致。
process.env.JWT_SECRET = 'qq-challenge-test-secret-key-0123456789abcdef';
process.env.NAME_MODERATION_ENABLED = 'false';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
process.env.REGISTRATION_PHONE_REQUIRED = 'false';
process.env.QQ_BOT_PUSH_TRANSPORT = 'napcat';
// 不需要 Redis：登录限流退回进程内计数，会话由 FakeRedis 承担。
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

// users 路由在模块加载时取 NapCat 客户端，假客户端必须在它之前装好。
const napcatClient = createNapCatFixture();
require.cache[require.resolve('../../modules/qqbot/runtime/index')] = {
    exports: { getQQBot: () => ({ client: napcatClient }) }
};

const { db, init } = require('../../infrastructure/database');
const { JWT_SECRET } = require('../../modules/accounts/services/jwtSecret');
const { setSessionStoreForTesting, sessionStore } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const { FakeRedis } = require('../helpers/fakeRedis');
const { setSmsClientForTesting } = require('../../infrastructure/aliyunSms');
const usersRouter = require('../../modules/accounts/routes/users');
const adminUsersRouter = require('../../modules/admin/routes/adminUsers');
const adminQQBotRouter = require('../../modules/admin/routes/adminQQBot');
const bindings = require('../../modules/qqbot/official/bindings');
const officialConfig = require('../../modules/qqbot/official/config');
const { startOfficialBot } = require('../../modules/qqbot/official');
const { createEvents } = require('../../modules/qqbot/official/events');
const botConfig = require('../../modules/qqbot/runtime/config');
const verification = require('../../modules/accounts/services/qqVerification');
const { requireAuth } = require('../../modules/accounts/middleware/auth');

const sql = db._raw;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const cases = [];
let clock = Date.now();
let sequence = 0;
let smsCounter = 0;
const smsSent = [];
let officialClient;
let official;
let server;

setSmsClientForTesting({
    configured: true,
    supports: () => true,
    async sendVerifyCode(message) {
        smsSent.push(message);
        return { bizId: `biz-${smsSent.length}`, requestId: `req-${smsSent.length}` };
    }
});

function check(name, run) {
    return { name, run };
}

function insertUser({ username, qq = null, adminLevel = null, password = 'old-secret' }) {
    const id = crypto.randomUUID();
    sql.prepare('INSERT INTO User (id, username, password, qq, admin_level) VALUES (?, ?, ?, ?, ?)')
        .run(id, username, sha256(password), qq, adminLevel);
    return { id, username, qq, admin_level: adminLevel, password };
}

async function tokenFor(user) {
    const sid = crypto.randomUUID();
    await sessionStore().createSession(user.id, { sid });
    return jwt.sign({ id: user.id, username: user.username, sid }, JWT_SECRET, {
        algorithm: 'HS256', expiresIn: '1h'
    });
}

let ipCounter = 0;
function freshIp() {
    const n = ipCounter++;
    return `198.18.${Math.floor(n / 250) % 256}.${(n % 250) + 1}`;
}

async function call(method, url, { body, token, pollToken, ip } = {}) {
    const headers = {
        'Content-Type': 'application/json',
        'X-Forwarded-For': ip || freshIp()
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (pollToken) headers['X-Poll-Token'] = pollToken;
    const response = await fetch(`${base}${url}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch (e) { parsed = { raw: text }; }
    return { status: response.status, headers: response.headers, body: parsed };
}

let base;

function sendGroupMessage(openid, content, { role = 'member', type = 'GROUP_AT_MESSAGE_CREATE', extra = {} } = {}) {
    return handle({
        t: type,
        d: {
            id: `challenge-msg-${++sequence}`,
            group_openid: GROUP_OPENID,
            content,
            author: { member_openid: openid, member_role: role, member_nickname: '验收住民' },
            ...extra
        }
    });
}

function lastSent() {
    return officialClient.sent[officialClient.sent.length - 1];
}

function lastText() {
    const sent = lastSent();
    return sent ? sent.content || sent.markdown?.content || '' : '';
}

function issue(qq, purpose = 'register', options = {}) {
    return call('POST', '/users/qq-challenge', { body: { qq, purpose }, ...options });
}

function poll(challenge, method = 'GET', pollToken = challenge.pollToken) {
    return call(method, `/users/qq-challenge/${challenge.challengeId || challenge.id}`, { pollToken });
}

function requireOk(response, status = 200) {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
}

function bindOpenid({ qq, openid, nickname = '绑定住民', adminId = null }) {
    const actor = { openid, groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname, via: 'command' };
    const { binding } = bindings.claimBinding(actor, qq);
    const approverId = adminId || insertUser({ username: `${nickname}-审批人`, adminLevel: 'YOUMU' }).id;
    bindings.decide({ id: binding.id, action: 'approve', actor: { via: 'web', userId: approverId } });
    return sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(binding.id);
}

function createVerifiedFixture({ qq, openid, username, adminLevel = null, userId = null }) {
    let user = userId ? { id: userId } : null;
    if (!user) user = insertUser({ username, qq, adminLevel });
    const binding = bindOpenid({ qq, openid, nickname: username });
    return { user, binding, openid };
}

const checks = [
    check('创建挑战参数校验：QQ 格式与 purpose', async () => {
        let response = await issue('012345');
        assert.equal(response.status, 400);
        assert.equal(response.body.code, 'qq_invalid');
        response = await issue('123456', 'other');
        assert.equal(response.status, 400);
        assert.equal(response.body.code, 'purpose_invalid');
        response = await issue('abc');
        assert.equal(response.status, 400);
        assert.equal(response.body.code, 'qq_invalid');
    }),

    check('注册挑战：返回 challengeId / pollToken / code / command / expiresIn / groupLabel，且不检查白名单', async () => {
        const qq = '470001';
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get(qq).n, 0);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM User WHERE qq = ?').get(qq).n, 0);
        const body = requireOk(await issue(qq));
        assert.equal(typeof body.challengeId, 'string');
        assert.ok(body.pollToken && body.pollToken.length >= 32);
        assert.match(body.code, /^\d{6}$/);
        assert.equal(body.command, `/验证 ${body.code}`);
        assert.equal(body.expiresIn, 600);
        assert.equal(body.groupLabel, GROUP_LABEL);
        const row = sql.prepare('SELECT * FROM QQChallenge WHERE id = ?').get(body.challengeId);
        assert.deepEqual([row.purpose, row.qq, row.status], ['register', qq, 'waiting']);
        assert.notEqual(row.code_hash, body.code, '只存哈希');
        assert.equal(row.poll_token_hash.length, 64);
        assert.ok(row.expires_at > new Date().toISOString());
        const waited = requireOk(await poll(body));
        assert.equal(waited.status, 'waiting');
        assert.ok(waited.expiresIn > 0 && waited.expiresIn <= 600);
        assert.equal(waited.verificationCode, undefined);
    }),

    check('官方机器人未连接 → 503 group_verify_unavailable', async () => {
        officialClient.connected = false;
        const response = await issue('470010');
        assert.equal(response.status, 503);
        assert.equal(response.body.code, 'group_verify_unavailable');
        officialClient.connected = true;
        assert.equal((await issue('470010')).status, 200);
    }),

    check('官方机器人未启用 → 503 group_verify_unavailable', async () => {
        officialConfig.setForTesting({ ...settings, enabled: false });
        const response = await issue('470011');
        assert.equal(response.status, 503);
        assert.equal(response.body.code, 'group_verify_unavailable');
        officialConfig.setForTesting(settings);
    }),

    check('没配验证群 → 503 group_verify_unavailable', async () => {
        officialConfig.setForTesting({ ...settings, verifyGroupIds: [] });
        const response = await issue('470012');
        assert.equal(response.status, 503);
        assert.equal(response.body.code, 'group_verify_unavailable');
        officialConfig.setForTesting(settings);
    }),

    check('注册时 QQ 已被住民使用 → qq_already_bound，且与白名单无关', async () => {
        const qq = '470020';
        insertUser({ username: '已绑定住民', qq });
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get(qq).n, 0);
        const response = await issue(qq);
        assert.equal(response.status, 400);
        assert.equal(response.body.code, 'qq_already_bound');
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM QQChallenge WHERE qq = ? AND purpose = 'register'").get(qq).n, 0);
    }),

    check('找回密码：QQ 没有住民 → 404 qq_not_bound；对应多个 → 409 qq_bound_to_many', async () => {
        let response = await issue('470030', 'reset_password');
        assert.equal(response.status, 404);
        assert.equal(response.body.code, 'qq_not_bound');
        sql.exec('DROP INDEX IF EXISTS idx_user_qq');
        const qq = '470031';
        insertUser({ username: '重复住民甲', qq });
        insertUser({ username: '重复住民乙', qq });
        response = await issue(qq, 'reset_password');
        assert.equal(response.status, 409);
        assert.equal(response.body.code, 'qq_bound_to_many');
    }),

    check('轮询：pollToken 错误 / 缺失 / 挑战不存在 → 404', async () => {
        const challenge = requireOk(await issue('470040'));
        for (const token of ['wrong-token', '']) {
            const response = await poll(challenge, 'GET', token);
            assert.equal(response.status, 404);
            assert.equal(response.body.code, 'challenge_not_found');
        }
        const noToken = await call('GET', `/users/qq-challenge/${challenge.challengeId}`);
        assert.equal(noToken.status, 404);
        assert.equal(noToken.body.code, 'challenge_not_found');
        const missing = await call('GET', '/users/qq-challenge/not-a-real-challenge', { pollToken: challenge.pollToken });
        assert.equal(missing.status, 404);
        assert.equal(missing.body.code, 'challenge_not_found');
        const del = await poll(challenge, 'DELETE', 'wrong-token');
        assert.equal(del.status, 404);
    }),

    check('同一 (QQ, purpose) 的新挑战作废旧的 waiting 挑战', async () => {
        const first = requireOk(await issue('470050'));
        const second = requireOk(await issue('470050'));
        assert.notEqual(first.challengeId, second.challengeId);
        assert.equal(requireOk(await poll(first)).status, 'cancelled');
        assert.equal(requireOk(await poll(second)).status, 'waiting');
        assert.equal(sql.prepare(`SELECT COUNT(*) AS n FROM QQChallenge WHERE qq = '470050' AND purpose = 'register' AND status = 'waiting'`).get().n, 1);
    }),

    check('两个并发创建请求：只会留下一个 waiting 挑战，另一个 cancelled', async () => {
        const [a, b] = await Promise.all([issue('470051'), issue('470051')]);
        assert.equal(a.status, 200);
        assert.equal(b.status, 200);
        const statuses = [requireOk(await poll(a.body)).status, requireOk(await poll(b.body)).status].sort();
        assert.deepEqual(statuses, ['cancelled', 'waiting']);
    }),

    check('DELETE 取消挑战，轮询返回 cancelled', async () => {
        const challenge = requireOk(await issue('470060'));
        const cancelled = requireOk(await poll(challenge, 'DELETE'));
        assert.equal(cancelled.status, 'cancelled');
        const after = requireOk(await poll(challenge));
        assert.equal(after.status, 'cancelled');
        assert.equal(after.expiresIn, 0);
        assert.equal((await poll(challenge, 'DELETE')).body.status, 'cancelled');
    }),

    check('未绑定发码人：/验证 回复先绑定且挑战保持 waiting；/绑定 QQ号 经管理员 /通过 后再发 /验证 → verified，白名单与注册衔接', async () => {
        const qq = '471001';
        const openid = 'applicant-471001';
        const challenge = requireOk(await issue(qq));
        await sendGroupMessage(openid, challenge.command);
        assert.equal(lastText(), bindings.COPY.bindFirst);
        assert.equal(requireOk(await poll(challenge)).status, 'waiting');
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM QQBotBinding WHERE openid = ?").get(openid).n, 0, '/验证 不再直接生成核对申请');

        await sendGroupMessage(openid, `/绑定 ${qq}`);
        const pending = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = ? AND status = 'pending'").get(openid);
        assert.ok(pending, '生成待核对申请');
        assert.equal(pending.qq, qq);
        const card = officialClient.sent.findLast((item) => item.keyboard);
        assert.ok(card);
        assert.match(card.markdown.content, /QQ 绑定核对/);
        assert.deepEqual(card.keyboard.content.rows[0].buttons.map((button) => button.action.permission.type), [1, 1]);

        await sendGroupMessage('challenge-admin', `/通过 ${pending.id}`, { role: 'admin' });
        assert.match(lastText(), new RegExp(`已确认 #${pending.id}`));
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'verified');
        assert.ok(sql.prepare('SELECT 1 FROM QQWhitelist WHERE qq = ?').get(qq));
        await sendGroupMessage(openid, challenge.command);
        assert.equal(lastText(), bindings.COPY.verified);
        const verified = requireOk(await poll(challenge));
        assert.equal(verified.status, 'verified');
        assert.match(verified.verificationCode, /^\d{6}$/);
        assert.ok(verified.expiresIn > 0 && verified.expiresIn <= 1800,
            `verified 有效期应不超过 30 分钟，实际 ${verified.expiresIn}`);
        assert.equal((await poll(challenge)).body.verificationCode, verified.verificationCode, '30 分钟内重复轮询返回当前有效码');

        const phone = '13900009001';
        const smsResponse = requireOk(await call('POST', '/users/phone-code', {
            body: { qq, verificationCode: verified.verificationCode, phone }
        }));
        assert.equal(smsResponse.success, true);
        const smsCode = smsSent[smsSent.length - 1].code;
        assert.match(smsCode, /^\d{6}$/);
        const registered = await call('POST', '/users/register', {
            body: { username: '群验证住民', password: 'group-secret', qq, verificationCode: verified.verificationCode, phone, phoneCode: smsCode }
        });
        assert.equal(registered.status, 201, JSON.stringify(registered.body));
        const user = sql.prepare('SELECT * FROM User WHERE qq = ?').get(qq);
        assert.equal(user.qq_openid, openid);
        assert.equal((await poll(challenge)).body.status, 'used');
        const me = requireOk(await call('GET', '/users/me', { token: registered.body.token }));
        assert.equal(me.user.qq_bot_bound, true);
        assert.deepEqual(requireOk(await call('GET', '/users/me/qq-binding', { token: registered.body.token })), {
            bound: true, pendingCode: false
        });
        await sendGroupMessage(openid, `/验证 ${verified.verificationCode}`);
        assert.equal(lastText(), bindings.COPY.invalidCode, '已消耗的挑战码不能再用');
    }),

    check('发码人已绑定且 QQ 一致 → 直接 verified；绑定别的 QQ → 拒绝（挑战保持 waiting）', async () => {
        const qq = '471010';
        const openid = 'bound-471010';
        bindOpenid({ qq, openid, nickname: '自助绑定住民' });
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM User WHERE qq = ?').get(qq).n, 0);
        const challenge = requireOk(await issue(qq));
        await sendGroupMessage(openid, challenge.command);
        const verified = requireOk(await poll(challenge));
        assert.equal(verified.status, 'verified');
        assert.match(verified.verificationCode, /^\d{6}$/);
        assert.equal(sql.prepare('SELECT binding_id FROM QQChallenge WHERE id = ?').get(challenge.challengeId).binding_id,
            sql.prepare("SELECT id FROM QQBotBinding WHERE openid = ? AND status = 'verified'").get(openid).id);

        const otherQq = '471011';
        bindOpenid({ qq: otherQq, openid: 'other-bound-471011', nickname: '另一个绑定住民' });
        const mismatchChallenge = requireOk(await issue('471012'));
        await sendGroupMessage('other-bound-471011', mismatchChallenge.command);
        assert.equal(lastText(), bindings.COPY.qqMismatch);
        assert.equal(requireOk(await poll(mismatchChallenge)).status, 'waiting');
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM QQBotBinding WHERE openid = 'other-bound-471011' AND status = 'pending'").get().n, 0);
    }),

    check('后台驳回 /绑定 申请 → 再发 /验证 仍要求先绑定，挑战保持 waiting 且不给验证码', async () => {
        const qq = '471020';
        const openid = 'rejected-challenge-openid';
        const challenge = requireOk(await issue(qq));
        await sendGroupMessage(openid, `/绑定 ${qq}`);
        const pending = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = ? AND status = 'pending'").get(openid);
        assert.ok(pending);
        const admin = insertUser({ username: '挑战驳回管理员', adminLevel: 'YOUMU' });
        const response = await call('POST', `/admin/qq-bot/bindings/${pending.id}/reject`, {
            token: await tokenFor(admin), body: { reason: 'QQ 号与申请人头像不符' }
        });
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.deepEqual(response.body, { status: 'rejected' });
        await sendGroupMessage(openid, challenge.command);
        assert.equal(lastText(), bindings.COPY.bindFirst);
        const polled = requireOk(await poll(challenge));
        assert.equal(polled.status, 'waiting');
        assert.equal(polled.verificationCode, undefined);
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'rejected');
        assert.equal(sql.prepare('SELECT reject_reason FROM QQBotBinding WHERE id = ?').get(pending.id).reject_reason, 'QQ 号与申请人头像不符');
    }),

    check('找回密码：只接受已绑定且 QQ 一致的发码人，挑战码可直接重设密码', async () => {
        const qq = '472001';
        const openid = 'reset-472001';
        const password = 'old-password';
        const user = insertUser({ username: '找回住民', qq, password });
        createVerifiedFixture({ qq, openid, username: '找回住民', userId: user.id });
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, openid);

        const challenge = requireOk(await issue(qq, 'reset_password'));
        assert.match(challenge.command, /^\/找回密码 \d{6}$/);
        await sendGroupMessage('stranger-472001', challenge.command);
        assert.equal(lastText(), bindings.COPY.resetUnbound);
        assert.equal(requireOk(await poll(challenge)).status, 'waiting');

        await sendGroupMessage(openid, challenge.command);
        assert.equal(lastText(), bindings.COPY.resetVerified);
        const verified = requireOk(await poll(challenge));
        assert.equal(verified.status, 'verified');
        assert.match(verified.verificationCode, /^\d{6}$/);
        const reset = await call('POST', '/users/password-reset', {
            body: { qq, verificationCode: verified.verificationCode, newPassword: 'brand-new-secret' }
        });
        assert.equal(reset.status, 200, JSON.stringify(reset.body));
        assert.equal((await poll(challenge)).body.status, 'used');
        assert.equal((await call('POST', '/users/login', { body: { username: '找回住民', password } })).status, 401);
        assert.equal((await call('POST', '/users/login', { body: { username: '找回住民', password: 'brand-new-secret' } })).status, 200);
    }),

    check('验证码用途与指令严格对应：/验证 只完成注册挑战，/找回密码 只完成找回挑战', async () => {
        const registerChallenge = requireOk(await issue('472010'));
        await sendGroupMessage('wrong-purpose-472010', `/找回密码 ${registerChallenge.code}`);
        assert.equal(lastText(), bindings.COPY.invalidCode);
        assert.equal(requireOk(await poll(registerChallenge)).status, 'waiting');

        const resetChallenge = requireOk(await issue('472001', 'reset_password'));
        await sendGroupMessage('reset-472001', `/验证 ${resetChallenge.code}`);
        assert.equal(lastText(), bindings.COPY.invalidCode);
        assert.equal(requireOk(await poll(resetChallenge)).status, 'waiting');
    }),

    check('verified 后验证码过期会换发新码，旧码随即失效', async () => {
        const qq = '473001';
        const openid = 'code-refresh-473001';
        const user = insertUser({ username: '换码住民', qq });
        createVerifiedFixture({ qq, openid, username: '换码住民', userId: user.id });
        const challenge = requireOk(await issue(qq, 'reset_password'));
        await sendGroupMessage(openid, challenge.command);
        const first = requireOk(await poll(challenge));
        assert.equal(first.status, 'verified');
        sql.prepare("UPDATE QQVerificationCode SET expires_at = '2000-01-01T00:00:00.000Z' WHERE challenge_id = ?")
            .run(challenge.challengeId);
        const second = requireOk(await poll(challenge));
        assert.equal(second.status, 'verified');
        assert.match(second.verificationCode, /^\d{6}$/);
        assert.notEqual(second.verificationCode, first.verificationCode);
        const old = await call('POST', '/users/password-reset', {
            body: { qq, verificationCode: first.verificationCode, newPassword: 'should-not-work' }
        });
        assert.equal(old.status, 400, '旧码不能再用于重设密码');
    }),

    check('verified 挑战 30 分钟后过期：轮询返回 expired 且不再给码', async () => {
        const qq = '473010';
        const openid = 'expire-473010';
        bindOpenid({ qq, openid, nickname: '过期住民' });
        const challenge = requireOk(await issue(qq));
        await sendGroupMessage(openid, challenge.command);
        assert.equal(requireOk(await poll(challenge)).status, 'verified');
        sql.prepare("UPDATE QQChallenge SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(challenge.challengeId);
        const expired = requireOk(await poll(challenge));
        assert.equal(expired.status, 'expired');
        assert.equal(expired.expiresIn, 0);
        assert.equal(expired.verificationCode, undefined);
    }),

    check('verified 挑战 DELETE 后为 cancelled', async () => {
        const qq = '473020';
        const openid = 'cancel-verified-473020';
        bindOpenid({ qq, openid, nickname: '取消住民' });
        const challenge = requireOk(await issue(qq));
        await sendGroupMessage(openid, challenge.command);
        assert.equal(requireOk(await poll(challenge)).status, 'verified');
        assert.equal(requireOk(await poll(challenge, 'DELETE')).status, 'cancelled');
        assert.equal(requireOk(await poll(challenge)).status, 'cancelled');
    }),

    check('/绑定 待核对申请 24 小时内通过都有效，超过 24 小时过期', async () => {
        const start = Date.now();
        const actor = { openid: 'late-474001', groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: '迟到住民', via: 'command' };
        bindings.claimBinding(actor, '474001', start);
        const admin = insertUser({ username: '迟到审批人', adminLevel: 'YOUMU' });
        const pending = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = 'late-474001' AND status = 'pending'").get();
        bindings.decide({ id: pending.id, action: 'approve', actor: { via: 'web', userId: admin.id }, now: start + 23 * 3600000 });
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'verified');

        const actor2 = { openid: 'late-474002', groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: '更迟住民', via: 'command' };
        bindings.claimBinding(actor2, '474002', start);
        const pending2 = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = 'late-474002' AND status = 'pending'").get();
        bindings.housekeeping(start + 24 * 3600000 + 1000);
        assert.throws(() => bindings.decide({
            id: pending2.id, action: 'approve', actor: { via: 'web', userId: admin.id }, now: start + 24 * 3600000 + 1000
        }), (error) => error.status === 409 && error.code === 'binding_inactive');
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending2.id).status, 'expired');
    }),

    check('每个 openid 每小时最多发错 5 次码，超过后正确码也不能再用', async () => {
        const qq = '475001';
        createVerifiedFixture({ qq, openid: 'miss-475001', username: '试错住民' });
        const challenge = requireOk(await issue(qq, 'reset_password'));
        for (let i = 0; i < bindings.LIMITS.misses; i++) {
            await sendGroupMessage('miss-475001', `/验证 ${String(i).padStart(6, '0')}`);
            assert.equal(lastText(), bindings.COPY.invalidCode);
        }
        await sendGroupMessage('miss-475001', challenge.command);
        assert.equal(lastText(), bindings.COPY.tooManyMisses);
        assert.equal(requireOk(await poll(challenge)).status, 'waiting');
    }),

    check('挑战接口按 QQ 限流 429 rate_limited，且不影响旧私信验证码接口额度', async () => {
        const qq = '476001';
        for (let i = 0; i < bindings.LIMITS.qq; i++) {
            assert.equal((await issue(qq)).status, 200);
        }
        const limited = await issue(qq);
        assert.equal(limited.status, 429);
        assert.equal(limited.body.code, 'rate_limited');

        sql.prepare('INSERT OR IGNORE INTO QQWhitelist (qq) VALUES (?)').run(qq);
        napcatClient.members[GROUP_ID].add(qq);
        const privateCode = await call('POST', '/users/verification-code', { body: { qq, purpose: 'register' } });
        assert.equal(privateCode.status, 200, '旧接口有自己的额度');
        assert.match(napcatClient.lastText(), /^【东方饭联地图】注册验证码：\d{6}\n/);
    }),

    check('旧的私信验证码额度用完后，挑战接口仍可创建', async () => {
        const qq = '476002';
        const start = Date.now() - 10 * 60 * 1000;
        for (let i = 0; i < verification.LIMITS.perQQ; i++) {
            const reservation = verification.reserveCode({
                qq, purpose: 'register', ip: `10.77.0.${i}`, now: new Date(start + i * 61000)
            });
            verification.markFailed(reservation.id);
        }
        assert.equal((await issue(qq)).status, 200);
    }),

    check('按 IP 限流：同一 IP 每小时最多创建 LIMITS.ip 个挑战', async () => {
        const ip = '203.0.113.200';
        for (let i = 0; i < bindings.LIMITS.ip; i++) {
            assert.equal((await issue(`4770${String(i).padStart(2, '0')}`, 'register', { ip })).status, 200);
        }
        const limited = await issue('477099', 'register', { ip });
        assert.equal(limited.status, 429);
        assert.equal(limited.body.code, 'rate_limited');
    }),

    check('网站绑定码：格式、过期时间、command、groupLabel，登录与 QQ 缺失校验', async () => {
        const user = insertUser({ username: '绑定码住民', qq: '478001' });
        const token = await tokenFor(user);
        assert.equal((await call('POST', '/users/me/qq-bind-code')).status, 401);
        assert.equal((await call('GET', '/users/me/qq-binding')).status, 401);
        const body = requireOk(await call('POST', '/users/me/qq-bind-code', { token }));
        assert.match(body.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
        assert.match(body.code, /[A-Z]/);
        assert.equal(body.command, `/绑定 ${body.code}`);
        assert.equal(body.expiresIn, 600);
        assert.equal(body.groupLabel, GROUP_LABEL);
        const row = sql.prepare("SELECT * FROM QQChallenge WHERE purpose = 'bind' AND user_id = ?").get(user.id);
        assert.deepEqual([row.qq, row.status], ['478001', 'waiting']);
        assert.deepEqual(requireOk(await call('GET', '/users/me/qq-binding', { token })), { bound: false, pendingCode: true });

        const noQq = insertUser({ username: '没有QQ的住民' });
        const missing = await call('POST', '/users/me/qq-bind-code', { token: await tokenFor(noQq) });
        assert.equal(missing.status, 400);
        assert.equal(missing.body.code, 'qq_missing');
    }),

    check('生成新的绑定码作废旧码，旧码发到群里无效', async () => {
        const user = insertUser({ username: '轮换绑定码住民', qq: '478010' });
        const token = await tokenFor(user);
        const old = requireOk(await call('POST', '/users/me/qq-bind-code', { token }));
        const fresh = requireOk(await call('POST', '/users/me/qq-bind-code', { token }));
        assert.notEqual(old.code, fresh.code);
        await sendGroupMessage('rotate-bind-openid', old.command);
        assert.equal(lastText(), bindings.COPY.invalidCode);
        await sendGroupMessage('rotate-bind-openid', fresh.command);
        assert.equal(lastText(), bindings.COPY.bindSuccess);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, 'rotate-bind-openid');
        assert.ok(sql.prepare('SELECT 1 FROM QQWhitelist WHERE qq = ?').get('478010'));
        assert.deepEqual(requireOk(await call('GET', '/users/me/qq-binding', { token })), { bound: true, pendingCode: false });
        assert.equal(requireOk(await call('GET', '/users/me', { token })).user.qq_bot_bound, true);
    }),

    check('绑定码字符集：6 位、只含允许字符、至少一个字母', async () => {
        const user = insertUser({ username: '绑定码字符集住民', qq: '478020' });
        const token = await tokenFor(user);
        for (let i = 0; i < 12; i++) {
            const { code } = requireOk(await call('POST', '/users/me/qq-bind-code', { token }));
            assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
            assert.match(code, /[A-Z]/);
            assert.doesNotMatch(code, /[IO01]/);
        }
    }),

    check('注册直接使用挑战码会写入 User.qq_openid；/users/me 返回 qq_bot_bound', async () => {
        const qq = '479001';
        const openid = 'register-openid-479001';
        bindOpenid({ qq, openid, nickname: '注册写openid' });
        const challenge = requireOk(await issue(qq));
        await sendGroupMessage(openid, challenge.command);
        const verified = requireOk(await poll(challenge));
        const registered = await call('POST', '/users/register', {
            body: { username: '注册写openid住民', password: 'secret-1', qq, verificationCode: verified.verificationCode }
        });
        assert.equal(registered.status, 201, JSON.stringify(registered.body));
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE qq = ?').get(qq).qq_openid, openid);
        const me = requireOk(await call('GET', '/users/me', { token: registered.body.token }));
        assert.equal(me.user.qq_bot_bound, true);
    }),

    check('群内验证注册不查白名单：配对自动绑定（不写白名单）的 QQ 可发短信并注册', async () => {
        const qq = '479101';
        const openid = 'auto-match-479101';
        const actor = { openid, groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: '配对住民', via: 'command' };
        assert.equal(bindings.bindByMatch(actor, qq).outcome, 'bound');
        const inWhitelist = () => sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get(qq).n;
        assert.equal(inWhitelist(), 0);
        const challenge = requireOk(await issue(qq));
        await sendGroupMessage(openid, challenge.command);
        assert.equal(lastText(), bindings.COPY.verified);
        const verified = requireOk(await poll(challenge));
        const phone = '13900009101';
        requireOk(await call('POST', '/users/phone-code', { body: { qq, verificationCode: verified.verificationCode, phone } }));
        const registered = await call('POST', '/users/register', {
            body: { username: '配对注册住民', password: 'secret-1', qq, verificationCode: verified.verificationCode,
                phone, phoneCode: smsSent[smsSent.length - 1].code }
        });
        assert.equal(registered.status, 201, JSON.stringify(registered.body));
        assert.equal(inWhitelist(), 0, '注册不补写白名单');
    }),

    check('NapCat 私信码仍查白名单：发码后移出白名单 → 发短信和注册都返回不在白名单', async () => {
        const qq = '479201';
        sql.prepare('INSERT OR IGNORE INTO QQWhitelist (qq) VALUES (?)').run(qq);
        napcatClient.members[GROUP_ID].add(qq);
        requireOk(await call('POST', '/users/verification-code', { body: { qq, purpose: 'register' } }));
        const code = /注册验证码：(\d{6})/.exec(napcatClient.lastText())[1];
        sql.prepare('DELETE FROM QQWhitelist WHERE qq = ?').run(qq);
        const sms = await call('POST', '/users/phone-code', { body: { qq, verificationCode: code, phone: '13900009201' } });
        assert.equal(sms.status, 400);
        assert.match(sms.body.error, /白名单/);
        const registered = await call('POST', '/users/register', {
            body: { username: '私信码住民', password: 'secret-1', qq, verificationCode: code }
        });
        assert.equal(registered.status, 400);
        assert.match(registered.body.error, /白名单/);
    }),

    check('后台读取绑定列表：未登录 401、无权限 403、筛选参数校验', async () => {
        const normal = insertUser({ username: '普通住民列表' });
        const komachi = insertUser({ username: 'KOMACHI列表', adminLevel: 'KOMACHI' });
        const youmu = insertUser({ username: 'YOUMU列表', adminLevel: 'YOUMU' });
        const [normalToken, komachiToken, youmuToken] = await Promise.all([tokenFor(normal), tokenFor(komachi), tokenFor(youmu)]);
        bindings.claimBinding({ openid: 'list-pending-openid', groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: '列表住民' }, '474001');
        assert.equal((await call('GET', '/admin/qq-bot/bindings')).status, 401);
        assert.equal((await call('GET', '/admin/qq-bot/bindings', { token: normalToken })).status, 403);
        assert.equal((await call('GET', '/admin/qq-bot/bindings', { token: komachiToken })).status, 403);
        const list = await call('GET', '/admin/qq-bot/bindings?status=pending&qq=474001', { token: youmuToken });
        assert.equal(list.status, 200);
        assert.ok(Array.isArray(list.body.bindings));
        assert.ok(list.body.bindings.every((row) => row.status === 'pending' && row.qq === '474001'));
        assert.equal((await call('GET', '/admin/qq-bot/bindings?status=wrong', { token: youmuToken })).status, 400);
        assert.equal((await call('GET', '/admin/qq-bot/bindings?qq=abc', { token: youmuToken })).status, 400);
    }),

    check('后台审批 / 驳回 / 解绑写审计，解绑清空 qq_openid，申请人与本人不能自审', async () => {
        const youmu = insertUser({ username: '后台审批人', adminLevel: 'YOUMU' });
        const youmuToken = await tokenFor(youmu);
        const applicant = insertUser({ username: '后台申请住民', qq: '480001' });
        const actor = { openid: 'admin-flow-openid', groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: '后台申请住民', via: 'command' };
        const { binding: pending } = bindings.claimBinding(actor, '480001');
        const approved = await call('POST', `/admin/qq-bot/bindings/${pending.id}/approve`, { token: youmuToken, body: {} });
        assert.deepEqual(approved.body, { status: 'verified' });
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(applicant.id).qq_openid, 'admin-flow-openid');
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'verified');
        assert.equal((await call('POST', `/admin/qq-bot/bindings/${pending.id}/approve`, { token: youmuToken, body: {} })).status, 409);
        const auditApprove = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'qq-binding-approve' AND target_user_id = ? ORDER BY id DESC").get(applicant.id);
        assert.ok(auditApprove);
        assert.equal(JSON.parse(auditApprove.details).binding_id, pending.id);

        const revoked = await call('POST', `/admin/qq-bot/bindings/${pending.id}/revoke`, { token: youmuToken, body: {} });
        assert.deepEqual(revoked.body, { status: 'revoked' });
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(applicant.id).qq_openid, null);
        assert.ok(sql.prepare("SELECT 1 FROM AdminAudit WHERE action = 'qq-binding-revoke'").get());

        const other = insertUser({ username: '被驳回住民', qq: '480002' });
        const { binding: rejectedBinding } = bindings.claimBinding({ ...actor, openid: 'reject-openid', nickname: '被驳回住民' }, '480002');
        const rejected = await call('POST', `/admin/qq-bot/bindings/${rejectedBinding.id}/reject`, {
            token: youmuToken, body: { reason: 'QQ 不一致' }
        });
        assert.deepEqual(rejected.body, { status: 'rejected' });
        const row = sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(rejectedBinding.id);
        assert.equal(row.status, 'rejected');
        assert.equal(row.reject_reason, 'QQ 不一致');
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(other.id).qq_openid, null);
        assert.ok(sql.prepare("SELECT 1 FROM AdminAudit WHERE action = 'qq-binding-reject'").get());

        const selfAdmin = insertUser({ username: '自审管理员', qq: '480003', adminLevel: 'YOUMU' });
        const selfToken = await tokenFor(selfAdmin);
        const { binding: selfBinding } = bindings.claimBinding({ ...actor, openid: 'self-openid', nickname: '自审管理员', groupId: GROUP_ID }, '480003');
        const selfReview = await call('POST', `/admin/qq-bot/bindings/${selfBinding.id}/approve`, { token: selfToken, body: {} });
        assert.equal(selfReview.status, 403);
        assert.equal(selfReview.body.code, 'self_review');
        assert.equal((await call('POST', '/admin/qq-bot/bindings/999999/approve', { token: youmuToken, body: {} })).status, 404);
        assert.equal((await call('POST', '/admin/qq-bot/bindings/zero/approve', { token: youmuToken, body: {} })).status, 400);
    }),

    check('/admin/users/set-qq 改绑 QQ 时同步 qq_openid', async () => {
        const superAdmin = insertUser({ username: 'Y级改绑管理员', adminLevel: 'YUYUKO' });
        const token = await tokenFor(superAdmin);
        const target = insertUser({ username: '被改绑住民', qq: '481001' });
        bindOpenid({ qq: '481002', openid: 'setqq-openid', nickname: '改绑目标绑定' });
        let response = await call('POST', '/admin/users/set-qq', { token, body: { userId: target.id, qq: '481002' } });
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(target.id).qq_openid, 'setqq-openid');
        response = await call('POST', '/admin/users/set-qq', { token, body: { userId: target.id, qq: '481003' } });
        assert.equal(response.status, 200);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(target.id).qq_openid, null);
    })
];

function createNapCatFixture() {
    return {
        connected: true,
        members: { [GROUP_ID]: new Set() },
        friends: new Set(),
        sent: [],
        async call(action, params) {
            if (!this.connected) throw Object.assign(new Error('offline'), { code: 'not_connected' });
            if (action === 'get_group_member_info') {
                const members = this.members[String(params.group_id)];
                if (members && members.has(String(params.user_id))) return { user_id: params.user_id, group_id: params.group_id };
                throw Object.assign(new Error('不是群成员'), { code: 'failed' });
            }
            if (action === 'get_friend_list') return [...this.friends].map((qq) => ({ user_id: Number(qq) }));
            if (action === 'send_private_msg') {
                this.sent.push(params);
                return { message_id: this.sent.length };
            }
            throw Object.assign(new Error(`unexpected ${action}`), { code: 'failed' });
        },
        lastText() {
            const last = this.sent[this.sent.length - 1];
            return last ? last.message[0].data.text : '';
        }
    };
}

let handle;
let settings;

async function main() {
    init();
    botConfig.setForTesting({
        enabled: true,
        selfId: '900001',
        commands: { enabled: true, privateEnabled: true, groupIds: [GROUP_ID] },
        whitelist: { mode: 'on', groupIds: [GROUP_ID], intervalMs: 3600000 },
        notify: { enabled: false, groupIds: [] }
    });
    setSessionStoreForTesting(createSessionStore(new FakeRedis()));

    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use('/users', usersRouter);
    app.use('/admin/users', requireAuth, adminUsersRouter);
    app.use('/admin/qq-bot', requireAuth, adminQQBotRouter);
    server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    base = `http://127.0.0.1:${server.address().port}`;

    settings = officialConfig.load({
        QQ_OFFICIAL_ENABLED: 'true',
        QQ_OFFICIAL_APP_ID: 'fixture-app',
        QQ_OFFICIAL_APP_SECRET: 'fixture-secret',
        QQ_OFFICIAL_GROUP_MAP: `${GROUP_ID}:${GROUP_OPENID}`,
        QQ_OFFICIAL_COMMAND_GROUP_IDS: GROUP_ID,
        QQ_BOT_SYNC_GROUP_IDS: GROUP_ID,
        QQ_OFFICIAL_VERIFY_GROUP_LABEL: GROUP_LABEL
    });
    officialConfig.setForTesting(settings);
    officialClient = Object.assign(new EventEmitter(), {
        connected: false,
        sent: [],
        acks: [],
        start() { this.connected = true; },
        stop() { this.connected = false; },
        async sendGroup(groupOpenid, payload) {
            this.sent.push({ groupOpenid, ...payload });
            return { id: `official-out-${this.sent.length}` };
        },
        async ack(id, code) {
            this.acks.push({ id, code });
        }
    });
    official = startOfficialBot({ settings, createClient: () => officialClient });
    handle = createEvents({
        client: officialClient,
        config: settings,
        logger: { info() { }, warn() { } },
        now: () => new Date(clock)
    });

    for (const entry of checks) {
        try {
            await entry.run();
            cases.push({ name: entry.name, ok: true });
            console.log(`PASS ${entry.name}`);
        } catch (error) {
            cases.push({ name: entry.name, ok: false, error });
            console.log(`FAIL ${entry.name}: ${error.message}`);
        }
    }

    const failed = cases.filter((item) => !item.ok);
    console.log(`\nQQ group challenge tests: ${cases.length - failed.length} passed, ${failed.length} failed.`);
    if (failed.length) {
        for (const item of failed) {
            console.error(`\n[FAILED] ${item.name}\n${item.error.stack}`);
        }
        process.exitCode = 1;
    }
}

main().finally(async () => {
    official?.stop();
    officialConfig.setForTesting(null);
    if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    try { db.close(); } catch (e) { }
    fs.rmSync(tempDirectory, { recursive: true, force: true });
}).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
