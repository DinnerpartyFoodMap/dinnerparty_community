'use strict';

// QQ 官方机器人的群绑定验收用例。
//
// 覆盖：/绑定 网站码 / QQ 号、核对卡与管理者按钮、/通过 / /驳回 的权限、
// 已绑定不可覆盖与后台解绑后重绑、待核对 24 小时窗口、未绑定成员的静默规则、
// 发错码 5 次上限，以及 manage_invites 后台的列表 / 审批 / 驳回 / 解绑与审计。
// 全部由假网关事件驱动，不连接真实 QQ。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-qq-binding-'));
const GROUP_ID = '30001';
const GROUP_OPENID = 'binding-group-openid';
const UNMAPPED_GROUP = 'unmapped-group-openid';
process.env.DB_FILE = path.join(tempDirectory, 'binding.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.JWT_SECRET = 'qq-binding-test-secret-key-0123456789abcdef';
process.env.NAME_MODERATION_ENABLED = 'false';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const { JWT_SECRET } = require('../../modules/accounts/services/jwtSecret');
const { setSessionStoreForTesting, sessionStore } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const { FakeRedis } = require('../helpers/fakeRedis');
const bindings = require('../../modules/qqbot/official/bindings');
const officialConfig = require('../../modules/qqbot/official/config');
const { createEvents } = require('../../modules/qqbot/official/events');
const adminQQBotRouter = require('../../modules/admin/routes/adminQQBot');
const adminUsersRouter = require('../../modules/admin/routes/adminUsers');
const { requireAuth } = require('../../modules/accounts/middleware/auth');

const sql = db._raw;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const cases = [];
let clock = Date.now();
let sequence = 0;
let server;
let base;
let officialClient;
let handle;
let settings;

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

async function call(method, url, { body, token } = {}) {
    const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.19.0.${(sequence++ % 200) + 1}` };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`${base}${url}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch (e) { parsed = { raw: text }; }
    return { status: response.status, body: parsed };
}

function send(openid, content, { role = 'member', type = 'GROUP_AT_MESSAGE_CREATE', extra = {}, group = GROUP_OPENID, id = null } = {}) {
    return handle({
        t: type,
        d: {
            id: id || `binding-msg-${++sequence}`,
            group_openid: group,
            content,
            author: { member_openid: openid, member_role: role, member_nickname: '验收住民' },
            ...extra
        }
    });
}

function click(action, openid, bindingId, eventId = `button-${++sequence}`) {
    return handle({
        t: 'INTERACTION_CREATE',
        id: eventId,
        d: {
            id: `click-${++sequence}`,
            group_openid: GROUP_OPENID,
            group_member_openid: openid,
            data: { resolved: { button_data: `bind:${action}:${bindingId}` } }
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

function sentCount() {
    return officialClient.sent.length;
}

function createPending(qq, openid, nickname = '申请人') {
    const actor = { openid, groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname, via: 'command' };
    const result = bindings.claimBinding(actor, qq);
    assert.ok(result.binding, JSON.stringify(result));
    return result.binding;
}

function createBoundUser({ username, qq, openid, adminLevel = null }) {
    const user = insertUser({ username, qq, adminLevel });
    const { command } = bindings.issueBindCode(user.id, clock);
    const result = bindings.claimBinding({
        openid, groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: username, via: 'command'
    }, command.replace(/^\/绑定 /, ''), clock);
    assert.equal(result.text, bindings.COPY.bindSuccess, JSON.stringify(result));
    return user;
}

function createVerifiedBinding(qq, openid, nickname = '绑定住民') {
    const actor = { openid, groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname, via: 'command' };
    const { binding } = bindings.claimBinding(actor, qq);
    const approver = insertUser({ username: `${nickname}-审批人`, adminLevel: 'YOUMU' });
    bindings.decide({ id: binding.id, action: 'approve', actor: { via: 'web', userId: approver.id }, now: clock });
    return sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(binding.id);
}

const checks = [
    check('/绑定 <QQ号>：生成待核对申请和只有管理者能点的两个按钮', async () => {
        const before = sentCount();
        await send('newbie-openid', '/绑定 490001');
        assert.equal(sentCount(), before + 1, '核对卡本身已经说明了等待管理员核对');
        const binding = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = 'newbie-openid' AND status = 'pending'").get();
        assert.ok(binding);
        assert.deepEqual([binding.qq, binding.source, binding.group_id], ['490001', 'review', GROUP_ID]);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get('490001').n, 0, '核对前不进白名单');
        const card = officialClient.sent.at(-1);
        assert.match(card.markdown.content, /QQ 绑定核对/);
        assert.equal(card.keyboard.content.rows[0].buttons.length, 2);
        assert.deepEqual(card.keyboard.content.rows[0].buttons.map((button) => button.action.permission.type), [1, 1]);
        assert.deepEqual(card.keyboard.content.rows[0].buttons.map((button) => button.render_data.label), ['确认绑定', '驳回']);
        assert.equal(sql.prepare('SELECT card_message_id FROM QQBotBinding WHERE id = ?').get(binding.id).card_message_id,
            `official-out-${officialClient.sent.length}`);
    }),

    check('同一条群消息重复投递只处理一次', async () => {
        const bindingBefore = sql.prepare('SELECT COUNT(*) AS n FROM QQBotBinding').get().n;
        const sentBefore = sentCount();
        const frame = {
            t: 'GROUP_AT_MESSAGE_CREATE',
            d: {
                id: 'duplicate-binding-message',
                group_openid: GROUP_OPENID,
                content: '/绑定 490002',
                author: { member_openid: 'duplicate-openid', member_role: 'member', member_nickname: '重复住民' }
            }
        };
        await handle(frame);
        await handle(frame);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQBotBinding').get().n, bindingBefore + 1);
        assert.equal(sentCount(), sentBefore + 1, '第二次投递不再回复');
    }),

    check('/通过 / /驳回 只有群主、管理员或有 manage_invites 的绑定住民能用，申请人不能自审', async () => {
        const binding = createPending('490010', 'applicant-490010', '普通申请人');
        await send('ordinary-member', `/通过 ${binding.id}`);
        assert.equal(lastText(), bindings.COPY.forbidden);
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(binding.id).status, 'pending');

        await send('applicant-490010', `/通过 ${binding.id}`, { role: 'owner' });
        assert.equal(lastText(), bindings.COPY.selfReview);

        await send('group-owner', `/通过 ${binding.id}`, { role: 'owner' });
        assert.match(lastText(), new RegExp(`已确认 #${binding.id}`));
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(binding.id).status, 'verified');
        assert.ok(sql.prepare('SELECT 1 FROM QQWhitelist WHERE qq = ?').get('490010'));
        const audit = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'qq-binding-approve' ORDER BY id DESC LIMIT 1").get();
        assert.equal(JSON.parse(audit.details).decided_by_openid, 'group-owner');

        await send('group-owner', `/通过 ${binding.id}`, { role: 'owner' });
        assert.match(lastText(), /状态已变更/);

        const rejected = createPending('490011', 'applicant-490011', '被驳回申请人');
        await send('group-admin', `/驳回 ${rejected.id}`, { role: 'admin' });
        assert.match(lastText(), new RegExp(`已驳回 #${rejected.id}`));
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(rejected.id).status, 'rejected');
        assert.ok(sql.prepare("SELECT 1 FROM AdminAudit WHERE action = 'qq-binding-reject'").get());

        await send('group-admin', '/通过', { role: 'admin' });
        assert.equal(lastText(), '请填写申请编号，例如 /通过 27。');
        await send('group-admin', '/通过 #abc', { role: 'admin' });
        assert.equal(lastText(), '请填写申请编号，例如 /通过 27。');
    }),

    check('核对卡按钮：未记录角色时拒绝并回执，管理员按钮通过 / 驳回，申请人按钮被拒绝', async () => {
        const binding = createPending('490020', 'button-applicant', '按钮申请人');
        await click('approve', 'unknown-role-reviewer', binding.id);
        assert.equal(officialClient.acks.at(-1).code, 5);
        assert.equal(lastText(), bindings.COPY.forbidden);
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(binding.id).status, 'pending');

        await click('approve', 'button-applicant', binding.id);
        assert.equal(officialClient.acks.at(-1).code, 5);
        assert.equal(lastText(), bindings.COPY.forbidden);

        await send('button-reviewer', '/帮助', { role: 'admin' });
        const approveEvent = 'approve-button-event';
        await click('approve', 'button-reviewer', binding.id, approveEvent);
        assert.equal(officialClient.acks.at(-1).code, 0);
        assert.match(lastText(), new RegExp(`已确认 #${binding.id}`));
        assert.equal(lastSent().event_id, approveEvent);
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(binding.id).status, 'verified');

        const rejectBinding = createPending('490021', 'button-applicant-2', '按钮驳回申请人');
        await click('reject', 'button-reviewer', rejectBinding.id);
        assert.equal(officialClient.acks.at(-1).code, 0);
        assert.match(lastText(), new RegExp(`已驳回 #${rejectBinding.id}`));
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(rejectBinding.id).status, 'rejected');
    }),

    check('/绑定 <网站绑定码> 立即绑定：写 User.qq_openid、白名单，旧码作废', async () => {
        const user = insertUser({ username: '网站绑定码住民', qq: '490100' });
        const oldCode = bindings.issueBindCode(user.id, clock);
        const freshCode = bindings.issueBindCode(user.id, clock);
        assert.notEqual(oldCode.code, freshCode.code);
        await send('website-bind-openid', oldCode.command);
        assert.equal(lastText(), bindings.COPY.invalidCode);
        await send('website-bind-openid', freshCode.command);
        assert.equal(lastText(), bindings.COPY.bindSuccess);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, 'website-bind-openid');
        assert.ok(sql.prepare('SELECT 1 FROM QQWhitelist WHERE qq = ?').get('490100'));
        const statuses = sql.prepare("SELECT status FROM QQChallenge WHERE purpose = 'bind' AND user_id = ?").all(user.id).map((row) => row.status);
        assert.ok(statuses.includes('used'), JSON.stringify(statuses));
        assert.ok(statuses.includes('cancelled'), JSON.stringify(statuses));
        await send('website-bind-openid', freshCode.command);
        assert.equal(lastText(), bindings.COPY.invalidCode);
        await send('website-bind-openid', '/绑定');
        assert.equal(lastText(), '请发送 /绑定 你的QQ号，或发送 /绑定 网站绑定码。');
    }),

    check('已绑定的 openid 或 QQ 不能被群内任何方式覆盖', async () => {
        const owner = createBoundUser({ username: '已有绑定住民', qq: '490200', openid: 'verified-owner' });
        const other = createBoundUser({ username: '另一个QQ住民', qq: '490201', openid: 'other-owner' });
        const otherCode = bindings.issueBindCode(other.id, clock);
        await send('verified-owner', otherCode.command);
        assert.equal(lastText(), bindings.COPY.conflict);

        await send('some-other-openid', '/绑定 490200');
        assert.equal(lastText(), bindings.COPY.conflict);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(owner.id).qq_openid, 'verified-owner');

        const thirdCode = bindings.issueBindCode(other.id, clock);
        const third = bindings.claimBinding({
            openid: 'third-openid', groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: '第三方', via: 'command'
        }, thirdCode.code, clock);
        assert.equal(third.text, bindings.COPY.conflict);
        assert.equal(third.binding, undefined);
    }),

    check('已有 verified 绑定后，待核对申请即使被通过也返回冲突', async () => {
        const pending = createPending('490210', 'conflict-applicant', '待核对申请人');
        const user = insertUser({ username: '抢先绑定住民', qq: '490210' });
        const code = bindings.issueBindCode(user.id, clock);
        const result = bindings.claimBinding({
            openid: 'early-bird-openid', groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: '抢先绑定', via: 'command'
        }, code.code, clock);
        assert.equal(result.text, bindings.COPY.bindSuccess);
        const admin = insertUser({ username: '冲突审批人', adminLevel: 'YOUMU' });
        assert.throws(() => bindings.decide({
            id: pending.id, action: 'approve', actor: { via: 'web', userId: admin.id }, now: clock
        }), (error) => error.status === 409 && error.code === 'binding_conflict');
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'pending');
    }),

    check('后台解绑清空 qq_openid，之后群内可以重新绑定', async () => {
        const admin = insertUser({ username: '解绑管理员', adminLevel: 'YOUMU' });
        const adminToken = await tokenFor(admin);
        const user = insertUser({ username: '等待解绑住民', qq: '490300' });
        const { command } = bindings.issueBindCode(user.id, clock);
        await send('rebind-first-openid', command);
        assert.equal(lastText(), bindings.COPY.bindSuccess);
        const binding = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = 'rebind-first-openid' AND status = 'verified'").get();
        assert.ok(binding);

        const revoked = await call('POST', `/admin/qq-bot/bindings/${binding.id}/revoke`, { token: adminToken, body: {} });
        assert.equal(revoked.status, 200);
        assert.deepEqual(revoked.body, { status: 'revoked' });
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, null);
        assert.ok(sql.prepare("SELECT 1 FROM AdminAudit WHERE action = 'qq-binding-revoke'").get());

        const fresh = bindings.issueBindCode(user.id, clock);
        // 解绑后、重新绑定前先开一条核对申请；随后该 QQ 被网站码重新绑定，
        // 这条待核对申请再通过就会撞上已有的 verified 绑定。
        const applicant = createPending('490300', 'rebind-third-openid', '重新核对');
        await send('rebind-second-openid', fresh.command);
        assert.equal(lastText(), bindings.COPY.bindSuccess);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, 'rebind-second-openid');
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM QQBotBinding WHERE openid = 'rebind-third-openid' AND status = 'pending'").get().n, 1);
        const approved = await call('POST', `/admin/qq-bot/bindings/${applicant.id}/approve`, { token: adminToken, body: {} });
        assert.equal(approved.status, 409);
        assert.equal(approved.body.code, 'binding_conflict', '已有 verified 绑定时核对不能覆盖');
    }),

    check('已绑定且有 manage_invites 的住民可以 /通过，普通绑定住民不行', async () => {
        const manager = createBoundUser({ username: '评论管理员住民', qq: '490400', openid: 'manager-openid', adminLevel: 'YOUMU' });
        const normal = createBoundUser({ username: '普通绑定住民', qq: '490401', openid: 'normal-bound-openid' });
        const pending = createPending('490402', 'pending-490402', '待审批住民');
        await send('normal-bound-openid', `/通过 ${pending.id}`);
        assert.equal(lastText(), bindings.COPY.forbidden);
        await send('manager-openid', `/通过 ${pending.id}`);
        assert.match(lastText(), new RegExp(`已确认 #${pending.id}`));
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'verified');
        assert.equal(manager.qq, '490400');
        assert.equal(normal.qq, '490401');

        const unboundManager = insertUser({ username: '没绑定的管理员', adminLevel: 'YOUMU' });
        const pending2 = createPending('490403', 'pending-490403', '第二个待审批');
        await send('unbound-manager-openid', `/通过 ${pending2.id}`, { role: 'member' });
        assert.equal(lastText(), bindings.COPY.forbidden);
        assert.ok(unboundManager.id);
    }),

    check('未绑定成员：普通位置卡和引用保持静默，! / @ 才提示绑定', async () => {
        let before = sentCount();
        const location = {
            message_type: 3,
            ark_data: { ark_type: 'map', fields: { desc: '食堂', address: '广州' } }
        };
        await send('silent-unbound', '', { type: 'GROUP_MESSAGE_CREATE', extra: location });
        await send('silent-unbound', '这是回复给别人的', { type: 'GROUP_MESSAGE_CREATE', extra: { message_reference: { message_id: 'someone-else' } } });
        await send('silent-unbound', '普通聊天', { type: 'GROUP_MESSAGE_CREATE' });
        assert.equal(sentCount(), before, '未 @ 的位置卡、引用和普通聊天都不回复');

        await send('silent-unbound', '/帮助', { type: 'GROUP_MESSAGE_CREATE' });
        assert.match(lastText(), /获取绑定码/);
        await send('silent-unbound', '/帮助', { type: 'GROUP_MESSAGE_CREATE' });
        assert.match(lastText(), /获取绑定码/);
        await send('silent-unbound', '你好', { type: 'GROUP_AT_MESSAGE_CREATE' });
        assert.equal(lastText(), bindings.COPY.bindRequired);

        before = sentCount();
        await send('silent-unbound', '', { type: 'GROUP_MESSAGE_CREATE', extra: { ...location, mentions: [{ is_you: true }] } });
        assert.equal(lastText(), bindings.COPY.bindRequired, '@ 机器人位置卡会提示绑定');

        before = sentCount();
        await send('silent-unbound', '/帮助', { group: UNMAPPED_GROUP });
        assert.equal(sentCount(), before, '未配置的群不回复');
        assert.ok(sql.prepare('SELECT 1 FROM QQBotSeenGroup WHERE group_openid = ?').get(UNMAPPED_GROUP));
    }),

    check('每个 openid 每小时最多发错 5 次码', async () => {
        const user = createBoundUser({ username: '发错码住民', qq: '490500', openid: 'miss-openid' });
        const challenge = bindings.issueReverse({
            qq: user.qq, purpose: 'register', checkEligibility() { }, now: clock
        });
        // 这个 QQ 已有住民，注册挑战不能再发；用找回密码挑战测错误次数。
        assert.ok(challenge.command);
        const reset = bindings.issueReverse({ qq: user.qq, purpose: 'reset_password', checkEligibility() { }, now: clock });
        for (let i = 0; i < bindings.LIMITS.misses; i++) {
            await send('miss-openid', `/找回密码 ${String(100000 + i)}`);
            assert.equal(lastText(), bindings.COPY.invalidCode);
        }
        await send('miss-openid', reset.command);
        assert.equal(lastText(), bindings.COPY.tooManyMisses);
    }),

    check('待核对 24 小时：/绑定 申请 23 小时后仍可通过，超过 24 小时申请过期', async () => {
        const start = Date.now();
        const actor = { openid: 'late-binding-openid', groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname: '迟到绑定', via: 'command' };
        bindings.claimBinding(actor, '490600', start);
        const pending = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = 'late-binding-openid'").get();
        bindings.decide({ id: pending.id, action: 'approve', actor: { via: 'web', userId: null }, now: start + 23 * 3600000 });
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'verified');
        // A fresh registration challenge from the now-bound sender verifies at once.
        const registration = bindings.issueReverse({ qq: '490600', purpose: 'register', now: start + 23 * 3600000, checkEligibility() { } });
        bindings.claimReverse(actor, 'register', registration.code, start + 23 * 3600000);
        const verified = bindings.readReverse(registration.challengeId, registration.pollToken, start + 23 * 3600000);
        assert.equal(verified.status, 'verified');
        assert.match(verified.verificationCode, /^\d{6}$/);

        const actor2 = { ...actor, openid: 'late-binding-openid-2', nickname: '更迟绑定' };
        bindings.claimBinding(actor2, '490601', start);
        bindings.housekeeping(start + 24 * 3600000 + 1000);
        assert.equal(sql.prepare("SELECT status FROM QQBotBinding WHERE openid = 'late-binding-openid-2'").get().status, 'expired');
    }),

    check('后台绑定列表：筛选、非法参数、权限', async () => {
        const normal = insertUser({ username: '列表普通住民' });
        const komachi = insertUser({ username: '列表KOMACHI', adminLevel: 'KOMACHI' });
        const youmu = insertUser({ username: '列表YOUMU', adminLevel: 'YOUMU' });
        const [normalToken, komachiToken, youmuToken] = await Promise.all([tokenFor(normal), tokenFor(komachi), tokenFor(youmu)]);
        assert.equal((await call('GET', '/admin/qq-bot/bindings')).status, 401);
        assert.equal((await call('GET', '/admin/qq-bot/bindings', { token: normalToken })).status, 403);
        assert.equal((await call('GET', '/admin/qq-bot/bindings', { token: komachiToken })).status, 403);
        createPending('490404', 'list-pending-490404', '列表待审批');
        const list = await call('GET', '/admin/qq-bot/bindings?status=pending&qq=490404', { token: youmuToken });
        assert.equal(list.status, 200);
        assert.equal(list.body.bindings.length, 1, JSON.stringify(list.body));
        assert.ok(list.body.bindings.every((row) => row.status === 'pending' && row.qq === '490404'));
        assert.equal((await call('GET', '/admin/qq-bot/bindings?status=nope', { token: youmuToken })).status, 400);
        assert.equal((await call('GET', '/admin/qq-bot/bindings?qq=12ab', { token: youmuToken })).status, 400);
        assert.equal((await call('POST', '/admin/qq-bot/bindings/999999/approve', { token: youmuToken, body: {} })).status, 404);
        assert.equal((await call('POST', '/admin/qq-bot/bindings/zero/approve', { token: youmuToken, body: {} })).status, 400);
    }),

    check('后台审批 / 驳回 / 解绑写审计，并同步 User.qq_openid', async () => {
        const admin = insertUser({ username: '审计管理员', adminLevel: 'YOUMU' });
        const token = await tokenFor(admin);
        const user = insertUser({ username: '审计住民', qq: '490700' });
        const pending = createPending('490700', 'audit-openid', '审计申请人');
        const approved = await call('POST', `/admin/qq-bot/bindings/${pending.id}/approve`, { token, body: {} });
        assert.equal(approved.status, 200);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, 'audit-openid');
        assert.ok(sql.prepare("SELECT 1 FROM AdminAudit WHERE action = 'qq-binding-approve'").get());
        assert.equal((await call('POST', `/admin/qq-bot/bindings/${pending.id}/approve`, { token, body: {} })).status, 409);

        const pending2 = createPending('490701', 'audit-reject-openid', '审计驳回申请人');
        const rejected = await call('POST', `/admin/qq-bot/bindings/${pending2.id}/reject`, {
            token, body: { reason: 'QQ 与申请人头像不符' }
        });
        assert.equal(rejected.status, 200);
        const row = sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(pending2.id);
        assert.equal(row.status, 'rejected');
        assert.equal(row.reject_reason, 'QQ 与申请人头像不符');
        assert.ok(sql.prepare("SELECT 1 FROM AdminAudit WHERE action = 'qq-binding-reject'").get());

        const revoked = await call('POST', `/admin/qq-bot/bindings/${pending.id}/revoke`, { token, body: {} });
        assert.equal(revoked.status, 200);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, null);
        assert.ok(sql.prepare("SELECT 1 FROM AdminAudit WHERE action = 'qq-binding-revoke'").get());

        const selfAdmin = insertUser({ username: '后台自审管理员', qq: '490702', adminLevel: 'YOUMU' });
        const selfToken = await tokenFor(selfAdmin);
        const selfPending = createPending('490702', 'self-web-openid', '后台自审');
        const selfReview = await call('POST', `/admin/qq-bot/bindings/${selfPending.id}/approve`, { token: selfToken, body: {} });
        assert.equal(selfReview.status, 403);
        assert.equal(selfReview.body.code, 'self_review');
    }),

    check('/admin/users/set-qq 改绑 QQ 时同步或清空 qq_openid', async () => {
        const superAdmin = insertUser({ username: '改绑QQ管理员', adminLevel: 'YUYUKO' });
        const token = await tokenFor(superAdmin);
        const target = insertUser({ username: '改绑QQ目标', qq: '490800' });
        createVerifiedBinding('490801', 'setqq-web-openid', '目标QQ住民');
        let response = await call('POST', '/admin/users/set-qq', { token, body: { userId: target.id, qq: '490801' } });
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(target.id).qq_openid, 'setqq-web-openid');
        response = await call('POST', '/admin/users/set-qq', { token, body: { userId: target.id, qq: '490802' } });
        assert.equal(response.status, 200);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(target.id).qq_openid, null);
    })
];

async function main() {
    init();
    setSessionStoreForTesting(createSessionStore(new FakeRedis()));

    settings = officialConfig.load({
        QQ_OFFICIAL_ENABLED: 'true',
        QQ_OFFICIAL_APP_ID: 'fixture-app',
        QQ_OFFICIAL_APP_SECRET: 'fixture-secret',
        QQ_OFFICIAL_GROUP_MAP: `${GROUP_ID}:${GROUP_OPENID}`,
        QQ_OFFICIAL_COMMAND_GROUP_IDS: GROUP_ID,
        QQ_OFFICIAL_VERIFY_GROUP_IDS: GROUP_ID,
        QQ_OFFICIAL_VERIFY_GROUP_LABEL: '饭联验证群'
    });
    officialConfig.setForTesting(settings);
    officialClient = Object.assign(new EventEmitter(), {
        connected: true,
        sent: [],
        acks: [],
        async sendGroup(groupOpenid, payload) {
            this.sent.push({ groupOpenid, ...payload });
            return { id: `official-out-${this.sent.length}` };
        },
        async ack(id, code) {
            this.acks.push({ id, code });
        }
    });
    handle = createEvents({
        client: officialClient,
        config: settings,
        logger: { info() { }, warn() { } },
        now: () => new Date(clock)
    });

    const app = express();
    app.use(express.json());
    app.use('/admin/qq-bot', requireAuth, adminQQBotRouter);
    app.use('/admin/users', requireAuth, adminUsersRouter);
    server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    base = `http://127.0.0.1:${server.address().port}`;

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
    console.log(`\nQQ official binding tests: ${cases.length - failed.length} passed, ${failed.length} failed.`);
    if (failed.length) {
        for (const item of failed) console.error(`\n[FAILED] ${item.name}\n${item.error.stack}`);
        process.exitCode = 1;
    }
}

main().finally(async () => {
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
