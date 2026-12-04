'use strict';

// QQ 官方机器人 / NapCat 同群消息配对与自动绑定的验收用例。
//
// 覆盖：开关解析、两边消息规范化、配对窗口与歧义、去重与重放、
// 富消息与匿名/机器人/私聊排除、验证码与两条文字证据门槛、冲突封禁、
// bindByMatch 的全部结果、observe 零写入、审计 / 白名单 / 隐私日志、
// overflow 与 stop，以及 createEvents 端到端和后台 auto=1 列表。
//
// 时钟一律使用 configure({ now }) 注入，只有窗口/汇总测试使用很短的
// 真实等待或调用测试中捕获的定时器回调，不真的等 5 秒。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-qq-match-'));
const GROUP_ID = '30001';
const GROUP2_ID = '30002';
const GROUP_OPENID = 'match-group-openid';
const GROUP2_OPENID = 'match-group2-openid';
const SELF_ID = '50001';
const DAY = 24 * 60 * 60 * 1000;

process.env.DB_FILE = path.join(tempDirectory, 'match.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.JWT_SECRET = 'qq-napcat-match-test-secret-key-0123456789abcdef';
process.env.NAME_MODERATION_ENABLED = 'false';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const { JWT_SECRET } = require('../../modules/accounts/services/jwtSecret');
const { setSessionStoreForTesting, sessionStore, requireAuth } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const { FakeRedis } = require('../helpers/fakeRedis');
const match = require('../../modules/qqbot/official/napcatMatch');
const bindings = require('../../modules/qqbot/official/bindings');
const officialConfig = require('../../modules/qqbot/official/config');
const { createEvents } = require('../../modules/qqbot/official/events');
const adminQQBotRouter = require('../../modules/admin/routes/adminQQBot');

const sql = db._raw;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const silentLogger = { info() { }, warn() { }, error() { } };
const cases = [];
let clock = Math.floor(Date.now() / 1000) * 1000;
let sequence = 0;
let server;
let base;
let activeWindowMs = 60;
let fakeIntervals = [];

function check(name, run) {
    return { name, run };
}

// ---------------------------------------------------------------- harness

function within(promise, ms, label = 'operation') {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function stopMatch() {
    const realClear = global.clearInterval;
    global.clearInterval = (handle) => {
        if (handle && typeof handle === 'object' && 'cleared' in handle) handle.cleared = true;
        else realClear(handle);
    };
    try {
        match.stop();
    } finally {
        global.clearInterval = realClear;
    }
}

function setMode(mode, {
    groups = [Number(GROUP_ID), Number(GROUP2_ID)],
    connected = true,
    bind = () => ({ outcome: 'bound' }),
    logger = silentLogger,
    windowMs = 60,
    defaultWindow = false
} = {}) {
    stopMatch();
    fakeIntervals = [];
    const realSet = global.setInterval;
    const realClear = global.clearInterval;
    global.setInterval = (fn, ms) => {
        const handle = { fn, ms, cleared: false, unref() { }, ref() { } };
        fakeIntervals.push(handle);
        return handle;
    };
    global.clearInterval = (handle) => {
        if (handle && typeof handle === 'object' && 'cleared' in handle) handle.cleared = true;
        else realClear(handle);
    };
    const settings = {
        mode,
        groupIds: groups,
        isNapcatConnected: typeof connected === 'function' ? connected : () => connected,
        bind,
        logger,
        now: () => clock
    };
    if (!defaultWindow) settings.windowMs = windowMs;
    try {
        match.configure(settings);
    } finally {
        global.setInterval = realSet;
        global.clearInterval = realClear;
    }
    activeWindowMs = defaultWindow ? 5000 : windowMs;
}

function summaryTick() {
    const interval = fakeIntervals.find((item) => item.ms === 10 * 60 * 1000 && !item.cleared);
    assert.ok(interval, '10 分钟汇总定时器没有注册');
    interval.fn();
}

function napcatEvent({
    text = '今晚吃鱼粥',
    at = false,
    extra = [],
    id = `napcat-${++sequence}`,
    qq = '450500001',
    groupId = GROUP_ID,
    eventTime = Math.floor(clock / 1000),
    messageType = 'group',
    subType = 'normal',
    anonymous = null
} = {}) {
    const message = [];
    if (at) message.push({ type: 'at', data: { qq: String(SELF_ID) } });
    message.push(...extra, { type: 'text', data: { text } });
    return {
        message_type: messageType,
        group_id: Number(groupId),
        user_id: Number(qq),
        message_id: id,
        time: eventTime,
        message,
        sub_type: subType,
        anonymous,
        sender: { user_id: Number(qq) }
    };
}

function officialEvent({
    content = '今晚吃鱼粥',
    type = 'GROUP_MESSAGE_CREATE',
    id = `official-${++sequence}`,
    openid = `openid-${++sequence}`,
    groupId = GROUP_ID,
    groupOpenid = GROUP_OPENID,
    receivedAt = clock,
    data = {},
    nickname = '配对住民'
} = {}) {
    return {
        type,
        data: {
            id,
            content,
            author: { member_openid: openid, member_nickname: nickname },
            ...data
        },
        groupId,
        groupOpenid,
        openid,
        nickname,
        receivedAt
    };
}

async function recordPair({ napcat = {}, official = {}, napcatFirst = false, timeoutMs } = {}) {
    const event = napcatEvent(napcat);
    const frame = officialEvent(official);
    let promise;
    if (napcatFirst) {
        match.recordNapcatGroupMessage(event, SELF_ID);
        promise = match.recordOfficialGroupMessage(frame);
    } else {
        promise = match.recordOfficialGroupMessage(frame);
        match.recordNapcatGroupMessage(event, SELF_ID);
    }
    return within(promise, timeoutMs ?? activeWindowMs + 800, 'recordPair');
}

async function pairCode(openid, qq, { code = '123456', napcatFirst = false } = {}) {
    const content = `/验证 ${code}`;
    const event = napcatEvent({ text: content, at: true, qq });
    const frame = officialEvent({
        type: 'GROUP_AT_MESSAGE_CREATE',
        content: `<@!bot-openid> ${content}`,
        openid
    });
    let promise;
    if (napcatFirst) {
        match.recordNapcatGroupMessage(event, SELF_ID);
        promise = match.recordOfficialGroupMessage(frame);
    } else {
        promise = match.recordOfficialGroupMessage(frame);
        match.recordNapcatGroupMessage(event, SELF_ID);
    }
    return within(promise, 700, 'pairCode');
}

function recordingLogger() {
    const entries = [];
    const push = (level) => (message, fields) => entries.push({ level, message, fields });
    return { entries, info: push('info'), warn: push('warn'), error: push('error') };
}

function insertUser({ username, qq = null, adminLevel = null, password = 'old-secret' }) {
    const id = crypto.randomUUID();
    sql.prepare('INSERT INTO User (id, username, password, qq, admin_level) VALUES (?, ?, ?, ?, ?)')
        .run(id, username, sha256(password), qq, adminLevel);
    return { id, username, qq, admin_level: adminLevel };
}

function actor(openid, nickname = '配对住民') {
    return { openid, groupId: GROUP_ID, groupOpenid: GROUP_OPENID, nickname, via: 'command' };
}

function autoAuditCount() {
    return sql.prepare("SELECT COUNT(*) AS n FROM AdminAudit WHERE action = 'qq-binding-auto'").get().n;
}

function bindingCount(where, ...args) {
    return sql.prepare(`SELECT COUNT(*) AS n FROM QQBotBinding WHERE ${where}`).get(...args).n;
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
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
    return { status: response.status, body: parsed };
}

function codeOf(content) {
    return match.normalizeOfficial('GROUP_MESSAGE_CREATE', { content }).isCode;
}

// ---------------------------------------------------------------- cases

const checks = [
    check('开关：默认 off，observe / on 生效，非法值当 off', () => {
        const env = { QQ_OFFICIAL_GROUP_MAP: `${GROUP_ID}:${GROUP_OPENID}` };
        assert.equal(officialConfig.load(env).napcatMatch, 'off');
        assert.equal(officialConfig.load({ ...env, QQ_OFFICIAL_NAPCAT_MATCH: 'off' }).napcatMatch, 'off');
        assert.equal(officialConfig.load({ ...env, QQ_OFFICIAL_NAPCAT_MATCH: 'observe' }).napcatMatch, 'observe');
        assert.equal(officialConfig.load({ ...env, QQ_OFFICIAL_NAPCAT_MATCH: 'on' }).napcatMatch, 'on');
        for (const invalid of ['ON', 'true', '1', 'yes', '观察', '']) {
            assert.equal(officialConfig.load({ ...env, QQ_OFFICIAL_NAPCAT_MATCH: invalid }).napcatMatch, 'off',
                `非法值 ${JSON.stringify(invalid)} 应当当作 off`);
        }
    }),

    check('off：官方消息立即返回 off，NapCat 与 configure 都不做事', async () => {
        setMode('off');
        assert.deepEqual(await match.recordOfficialGroupMessage(officialEvent()), { outcome: 'off' });
        assert.equal(await match.waitForMatch(Promise.resolve('off-passthrough')), 'off-passthrough');
        assert.doesNotThrow(() => match.recordNapcatGroupMessage(napcatEvent(), SELF_ID));
        setMode('bogus');
        assert.deepEqual(await match.recordOfficialGroupMessage(officialEvent()), { outcome: 'off' });
        assert.equal(fakeIntervals.length, 0);
    }),

    check('规范化：去 at / <@…>、反转义、合并空白、保留 / 指令', () => {
        assert.deepEqual(match.normalizeNapcat({
            message: [{ type: 'at', data: { qq: '1' } }, { type: 'text', data: { text: '  /验证   123456  ' } }]
        }), { eligible: true, text: '/验证 123456', hasMention: true, isCode: true });
        assert.deepEqual(match.normalizeNapcat({
            message: [{ type: 'text', data: { text: '<@!someone>  A &amp; B &lt; C &gt; D &quot;E&quot; &#39;F&#39;  ' } }]
        }), {
            eligible: true, text: 'A & B < C > D "E" \'F\'', hasMention: false, isCode: false
        });
        assert.equal(match.normalizeNapcat({ message: [{ type: 'text', data: { text: '/随机 鱼粥' } }] }).text, '/随机 鱼粥');
        assert.equal(match.normalizeNapcat({ message: [] }).eligible, false);
        assert.equal(match.normalizeNapcat({ message: [{ type: 'text', data: { text: 'a' } }] }).eligible, false);
        assert.equal(match.normalizeNapcat({ message: [{ type: 'text', data: { text: 'ab' } }] }).eligible, true);

        assert.deepEqual(match.normalizeOfficial('GROUP_AT_MESSAGE_CREATE', {
            content: '<@!bot-openid>  /验证   123456  ',
            msg_elements: [{ message_type: 0, content: 'x' }]
        }), { eligible: true, text: '/验证 123456', hasMention: true, isCode: true });
        const mentioned = match.normalizeOfficial('GROUP_MESSAGE_CREATE', { content: '<@!x> 晚上好' });
        assert.deepEqual(mentioned, { eligible: true, text: '晚上好', hasMention: true, isCode: false });
        assert.equal(match.normalizeOfficial('GROUP_MESSAGE_CREATE', { content: '/随机 鱼粥' }).text, '/随机 鱼粥');
        assert.equal(match.normalizeOfficial('GROUP_MESSAGE_CREATE', { content: 'a' }).eligible, false);

        for (const text of ['/验证 123456', '!验证 123456', '！验证 123456', '/找回密码 654321', '!找回密码 654321', '！找回密码 654321']) {
            assert.equal(codeOf(text), true, `${text} 应当是验证码指令`);
        }
        for (const text of ['/验证 12345', '/验证 1234567', '/验证 abcdef', '/随机 123456', '验证 123456']) {
            assert.equal(codeOf(text), false, `${text} 不是验证码指令`);
        }
    }),

    check('富消息 / 表情 / 回复 / 文件 / 卡片不参与配对', () => {
        for (const segment of [
            { type: 'image', data: { file: 'a.png' } },
            { type: 'face', data: { id: '1' } },
            { type: 'reply', data: { id: '1' } },
            { type: 'file', data: { file: 'a.txt' } },
            { type: 'json', data: { data: '{}' } }
        ]) {
            const result = match.normalizeNapcat({
                message: [segment, { type: 'text', data: { text: '今晚吃鱼粥' } }]
            });
            assert.equal(result.eligible, false, `${segment.type} 消息不应参与`);
        }
        for (const data of [
            { attachments: [{ url: 'https://example.test/a.png' }] },
            { message_reference: { message_id: 'm' } },
            { ark_data: { ark_type: 'map' } },
            { message_type: 3 },
            { msg_elements: [{ message_type: 1 }] }
        ]) {
            const result = match.normalizeOfficial('GROUP_MESSAGE_CREATE', { content: '今晚吃鱼粥', ...data });
            assert.equal(result.eligible, false, `${JSON.stringify(data)} 不应参与`);
        }
        assert.equal(match.normalizeOfficial('GROUP_MESSAGE_CREATE', {
            content: '今晚吃鱼粥', msg_elements: [{ message_type: 0, content: '今晚吃鱼粥' }]
        }).eligible, true);
    }),

    check('同群同文字同 hasMention，两边顺序任意都能配上', async () => {
        let bindCalls = 0;
        setMode('on', { windowMs: 80, bind: () => { bindCalls += 1; return { outcome: 'bound' }; } });
        const officialFirst = await recordPair({
            official: { content: '今晚吃鱼粥', openid: 'order-openid-a' },
            napcat: { text: '今晚吃鱼粥', qq: '450600001' }
        });
        assert.deepEqual(officialFirst, { outcome: 'paired', qq: '450600001' });
        assert.equal(bindCalls, 0, '单条普通文字还不够绑定');

        const napcatFirst = await recordPair({
            official: { content: '明天吃烧鹅', openid: 'order-openid-b' },
            napcat: { text: '明天吃烧鹅', qq: '450600002' },
            napcatFirst: true
        });
        assert.deepEqual(napcatFirst, { outcome: 'paired', qq: '450600002' });
        assert.equal(bindCalls, 0);
    }),

    check('窗口边界（默认 5000ms）：正好 5 秒配对，超过 5 秒不配', async () => {
        setMode('on', { defaultWindow: true });
        const exact = officialEvent({ content: '今晚吃鱼粥', openid: 'window-openid-a', receivedAt: clock - 5000 });
        let promise = match.recordOfficialGroupMessage(exact);
        match.recordNapcatGroupMessage(napcatEvent({ text: '今晚吃鱼粥', qq: '450610001' }), SELF_ID);
        assert.deepEqual(await within(promise, 700), { outcome: 'paired', qq: '450610001' });

        const late = officialEvent({ content: '明天吃烧鹅', openid: 'window-openid-b', receivedAt: clock - 5001 });
        promise = match.recordOfficialGroupMessage(late);
        match.recordNapcatGroupMessage(napcatEvent({ text: '明天吃烧鹅', qq: '450610002' }), SELF_ID);
        assert.deepEqual(await within(promise, 700), { outcome: 'unpaired' });
    }),

    check('不同群 / 文字不同 / hasMention 不同 / 私聊都不配', async () => {
        setMode('on', { windowMs: 60 });
        const differentGroup = await recordPair({
            official: { content: '今晚吃鱼粥', groupId: GROUP2_ID, groupOpenid: GROUP2_OPENID, openid: 'negative-group' },
            napcat: { text: '今晚吃鱼粥', qq: '450620001' }
        });
        assert.deepEqual(differentGroup, { outcome: 'unpaired' });

        setMode('on', { windowMs: 60 });
        const differentText = await recordPair({
            official: { content: '今晚吃鱼粥', openid: 'negative-text' },
            napcat: { text: '明天吃烧鹅', qq: '450620002' }
        });
        assert.deepEqual(differentText, { outcome: 'unpaired' });

        setMode('on', { windowMs: 60 });
        const differentMention = await recordPair({
            official: { type: 'GROUP_AT_MESSAGE_CREATE', content: '今晚吃鱼粥', openid: 'negative-mention' },
            napcat: { text: '今晚吃鱼粥', qq: '450620003' }
        });
        assert.deepEqual(differentMention, { outcome: 'unpaired' });

        setMode('on', { windowMs: 60 });
        const privateMessage = await recordPair({
            official: { content: '今晚吃鱼粥', openid: 'negative-private' },
            napcat: { text: '今晚吃鱼粥', qq: '450620004', messageType: 'private' }
        });
        assert.deepEqual(privateMessage, { outcome: 'unpaired' });
    }),

    check('官方消息排除：图片 / 引用 / 卡片 / 非文字段 / 机器人 / 私聊 / 太短 / 群未配置', async () => {
        setMode('on', { windowMs: 60 });
        const cases = [
            { data: { attachments: [{ url: 'https://example.test/a.png' }] } },
            { data: { message_reference: { message_id: 'm' } } },
            { data: { ark_data: { ark_type: 'map' } } },
            { data: { message_type: 3 } },
            { data: { msg_elements: [{ message_type: 1 }] } },
            { data: { author: { member_openid: 'bot-openid', bot: true } } },
            { openid: '' },
            { data: { id: undefined } },
            { content: 'a' },
            { groupId: '39999' }
        ];
        for (const item of cases) {
            const result = await match.recordOfficialGroupMessage(officialEvent(item));
            assert.equal(result.outcome, 'ineligible', JSON.stringify(item));
        }
    }),

    check('NapCat 排除：富消息 / 匿名 / 自己 / 私聊 / 群未配置 / 重放 / QQ 无效', async () => {
        setMode('on', { windowMs: 80 });
        const text = '今晚吃鱼粥';
        const rich = [
            [{ type: 'image', data: { file: 'a.png' } }],
            [{ type: 'face', data: { id: '1' } }],
            [{ type: 'reply', data: { id: '1' } }],
            [{ type: 'file', data: { file: 'a.txt' } }],
            [{ type: 'json', data: { data: '{}' } }]
        ];
        rich.forEach((extra, index) => {
            match.recordNapcatGroupMessage(napcatEvent({
                text, extra, id: `eligible-rich-${index}`, qq: '450630000'
            }), SELF_ID);
        });
        match.recordNapcatGroupMessage(napcatEvent({
            text, id: 'eligible-anonymous-1', qq: '450630001', subType: 'anonymous'
        }), SELF_ID);
        match.recordNapcatGroupMessage(napcatEvent({
            text, id: 'eligible-anonymous-2', qq: '450630002', anonymous: { id: 'x' }
        }), SELF_ID);
        match.recordNapcatGroupMessage(napcatEvent({
            text, id: 'eligible-self', qq: SELF_ID
        }), SELF_ID);
        match.recordNapcatGroupMessage(napcatEvent({
            text, id: 'eligible-private', qq: '450630003', messageType: 'private'
        }), SELF_ID);
        match.recordNapcatGroupMessage(napcatEvent({
            text, id: 'eligible-unknown-group', qq: '450630004', groupId: '39999'
        }), SELF_ID);
        match.recordNapcatGroupMessage(napcatEvent({
            text, id: 'eligible-replay', qq: '450630005', eventTime: Math.floor(clock / 1000) - 11
        }), SELF_ID);
        match.recordNapcatGroupMessage(napcatEvent({
            text, id: 'eligible-bad-qq', qq: '123'
        }), SELF_ID);

        // 不补发正常 NapCat 消息：若上面任何一条被错误记录，这条官方消息就会被配对。
        const result = await within(match.recordOfficialGroupMessage(officialEvent({
            content: text, openid: 'eligibility-napcat-openid'
        })), 900);
        assert.deepEqual(result, { outcome: 'unpaired' });

        setMode('on', { windowMs: 60 });
        const exactlyTenSecondsOld = Math.floor(clock / 1000) - 10;
        const allowed = await recordPair({
            official: { content: '明天吃烧鹅', openid: 'replay-openid' },
            napcat: { text: '明天吃烧鹅', qq: '450630007', eventTime: exactlyTenSecondsOld }
        });
        assert.deepEqual(allowed, { outcome: 'paired', qq: '450630007' });
    }),

    check('歧义：窗口内两条同文字 NapCat 或两条同文字官方消息', async () => {
        setMode('on', { windowMs: 100 });
        let promise = match.recordOfficialGroupMessage(officialEvent({ content: '今晚吃鱼粥', openid: 'ambiguous-napcat' }));
        match.recordNapcatGroupMessage(napcatEvent({ text: '今晚吃鱼粥', id: 'ambiguous-n1', qq: '450640001' }), SELF_ID);
        match.recordNapcatGroupMessage(napcatEvent({ text: '今晚吃鱼粥', id: 'ambiguous-n2', qq: '450640002' }), SELF_ID);
        assert.deepEqual(await within(promise, 900), { outcome: 'ambiguous' });

        setMode('on', { windowMs: 100 });
        const first = match.recordOfficialGroupMessage(officialEvent({
            content: '明天吃烧鹅', id: 'ambiguous-o1', openid: 'ambiguous-official-a'
        }));
        const second = match.recordOfficialGroupMessage(officialEvent({
            content: '明天吃烧鹅', id: 'ambiguous-o2', openid: 'ambiguous-official-b'
        }));
        match.recordNapcatGroupMessage(napcatEvent({ text: '明天吃烧鹅', id: 'ambiguous-n3', qq: '450640003' }), SELF_ID);
        const results = await within(Promise.all([first, second]), 900);
        assert.deepEqual(results.map((item) => item.outcome), ['ambiguous', 'ambiguous']);
    }),

    check('去重：同 NapCat message_id 只算一条；同官方 data.id 两种类型只算一条（hasMention 取或）', async () => {
        setMode('on', { windowMs: 80 });
        let promise = match.recordOfficialGroupMessage(officialEvent({ content: '今晚吃鱼粥', openid: 'dedupe-napcat' }));
        match.recordNapcatGroupMessage(napcatEvent({
            text: '今晚吃鱼粥', id: 'dedupe-napcat-id', qq: '450650001'
        }), SELF_ID);
        match.recordNapcatGroupMessage(napcatEvent({
            text: '今晚吃鱼粥', id: 'dedupe-napcat-id', qq: '450650002'
        }), SELF_ID);
        assert.deepEqual(await within(promise, 900), { outcome: 'paired', qq: '450650001' });

        setMode('on', { windowMs: 80 });
        const plain = match.recordOfficialGroupMessage(officialEvent({
            type: 'GROUP_MESSAGE_CREATE', content: '明天吃烧鹅', id: 'dedupe-official-id', openid: 'dedupe-official'
        }));
        const mentioned = match.recordOfficialGroupMessage(officialEvent({
            type: 'GROUP_AT_MESSAGE_CREATE', content: '明天吃烧鹅', id: 'dedupe-official-id', openid: 'dedupe-official'
        }));
        assert.equal(plain, mentioned, '同一个官方 data.id 应当复用同一条 promise');
        match.recordNapcatGroupMessage(napcatEvent({
            text: '明天吃烧鹅', at: true, id: 'dedupe-official-napcat', qq: '450650003'
        }), SELF_ID);
        assert.deepEqual(await within(plain, 900), { outcome: 'paired', qq: '450650003' });
    }),

    check('isCode：一条验证码证据就调用 bind，两边任意顺序都立即结算', async () => {
        const calls = [];
        setMode('on', {
            windowMs: 5000,
            bind: (actorArg, qq, now, options) => {
                calls.push({ actorArg, qq, now, options });
                return { outcome: 'bound' };
            }
        });
        let result = await pairCode('code-openid-a', '450660001');
        assert.deepEqual(result, { outcome: 'bound', qq: '450660001' });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].actorArg.openid, 'code-openid-a');
        assert.equal(calls[0].actorArg.groupId, GROUP_ID);
        assert.equal(calls[0].qq, '450660001');
        assert.equal(calls[0].now, clock);
        assert.deepEqual(calls[0].options, { observe: false });

        const napcatFirst = await pairCode('code-openid-b', '450660002', { code: '654321', napcatFirst: true });
        assert.deepEqual(napcatFirst, { outcome: 'bound', qq: '450660002' });
        assert.equal(calls.length, 2);
    }),

    check('绑定门槛：一条验证码；或两条不同且各 ≥4 字的文字证据', async () => {
        let binds = 0;
        setMode('on', { windowMs: 60, bind: () => { binds += 1; return { outcome: 'bound' }; } });

        const first = await recordPair({
            official: { content: '今晚吃鱼粥', openid: 'threshold-openid' },
            napcat: { text: '今晚吃鱼粥', qq: '450670001' }
        });
        assert.deepEqual(first, { outcome: 'paired', qq: '450670001' });
        // 间隔超过配对窗口，否则两条同文字官方消息本身就会构成 ambiguous。
        clock += 1000;
        const sameAgain = await recordPair({
            official: { content: '今晚吃鱼粥', openid: 'threshold-openid' },
            napcat: { text: '今晚吃鱼粥', qq: '450670001' }
        });
        assert.deepEqual(sameAgain, { outcome: 'paired', qq: '450670001' });
        assert.equal(binds, 0, '同一句话说两次不算两条证据');

        clock += 1000;
        const second = await recordPair({
            official: { content: '明天吃烧鹅', openid: 'threshold-openid' },
            napcat: { text: '明天吃烧鹅', qq: '450670001' }
        });
        assert.deepEqual(second, { outcome: 'bound', qq: '450670001' });
        assert.equal(binds, 1);

        setMode('on', { windowMs: 60, bind: () => { binds += 1; return { outcome: 'bound' }; } });
        for (const text of ['好的', '吃了', '行吧']) {
            const result = await recordPair({
                official: { content: text, openid: 'threshold-short-openid' },
                napcat: { text, qq: '450670002' }
            });
            assert.equal(result.outcome, 'paired', `${text} 太短，不应算证据`);
        }
        assert.equal(binds, 1, '不到 4 个字不算证据');

        setMode('on', { windowMs: 60, bind: () => { binds += 1; return { outcome: 'bound' }; } });
        assert.equal((await recordPair({
            official: { content: '今晚吃鱼', openid: 'threshold-four-openid' },
            napcat: { text: '今晚吃鱼', qq: '450670003' }
        })).outcome, 'paired');
        assert.equal((await recordPair({
            official: { content: '明天吃鹅', openid: 'threshold-four-openid' },
            napcat: { text: '明天吃鹅', qq: '450670003' }
        })).outcome, 'bound', '正好 4 个字应当算证据');
    }),

    check('证据 24 小时过期：过期后旧文字不再凑数', async () => {
        let binds = 0;
        setMode('on', { windowMs: 60, bind: () => { binds += 1; return { outcome: 'bound' }; } });
        assert.equal((await recordPair({
            official: { content: '今晚吃鱼粥', openid: 'evidence-expiry-openid' },
            napcat: { text: '今晚吃鱼粥', qq: '450680001' }
        })).outcome, 'paired');
        clock += DAY + 60 * 60 * 1000;
        assert.equal((await recordPair({
            official: { content: '明天吃烧鹅', openid: 'evidence-expiry-openid' },
            napcat: { text: '明天吃烧鹅', qq: '450680001' }
        })).outcome, 'paired', '24 小时后旧证据应过期，只剩一条');
        assert.equal(binds, 0);
        assert.equal((await recordPair({
            official: { content: '后天吃叉烧', openid: 'evidence-expiry-openid' },
            napcat: { text: '后天吃叉烧', qq: '450680001' }
        })).outcome, 'bound');
        assert.equal(binds, 1);
    }),

    check('冲突：同一 openid 配到两个 QQ 后不绑定，7 天内这几个身份不再自动绑定', async () => {
        let binds = 0;
        setMode('on', {
            windowMs: 5000,
            bind: () => { binds += 1; return { outcome: 'bound' }; }
        });
        assert.equal((await pairCode('conflict-openid-a', '450690001', { code: '111111' })).outcome, 'bound');
        assert.equal((await pairCode('conflict-openid-a', '450690002', { code: '222222' })).outcome, 'conflict');
        assert.equal((await pairCode('conflict-openid-a', '450690001', { code: '333333' })).outcome, 'conflict');
        // 另一个 openid 配被牵连的 QQ 也应被拒绝。
        assert.equal((await pairCode('conflict-openid-other', '450690002', { code: '555555' })).outcome, 'conflict');
        assert.equal(binds, 1, '冲突时不调用 bind');

        clock += 7 * DAY + 1000;
        assert.equal((await pairCode('conflict-openid-a', '450690001', { code: '444444' })).outcome, 'bound');
        assert.equal(binds, 2);
    }),

    check('冲突：同一个 QQ 配到两个 openid 后不绑定，7 天内双方都不再自动绑定', async () => {
        let binds = 0;
        setMode('on', {
            windowMs: 5000,
            bind: () => { binds += 1; return { outcome: 'bound' }; }
        });
        assert.equal((await pairCode('qq-conflict-a', '450691001', { code: '111111' })).outcome, 'bound');
        assert.equal((await pairCode('qq-conflict-b', '450691001', { code: '222222' })).outcome, 'conflict');
        assert.equal((await pairCode('qq-conflict-b', '450691001', { code: '333333' })).outcome, 'conflict');
        // 最初绑定成功的那个 openid 也同样被这次冲突封禁。
        assert.equal((await pairCode('qq-conflict-a', '450691001', { code: '555555' })).outcome, 'conflict');
        assert.equal(binds, 1);

        clock += 7 * DAY + 1000;
        assert.equal((await pairCode('qq-conflict-b', '450691001', { code: '444444' })).outcome, 'bound');
        assert.equal(binds, 2);
    }),

    check('日志隐私：无正文 / 完整 QQ / 完整 openid；结果不变不重复写；agree/disagree 进 10 分钟汇总', async () => {
        const logger = recordingLogger();
        let bindOutcome = 'bound';
        setMode('on', {
            windowMs: 5000,
            logger,
            bind: () => ({ outcome: bindOutcome })
        });
        const openid = 'openid-log-privacy-abcdef';
        const qq = '451234567';
        const matchLogs = () => logger.entries.filter((entry) => entry.fields?.event === 'qqbot.official.match');
        const summaryLogs = () => logger.entries.filter((entry) => entry.fields?.event === 'qqbot.official.match_summary');

        assert.deepEqual(await pairCode(openid, qq), { outcome: 'bound', qq });
        assert.equal(matchLogs().length, 1);
        const serialized = JSON.stringify(logger.entries);
        assert.ok(!serialized.includes(openid), '日志不应出现完整 openid');
        assert.ok(!serialized.includes(qq), '日志不应出现完整 QQ 号');
        assert.ok(!serialized.includes('123456'), '日志不应出现消息正文/验证码');
        assert.ok(!serialized.includes('/验证'), '日志不应出现消息正文');

        // 每次间隔超过 5 秒配对窗口，避免同一验证码在缓冲内被当成两条候选。
        clock += 6000;
        bindOutcome = 'agree';
        assert.deepEqual(await pairCode(openid, qq), { outcome: 'agree', qq });
        assert.equal(matchLogs().length, 2, 'bound → agree 结果变化应当写一条');
        clock += 6000;
        assert.deepEqual(await pairCode(openid, qq), { outcome: 'agree', qq });
        assert.equal(matchLogs().length, 2, 'agree 结果不变不应重复写');

        clock += 6000;
        bindOutcome = 'disagree';
        assert.deepEqual(await pairCode(openid, qq), { outcome: 'disagree', qq });
        assert.equal(matchLogs().length, 3);

        summaryTick();
        const summaries = summaryLogs();
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0].fields.event, 'qqbot.official.match_summary');
        assert.equal(summaries[0].fields.mode, 'on');
        assert.equal(summaries[0].fields.agree, 2);
        assert.equal(summaries[0].fields.disagree, 1);
        summaryTick();
        assert.equal(summaryLogs().length, 1, '没有新计数时不重复写汇总');
    }),

    check('waitForMatch 最多等待 windowMs + 1000ms', async () => {
        setMode('on', { windowMs: 20 });
        const start = Date.now();
        const result = await match.waitForMatch(new Promise(() => { }));
        const elapsed = Date.now() - start;
        assert.equal(result, undefined);
        assert.ok(elapsed >= 1000, `至少应等满 1000ms，实际 ${elapsed}ms`);
        assert.ok(elapsed < 2000, `最多应等约 1020ms，实际 ${elapsed}ms`);
        assert.equal(await match.waitForMatch(Promise.resolve('ok')), 'ok');
    }),

    check('stop() 清掉定时器并结算等待中的官方消息', async () => {
        setMode('on', { windowMs: 5000 });
        assert.equal(fakeIntervals.length, 2);
        const pending = match.recordOfficialGroupMessage(officialEvent({ content: '等待停止配对' }));
        stopMatch();
        assert.deepEqual(await within(pending, 500), { outcome: 'stopped' });
        assert.ok(fakeIntervals.every((item) => item.cleared), 'cleanup / summary 定时器都应被清掉');
        assert.deepEqual(await match.recordOfficialGroupMessage(officialEvent()), { outcome: 'off' });
    }),

    check('每群缓冲最多 500 条、保留 30 秒，接近上限时结算为 overflow', async () => {
        setMode('on', { windowMs: 100 });
        for (let i = 0; i < 499; i++) {
            match.recordNapcatGroupMessage(napcatEvent({
                text: `缓冲消息${i}`, id: `overflow-${i}`, qq: '450700001'
            }), SELF_ID);
        }
        // 第 500 条官方消息仍会收下（499 + 1），但接近上限后的结算应为 overflow。
        assert.deepEqual(await within(match.recordOfficialGroupMessage(officialEvent({ content: '接近上限消息' })), 900),
            { outcome: 'overflow' });

        // 此时缓冲已满：新官方消息必须立即 overflow（60ms 内），而不是先收下再等 100ms 窗口。
        assert.deepEqual(await within(match.recordOfficialGroupMessage(officialEvent({ content: '缓冲消息溢出' })), 60),
            { outcome: 'overflow' });

        // 缓冲是按群隔离的：一个群满了不影响另一个群。
        const otherGroup = match.recordOfficialGroupMessage(officialEvent({
            content: '另一群消息', groupId: GROUP2_ID, groupOpenid: GROUP2_OPENID, openid: 'overflow-group2-openid'
        }));
        match.recordNapcatGroupMessage(napcatEvent({
            text: '另一群消息', groupId: GROUP2_ID, qq: '450700002'
        }), SELF_ID);
        assert.deepEqual(await within(otherGroup, 900), { outcome: 'paired', qq: '450700002' });

        clock += 29000;
        assert.deepEqual(await within(match.recordOfficialGroupMessage(officialEvent({ content: '缓冲二十九秒' })), 60),
            { outcome: 'overflow' }, '30 秒内仍占着缓冲');

        clock += 2000;
        const afterPrune = match.recordOfficialGroupMessage(officialEvent({ content: '缓冲三十一秒' }));
        assert.deepEqual(await within(afterPrune, 900), { outcome: 'unpaired' }, '超过 30 秒后缓冲应清空');
    }),

    check('bindByMatch：新绑定写 User.qq_openid / AdminAudit，不写白名单；重复调用 agree，冲突 disagree', async () => {
        const user = insertUser({ username: '自动绑定住民', qq: '450800001' });
        const openid = 'bind-new-openid';
        const auditBefore = autoAuditCount();
        const result = bindings.bindByMatch(actor(openid), '450800001', clock);
        assert.equal(result.outcome, 'bound');
        assert.equal(result.binding.status, 'verified');
        assert.equal(result.binding.source, 'napcat_match');
        assert.equal(result.binding.openid, openid);
        assert.equal(result.binding.qq, '450800001');
        assert.equal(result.binding.group_id, GROUP_ID);
        assert.equal(result.binding.group_openid, GROUP_OPENID);
        assert.equal(result.binding.applicant_nickname, '配对住民');
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, openid);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get('450800001').n, 0);
        assert.equal(autoAuditCount(), auditBefore + 1);
        const audit = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'qq-binding-auto' ORDER BY id DESC LIMIT 1").get();
        assert.equal(audit.admin_id, null);
        assert.equal(audit.target_user_id, user.id);
        const details = JSON.parse(audit.details);
        assert.equal(details.binding_id, result.binding.id);
        assert.equal(details.outcome, 'bound');

        const again = bindings.bindByMatch(actor(openid), '450800001', clock);
        assert.equal(again.outcome, 'agree');
        assert.equal(again.binding.id, result.binding.id);
        assert.equal(autoAuditCount(), auditBefore + 1, 'agree 不写新审计');
        assert.equal(bindingCount('openid = ?', openid), 1);

        const other = insertUser({ username: '另一个QQ住民', qq: '450800002' });
        const disagree = bindings.bindByMatch(actor(openid), '450800002', clock);
        assert.equal(disagree.outcome, 'disagree');
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(other.id).qq_openid, null);
        assert.equal(autoAuditCount(), auditBefore + 1);
        assert.equal(bindingCount('qq = ?', '450800002'), 0);

        const qqTaken = bindings.bindByMatch(actor('bind-other-openid'), '450800001', clock);
        assert.equal(qqTaken.outcome, 'disagree');
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, openid);
        assert.equal(bindingCount('qq = ?', '450800001'), 1);
    }),

    check('bindByMatch：revoked（同 openid 或同 QQ）与 rejected 不再自动绑定', () => {
        const admin = insertUser({ username: '解绑管理员', adminLevel: 'YOUMU' });
        const user = insertUser({ username: '撤销绑定住民', qq: '450810001' });
        const bound = bindings.bindByMatch(actor('revoked-openid'), '450810001', clock);
        assert.equal(bound.outcome, 'bound');
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, 'revoked-openid');
        bindings.decide({
            id: bound.binding.id,
            action: 'revoke',
            actor: { via: 'web', userId: admin.id },
            now: clock
        });
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, null);
        assert.equal(bindings.bindByMatch(actor('revoked-openid'), '450810001', clock).outcome, 'skipped_revoked');
        assert.equal(bindings.bindByMatch(actor('revoked-other-openid'), '450810001', clock).outcome, 'skipped_revoked');
        assert.equal(bindingCount("status = 'verified' AND (openid = 'revoked-openid' OR qq = '450810001')"), 0);

        const pending = bindings.claimBinding(actor('rejected-openid'), '450810002', clock).binding;
        assert.ok(pending);
        bindings.decide({
            id: pending.id,
            action: 'reject',
            actor: { via: 'web', userId: admin.id },
            now: clock
        });
        const autoBefore = autoAuditCount();
        assert.equal(bindings.bindByMatch(actor('rejected-openid'), '450810002', clock).outcome, 'skipped_rejected');
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'rejected');
        assert.equal(autoAuditCount(), autoBefore);
    }),

    check('bindByMatch：pending QQ 不同 → pending_mismatch；相同 → approved_pending 并验证关联挑战', () => {
        const otherUser = insertUser({ username: '不匹配QQ住民', qq: '450820002' });
        const pending = bindings.claimBinding(actor('pending-openid'), '450820001', clock).binding;
        assert.ok(pending);
        const autoBefore = autoAuditCount();
        const mismatch = bindings.bindByMatch(actor('pending-openid'), '450820002', clock);
        assert.equal(mismatch.outcome, 'pending_mismatch');
        assert.equal(mismatch.binding, undefined);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(otherUser.id).qq_openid, null);
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(pending.id).status, 'pending');
        assert.equal(sql.prepare('SELECT decided_via FROM QQBotBinding WHERE id = ?').get(pending.id).decided_via, null);
        assert.equal(autoAuditCount(), autoBefore);

        const challenge = bindings.issueReverse({
            qq: '450820001', purpose: 'register', checkEligibility() { }, now: clock
        });
        sql.prepare('UPDATE QQBotBinding SET challenge_id = ? WHERE id = ?').run(challenge.challengeId, pending.id);
        const user = insertUser({ username: '自动通过住民', qq: '450820001' });
        const approved = bindings.bindByMatch(actor('pending-openid'), '450820001', clock);
        assert.equal(approved.outcome, 'approved_pending');
        assert.equal(approved.binding.id, pending.id);
        assert.equal(approved.binding.status, 'verified');
        assert.equal(approved.binding.source, 'review');
        assert.equal(approved.binding.decided_via, 'napcat_match');
        assert.ok(approved.binding.decided_at);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, 'pending-openid');
        const challengeRow = sql.prepare('SELECT * FROM QQChallenge WHERE id = ?').get(challenge.challengeId);
        assert.equal(challengeRow.status, 'verified');
        assert.equal(challengeRow.claimed_openid, 'pending-openid');
        assert.equal(challengeRow.binding_id, pending.id);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get('450820001').n, 0);
        assert.equal(autoAuditCount(), autoBefore + 1);
    }),

    check('observe：would_bind / would_approve_pending，四张表与 User 都不变', () => {
        const user = insertUser({ username: '观察住民', qq: '450830001' });
        const openid = 'observe-openid';
        const autoBefore = autoAuditCount();
        const bindingBefore = bindingCount('openid = ?', openid);
        const result = bindings.bindByMatch(actor(openid), '450830001', clock, { observe: true });
        assert.equal(result.outcome, 'would_bind');
        assert.equal(result.binding, undefined);
        assert.equal(bindingCount('openid = ?', openid), bindingBefore);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, null);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get('450830001').n, 0);
        assert.equal(autoAuditCount(), autoBefore);

        const pendingOpenid = 'observe-pending-openid';
        const pending = bindings.claimBinding(actor(pendingOpenid), '450830002', clock).binding;
        assert.ok(pending);
        const pendingBefore = sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(pending.id);
        const observed = bindings.bindByMatch(actor(pendingOpenid), '450830002', clock, { observe: true });
        assert.equal(observed.outcome, 'would_approve_pending');
        assert.deepEqual(sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(pending.id), pendingBefore);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get('450830002').n, 0);
        assert.equal(autoAuditCount(), autoBefore);
    }),

    check('observe 模式：配对结果为 would_bind / would_approve_pending，只写日志不写数据库', async () => {
        const logger = recordingLogger();
        const user = insertUser({ username: '观察模式日志住民', qq: '450870001' });
        const openid = 'observe-mode-openid';
        const autoBefore = autoAuditCount();
        setMode('observe', { windowMs: 5000, logger, bind: bindings.bindByMatch });
        const result = await pairCode(openid, '450870001', { code: '111111' });
        assert.deepEqual(result, { outcome: 'would_bind', qq: '450870001' });
        assert.equal(bindingCount('openid = ?', openid), 0);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, null);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get('450870001').n, 0);
        assert.equal(autoAuditCount(), autoBefore);
        const wouldBindLog = logger.entries.find((entry) => entry.fields?.event === 'qqbot.official.match');
        assert.ok(wouldBindLog, 'observe 也应当留下配对日志');
        assert.equal(wouldBindLog.fields.outcome, 'would_bind');
        assert.equal(wouldBindLog.fields.mode, 'observe');

        const pendingOpenid = 'observe-mode-pending-openid';
        const pending = bindings.claimBinding(actor(pendingOpenid), '450870002', clock).binding;
        assert.ok(pending);
        const pendingBefore = sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(pending.id);
        clock += 6000;
        const observed = await pairCode(pendingOpenid, '450870002', { code: '222222' });
        assert.deepEqual(observed, { outcome: 'would_approve_pending', qq: '450870002' });
        assert.deepEqual(sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(pending.id), pendingBefore);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get('450870002').n, 0);
        assert.equal(autoAuditCount(), autoBefore);
        const wouldApproveLog = logger.entries.filter((entry) => entry.fields?.event === 'qqbot.official.match').at(-1);
        assert.equal(wouldApproveLog.fields.outcome, 'would_approve_pending');
    }),

    check('User.qq_openid 只在该 QQ 正好对应 1 个用户时写入', () => {
        const zero = bindings.bindByMatch(actor('zero-user-openid'), '450840001', clock);
        assert.equal(zero.outcome, 'bound');
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM User WHERE qq = ?').get('450840001').n, 0);
        let audit = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'qq-binding-auto' ORDER BY id DESC LIMIT 1").get();
        assert.equal(audit.target_user_id, null);

        // User.qq 的普通唯一索引会阻止“同一个 QQ 对应两个用户”的真实脏数据；
        // 这里按既有 QQ 验收测试的做法先移除该索引，仍然使用临时数据库。
        sql.exec('DROP INDEX IF EXISTS idx_user_qq');
        const first = insertUser({ username: '重复QQ住民甲', qq: '450840002' });
        const second = insertUser({ username: '重复QQ住民乙', qq: '450840002' });
        const many = bindings.bindByMatch(actor('many-user-openid'), '450840002', clock);
        assert.equal(many.outcome, 'bound');
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(first.id).qq_openid, null);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(second.id).qq_openid, null);
        audit = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'qq-binding-auto' ORDER BY id DESC LIMIT 1").get();
        assert.equal(audit.target_user_id, null);
    }),

    check('后台 GET /admin/qq-bot/bindings?auto=1 只返回自动新建 / 自动通过，权限正确；解绑后不能自动绑回', async () => {
        const normal = insertUser({ username: '列表普通住民' });
        const komachi = insertUser({ username: '列表KOMACHI', adminLevel: 'KOMACHI' });
        const youmu = insertUser({ username: '列表YOUMU', adminLevel: 'YOUMU' });
        const [normalToken, komachiToken, youmuToken] = await Promise.all([
            tokenFor(normal), tokenFor(komachi), tokenFor(youmu)
        ]);

        assert.equal((await call('GET', '/admin/qq-bot/bindings?auto=1')).status, 401);
        assert.equal((await call('GET', '/admin/qq-bot/bindings?auto=1', { token: normalToken })).status, 403);
        assert.equal((await call('GET', '/admin/qq-bot/bindings?auto=1', { token: komachiToken })).status, 403);

        const autoCreated = bindings.bindByMatch(actor('admin-auto-created-openid'), '450850001', clock).binding;
        const pending = bindings.claimBinding(actor('admin-auto-approved-openid'), '450850002', clock).binding;
        const autoApproved = bindings.bindByMatch(actor('admin-auto-approved-openid'), '450850002', clock).binding;

        const manualPending = bindings.claimBinding(actor('admin-manual-openid'), '450850003', clock).binding;
        bindings.decide({
            id: manualPending.id, action: 'approve', actor: { via: 'web', userId: youmu.id }, now: clock
        });
        const selfUser = insertUser({ username: '后台自助绑定住民', qq: '450850004' });
        const selfCode = bindings.issueBindCode(selfUser.id, clock);
        const selfResult = bindings.claimBinding(actor('admin-self-openid'), selfCode.code, clock);
        assert.equal(selfResult.text, bindings.COPY.bindSuccess, JSON.stringify(selfResult));
        const selfBinding = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = 'admin-self-openid' AND status = 'verified'").get();
        assert.ok(selfBinding);

        const auto = await call('GET', '/admin/qq-bot/bindings?auto=1', { token: youmuToken });
        assert.equal(auto.status, 200, JSON.stringify(auto.body));
        const autoIds = auto.body.bindings.map((row) => row.id);
        assert.ok(autoIds.includes(autoCreated.id));
        assert.ok(autoIds.includes(autoApproved.id));
        assert.ok(!autoIds.includes(manualPending.id), '人工通过的不应出现在 auto=1');
        assert.ok(!autoIds.includes(selfBinding.id), '自助绑定的不应出现在 auto=1');
        assert.ok(auto.body.bindings.every((row) => row.source === 'napcat_match' || row.decided_via === 'napcat_match'));

        const all = await call('GET', '/admin/qq-bot/bindings', { token: youmuToken });
        assert.equal(all.status, 200);
        const allIds = all.body.bindings.map((row) => row.id);
        assert.ok(allIds.includes(manualPending.id));
        assert.ok(allIds.includes(selfBinding.id));

        const revoked = await call('POST', `/admin/qq-bot/bindings/${autoCreated.id}/revoke`, {
            token: youmuToken, body: {}
        });
        assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
        assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(autoCreated.id).status, 'revoked');
        const again = bindings.bindByMatch(actor('admin-auto-created-openid'), '450850001', clock);
        assert.equal(again.outcome, 'skipped_revoked');
        assert.equal(bindingCount("status = 'verified' AND openid = 'admin-auto-created-openid'"), 0);
        assert.equal(pending.qq, '450850002');
    }),

    check('端到端：官方 /验证 与 NapCat 同一码配对，第一次就回验证通过并写入自动绑定', async () => {
        setMode('on', { windowMs: 5000, bind: bindings.bindByMatch, connected: true });
        const config = officialConfig.load({
            QQ_OFFICIAL_GROUP_MAP: `${GROUP_ID}:${GROUP_OPENID},${GROUP2_ID}:${GROUP2_OPENID}`,
            QQ_OFFICIAL_COMMAND_GROUP_IDS: `${GROUP_ID},${GROUP2_ID}`,
            QQ_OFFICIAL_VERIFY_GROUP_IDS: GROUP_ID,
            QQ_OFFICIAL_NAPCAT_MATCH: 'on'
        });
        const sent = [];
        const client = Object.assign(new EventEmitter(), {
            connected: true,
            async sendGroup(groupOpenid, payload) {
                sent.push({ groupOpenid, ...payload });
                return { id: `match-out-${sent.length}` };
            },
            async recallGroup() { },
            async ack() { }
        });
        const handle = createEvents({ client, config, logger: silentLogger, now: () => new Date(clock) });

        const qq = '450860001';
        const openid = 'e2e-code-openid';
        const user = insertUser({ username: '端到端自动绑定住民', qq });
        const challenge = bindings.issueReverse({
            qq, purpose: 'register', checkEligibility() { }, now: clock
        });
        const auditBefore = autoAuditCount();
        const frame = {
            t: 'GROUP_AT_MESSAGE_CREATE',
            d: {
                id: 'e2e-code-message',
                group_openid: GROUP_OPENID,
                content: `<@!bot-openid> /验证 ${challenge.code}`,
                author: { member_openid: openid, member_role: 'member', member_nickname: '端到端住民' }
            }
        };
        const pending = handle(frame);
        match.recordNapcatGroupMessage(napcatEvent({
            text: `/验证 ${challenge.code}`, at: true, qq, id: 'e2e-code-napcat'
        }), SELF_ID);
        await within(pending, 1500, 'createEvents online');

        const contents = sent.map((item) => item.content).filter(Boolean);
        assert.equal(contents.at(-1), bindings.COPY.verified, JSON.stringify(contents));
        assert.ok(!contents.includes(bindings.COPY.bindFirst), '第一次就应当验证通过，不能提示先绑定');
        const binding = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = ? AND status = 'verified'").get(openid);
        assert.ok(binding);
        assert.equal(binding.source, 'napcat_match');
        assert.equal(binding.qq, qq);
        assert.equal(sql.prepare('SELECT qq_openid FROM User WHERE id = ?').get(user.id).qq_openid, openid);
        assert.equal(sql.prepare('SELECT status FROM QQChallenge WHERE id = ?').get(challenge.challengeId).status, 'verified');
        assert.equal(autoAuditCount(), auditBefore + 1);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM QQWhitelist WHERE qq = ?').get(qq).n, 0);
    }),

    check('端到端：NapCat 未连接时立即回「先绑定」，不等配对窗口', async () => {
        setMode('on', { windowMs: 5000, bind: bindings.bindByMatch, connected: false });
        const config = officialConfig.load({
            QQ_OFFICIAL_GROUP_MAP: `${GROUP_ID}:${GROUP_OPENID},${GROUP2_ID}:${GROUP2_OPENID}`,
            QQ_OFFICIAL_COMMAND_GROUP_IDS: `${GROUP_ID},${GROUP2_ID}`,
            QQ_OFFICIAL_VERIFY_GROUP_IDS: GROUP_ID,
            QQ_OFFICIAL_NAPCAT_MATCH: 'on'
        });
        const sent = [];
        const client = Object.assign(new EventEmitter(), {
            connected: true,
            async sendGroup(groupOpenid, payload) {
                sent.push({ groupOpenid, ...payload });
                return { id: `offline-out-${sent.length}` };
            },
            async recallGroup() { },
            async ack() { }
        });
        const handle = createEvents({ client, config, logger: silentLogger, now: () => new Date(clock) });
        const qq = '450860002';
        const openid = 'e2e-offline-openid';
        const challenge = bindings.issueReverse({
            qq, purpose: 'register', checkEligibility() { }, now: clock
        });
        const started = Date.now();
        await within(handle({
            t: 'GROUP_AT_MESSAGE_CREATE',
            d: {
                id: 'e2e-offline-message',
                group_openid: GROUP_OPENID,
                content: `/验证 ${challenge.code}`,
                author: { member_openid: openid, member_role: 'member', member_nickname: '离线住民' }
            }
        }), 1500, 'createEvents offline');
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 1000, `NapCat 未连接应立即回复，实际 ${elapsed}ms`);
        const contents = sent.map((item) => item.content).filter(Boolean);
        assert.equal(contents.at(-1), bindings.COPY.bindFirst);
        assert.equal(bindingCount('openid = ?', openid), 0);
        assert.equal(sql.prepare('SELECT status FROM QQChallenge WHERE id = ?').get(challenge.challengeId).status, 'waiting');
    }),

    check('端到端：开关 off 时保持原有行为（先绑定，不自动配对）', async () => {
        setMode('off');
        const config = officialConfig.load({
            QQ_OFFICIAL_GROUP_MAP: `${GROUP_ID}:${GROUP_OPENID},${GROUP2_ID}:${GROUP2_OPENID}`,
            QQ_OFFICIAL_COMMAND_GROUP_IDS: `${GROUP_ID},${GROUP2_ID}`,
            QQ_OFFICIAL_VERIFY_GROUP_IDS: GROUP_ID,
            QQ_OFFICIAL_NAPCAT_MATCH: 'off'
        });
        const sent = [];
        const client = Object.assign(new EventEmitter(), {
            connected: true,
            async sendGroup(groupOpenid, payload) {
                sent.push({ groupOpenid, ...payload });
                return { id: `off-out-${sent.length}` };
            },
            async recallGroup() { },
            async ack() { }
        });
        const handle = createEvents({ client, config, logger: silentLogger, now: () => new Date(clock) });
        const qq = '450860003';
        const openid = 'e2e-switch-off-openid';
        const challenge = bindings.issueReverse({
            qq, purpose: 'register', checkEligibility() { }, now: clock
        });
        const started = Date.now();
        await within(handle({
            t: 'GROUP_AT_MESSAGE_CREATE',
            d: {
                id: 'e2e-switch-off-message',
                group_openid: GROUP_OPENID,
                content: `/验证 ${challenge.code}`,
                author: { member_openid: openid, member_role: 'member', member_nickname: '关闭开关住民' }
            }
        }), 1500, 'createEvents off');
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 1000, `off 时不应等待配对，实际 ${elapsed}ms`);
        const contents = sent.map((item) => item.content).filter(Boolean);
        assert.equal(contents.at(-1), bindings.COPY.bindFirst);
        assert.equal(bindingCount('openid = ?', openid), 0);
        assert.equal(sql.prepare('SELECT status FROM QQChallenge WHERE id = ?').get(challenge.challengeId).status, 'waiting');
    })
];

// ---------------------------------------------------------------- runner

async function main() {
    init();
    setSessionStoreForTesting(createSessionStore(new FakeRedis()));

    const app = express();
    app.use(express.json());
    app.use('/admin/qq-bot', requireAuth, adminQQBotRouter);
    server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    base = `http://127.0.0.1:${server.address().port}`;

    for (const entry of checks) {
        match.stop();
        clock = Math.floor(Date.now() / 1000) * 1000;
        try {
            await entry.run();
            cases.push({ name: entry.name, ok: true });
            console.log(`PASS ${entry.name}`);
        } catch (error) {
            cases.push({ name: entry.name, ok: false, error });
            console.log(`FAIL ${entry.name}: ${error.message}`);
        } finally {
            match.stop();
        }
    }

    const failed = cases.filter((item) => !item.ok);
    console.log(`\nQQ napcat match tests: ${cases.length - failed.length} passed, ${failed.length} failed.`);
    if (failed.length) {
        for (const item of failed) console.error(`\n[FAILED] ${item.name}\n${item.error.stack}`);
        process.exitCode = 1;
    }
}

main().finally(async () => {
    match.stop();
    if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    try { db.close(); } catch { }
    fs.rmSync(tempDirectory, { recursive: true, force: true });
}).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
