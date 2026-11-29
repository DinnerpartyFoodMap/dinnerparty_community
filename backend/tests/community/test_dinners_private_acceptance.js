// 聚餐私密活动独立验收测试：只按需求验收，不复用 test_dinners.js 的实现细节。
// 覆盖：创建/可见性/QQ 群字段、列表与详情权限、分享 key（含 QQ 追加参数）、
// 无权路由的 404 优先级、加入退出、安排修改、分享页/OG 头与纯文本、日志打码、删除。
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dinner-private-acceptance-'));
process.env.DB_FILE = path.join(directory, 'acceptance.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';

const { db, init } = require('../../infrastructure/database');
const { setSessionStoreForTesting } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const { JWT_SECRET } = require('../../modules/accounts/services/jwtSecret');
const { sanitizeUrl } = require('../../http/middleware/requestLogger');
const { FakeRedis } = require('../helpers/fakeRedis');
const dinners = require('../../modules/community/routes/dinners');
const { normalizeQqGroup, normalizeQqGroupLink } = require('../../modules/community/services/qqGroup');
const qqLinkCases = require('../../modules/community/qqGroupLinkCases.json');

const INVALID_GROUP = 'QQ 群号应为 5–12 位数字';
const INVALID_LINK = '加群链接无效，请粘贴 QQ 群官网生成的链接';
const GROUP_REQUIRED = '填写加群链接时请同时填写 QQ 群号';
const NOT_FOUND = '聚餐活动不存在';
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const unique = (() => {
    let sequence = 0;
    return prefix => `${prefix}-${++sequence}-${randomUUID().slice(0, 6)}`;
})();

let server;
let call;
let organizer;
let member;
let outsider;
let moderator;
let banned;
let passed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        failures.push({ name, error });
        console.log(`  FAIL ${name}: ${error.message}`);
    }
}

function assertNotFound(result, label = '') {
    assert.equal(result.status, 404, `${label} 应返回 404，实际 ${result.status} ${JSON.stringify(result.data)}`);
    assert.deepEqual(result.data, { error: NOT_FOUND }, `${label} 的 404 文案`);
}

async function createDinner(token = organizer.token, body = {}, prefix = '/dinners') {
    const response = await call('POST', prefix, { token, body: { title: unique('聚餐'), ...body } });
    assert.equal(response.status, 201, `创建聚餐失败：${response.status} ${JSON.stringify(response.data)}`);
    return response.data;
}

function rawDinner({ title, visibility = 'public', shareKey = null, qqGroup = null, qqGroupLink = null,
    contactInfo = null, creatorId = organizer.id, description = null }) {
    return db._raw.prepare(`INSERT INTO DinnerEvent
        (title, description, contact_info, visibility, share_key, qq_group, qq_group_link, creator_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(title, description, contactInfo, visibility, shareKey, qqGroup, qqGroupLink, creatorId).lastInsertRowid;
}

function qqLink(key) {
    return `https://qm.qq.com/q/${key}`;
}

async function main() {
    init();
    const sessions = createSessionStore(new FakeRedis());
    setSessionStoreForTesting(sessions);

    const addUser = async (username, { adminLevel = null, isBanned = false } = {}) => {
        const id = randomUUID();
        db._raw.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(id, username, 'unused');
        if (adminLevel) db._raw.prepare('UPDATE User SET admin_level = ? WHERE id = ?').run(adminLevel, id);
        if (isBanned) db._raw.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(id);
        const { sid } = await sessions.createSession(id);
        return { id, username, token: jwt.sign({ id, sid }, JWT_SECRET, { algorithm: 'HS256' }) };
    };
    organizer = await addUser('验收发起人');
    member = await addUser('验收成员');
    outsider = await addUser('验收外人');
    moderator = await addUser('验收管理员', { adminLevel: 'KOMACHI' });
    banned = await addUser('验收封禁者', { isBanned: true });

    const app = express();
    app.use(express.json());
    app.use('/dinners', dinners);
    app.use('/api/dinners', dinners);
    server = await new Promise(resolve => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    call = async (method, pathname, { token, body, headers = {} } = {}) => {
        const requestHeaders = { ...headers };
        if (token) requestHeaders.Authorization = `Bearer ${token}`;
        if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
        const response = await fetch(`${origin}${pathname}`, {
            method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await response.text();
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        return { status: response.status, data, headers: response.headers };
    };

    console.log('QQ 群号 / 加群链接规则');

    await test('QQ 群号：5–12 位、首位非 0、去首尾空白、空值', () => {
        assert.deepEqual(normalizeQqGroup(' 12345 '), { value: '12345' });
        assert.deepEqual(normalizeQqGroup('\t123456789012\n'), { value: '123456789012' });
        assert.deepEqual(normalizeQqGroup(''), { value: null });
        assert.deepEqual(normalizeQqGroup('   '), { value: null });
        assert.deepEqual(normalizeQqGroup(null), { value: null });
        assert.deepEqual(normalizeQqGroup(undefined), { value: null });
        for (const input of ['1234', '1234567890123', '012345', '1234a', '12345 6', 12345, true, {}]) {
            assert.deepEqual(normalizeQqGroup(input), { error: INVALID_GROUP }, `非法群号 ${JSON.stringify(input)}`);
        }
    });

    await test('加群链接：共享样例清单全部合法/非法', () => {
        assert.ok(qqLinkCases.valid.length > 0 && qqLinkCases.invalid.length > 0);
        for (const { input, value } of qqLinkCases.valid) {
            assert.deepEqual(normalizeQqGroupLink(input), { value }, `合法样例：${input.slice(0, 100)}`);
        }
        for (const input of qqLinkCases.invalid) {
            assert.deepEqual(normalizeQqGroupLink(input), { error: INVALID_LINK }, `非法样例：${String(input).slice(0, 100)}`);
        }
    });

    await test('加群链接：href/文字提取、&amp; 还原、authKey 的 + / = 原样保留', () => {
        const raw = 'https://qm.qq.com/cgi-bin/qm/qr?k=AbCdEfGhIj&jump_from=webapi&authKey=Zm9v+K2Jhci8xMjM0NTY3ODkwYWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=';
        assert.deepEqual(normalizeQqGroupLink(raw), { value: raw });
        const escaped = raw.replace(/&/g, '&amp;');
        assert.deepEqual(normalizeQqGroupLink(escaped), { value: raw });
        assert.deepEqual(normalizeQqGroupLink(`<a HREF = '${escaped}'>加群</a>`), { value: raw });
        assert.deepEqual(normalizeQqGroupLink(`href="${raw}"`), { value: raw });
        assert.deepEqual(normalizeQqGroupLink(`邀请你加入： ${qqLink('Ab1Z')} 请打开`), { value: qqLink('Ab1Z') });
        assert.deepEqual(normalizeQqGroupLink('   '), { value: null });
        assert.deepEqual(normalizeQqGroupLink(null), { value: null });
        const tooLongLink = `${qqLink('Ab1Z')}?${'a'.repeat(500)}`;
        assert.deepEqual(normalizeQqGroupLink(tooLongLink), { error: INVALID_LINK });
        assert.deepEqual(normalizeQqGroupLink('x'.repeat(2001)), { error: INVALID_LINK });
    });

    await test('加群链接：主机、协议、userinfo、端口、#、路径参数边界', () => {
        const valid = [
            'https://qm.qq.com/q/Ab1Z',
            'https://QM.QQ.COM/q/Ab1Z',
            'https://qun.qq.com/universal-share/share?authKey=Fake+Key/Example==',
            'https://qm.qq.com/cgi-bin/qm/qr?k=AbCdEfGh',
            'https://qm.qq.com/cgi-bin/qm/qr?k=AbCdEfGh_-1234',
            'https://qun.qq.com/universal-share/share'
        ];
        for (const input of valid) assert.equal(normalizeQqGroupLink(input).value, input, `应合法：${input}`);
        const invalid = [
            'http://qm.qq.com/q/Ab1Z',
            'https://example.test/q/Ab1Z',
            'https://qm.qq.com.evil.test/q/Ab1Z',
            'https://evil.test/?next=https://qm.qq.com/q/Ab1Z',
            'javascript:alert(1)',
            'https://user@qm.qq.com/q/Ab1Z',
            'https://user:pass@qm.qq.com/q/Ab1Z',
            'https://qm.qq.com:444/q/Ab1Z',
            'https://qm.qq.com/q/Ab1Z#x',
            'https://qm.qq.com/q/Ab1Z#',
            'https://qm.qq.com/q/ABC',
            'https://qm.qq.com/q/AbC_1',
            'https://qm.qq.com/q/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            'https://qm.qq.com/cgi-bin/qm/qr',
            'https://qm.qq.com/cgi-bin/qm/qr?k=short',
            'https://qm.qq.com/cgi-bin/qm/qr?k=invalid%2Fkey',
            'https://qm.qq.com/cgi-bin/qm/qr?k=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            'https://qm.qq.com/other/path',
            'https://qun.qq.com/other'
        ];
        for (const input of invalid) assert.deepEqual(normalizeQqGroupLink(input), { error: INVALID_LINK }, `应非法：${input}`);
    });

    console.log('POST /dinners');

    await test('未登录创建返回 401', async () => {
        const response = await call('POST', '/dinners', { body: { title: unique('匿名聚餐') } });
        assert.equal(response.status, 401);
        assert.ok(response.data.error);
    });

    await test('缺省 visibility 为 public，不生成 share_key，contact_info 不写入', async () => {
        const response = await call('POST', '/dinners', {
            token: organizer.token,
            body: { title: unique('默认公开'), description: '默认可见性', contact_info: '不应写入的旧联系方式' }
        });
        assert.equal(response.status, 201, JSON.stringify(response.data));
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(response.data.visibility, 'public');
        assert.equal(hasOwn(response.data, 'share_key'), false, '公开活动详情不应带 share_key');
        assert.equal(response.data.qq_group, null);
        assert.equal(response.data.qq_group_link, null);
        assert.equal(response.data.contact_info, null, 'contact_info 不再写入；旧字段保持兼容的空值');
        const row = db._raw.prepare('SELECT visibility, share_key, contact_info FROM DinnerEvent WHERE id = ?').get(response.data.id);
        assert.deepEqual({ ...row }, { visibility: 'public', share_key: null, contact_info: null });
    });

    await test('visibility 非法值一律 400', async () => {
        for (const visibility of ['hidden', 'Private', '', null, 0, true, []]) {
            const response = await call('POST', '/dinners', {
                token: organizer.token, body: { title: unique('非法可见性'), visibility }
            });
            assert.equal(response.status, 400, `visibility=${JSON.stringify(visibility)}`);
            assert.deepEqual(response.data, { error: '可见范围无效' });
        }
    });

    await test('私密活动生成随机 share_key（22 位 base64url / 16 字节）并在发起人详情返回', async () => {
        const response = await call('POST', '/dinners', {
            token: organizer.token,
            body: {
                title: unique('私密火锅'), description: '私密说明', visibility: 'private',
                qq_group: ' 12345 ', qq_group_link: qqLinkCases.valid[0].input, contact_info: '忽略此字段'
            }
        });
        assert.equal(response.status, 201, JSON.stringify(response.data));
        assert.equal(response.data.visibility, 'private');
        assert.match(response.data.share_key, /^[A-Za-z0-9_-]{22}$/);
        assert.equal(Buffer.from(response.data.share_key, 'base64url').length, 16);
        assert.equal(response.data.qq_group, '12345');
        assert.equal(response.data.qq_group_link, qqLinkCases.valid[0].value);
        assert.equal(response.data.contact_info, undefined);
        assert.equal(response.data.is_organizer, true);
        const row = db._raw.prepare('SELECT visibility, share_key, qq_group, qq_group_link, contact_info FROM DinnerEvent WHERE id = ?')
            .get(response.data.id);
        assert.equal(row.visibility, 'private');
        assert.equal(row.share_key, response.data.share_key);
        assert.equal(row.qq_group, '12345');
        assert.equal(row.qq_group_link, qqLinkCases.valid[0].value);
        assert.equal(row.contact_info, null);
        const second = await createDinner(organizer.token, { title: unique('第二场私密'), visibility: 'private' });
        assert.notEqual(second.share_key, response.data.share_key, '每个私密活动应有自己的 share_key');
    });

    await test('创建时 QQ 群号/链接同校验，只有链接没有群号 400', async () => {
        const cases = [
            [{ qq_group: '1234' }, INVALID_GROUP],
            [{ qq_group: '012345' }, INVALID_GROUP],
            [{ qq_group: '12345x' }, INVALID_GROUP],
            [{ qq_group: 12345 }, INVALID_GROUP],
            [{ qq_group: '12345', qq_group_link: 'https://example.test/q/Ab1Z' }, INVALID_LINK],
            [{ qq_group: '12345', qq_group_link: 'https://qm.qq.com/q/Ab1Z#x' }, INVALID_LINK],
            [{ qq_group: '', qq_group_link: qqLink('Ab1Z') }, GROUP_REQUIRED],
            [{ qq_group: '   ', qq_group_link: qqLink('Ab1Z') }, GROUP_REQUIRED]
        ];
        for (const [body, error] of cases) {
            const response = await call('POST', '/dinners', {
                token: organizer.token, body: { title: unique('QQ 校验'), ...body }
            });
            assert.equal(response.status, 400, `${JSON.stringify(body)} → ${response.status}`);
            assert.deepEqual(response.data, { error });
        }
        const noLink = await call('POST', '/dinners', {
            token: organizer.token, body: { title: unique('只有群号'), qq_group: ' 123456 ', qq_group_link: '  ' }
        });
        assert.equal(noLink.status, 201);
        assert.equal(noLink.data.qq_group, '123456');
        assert.equal(noLink.data.qq_group_link, null);
        const textLink = await call('POST', '/dinners', {
            token: organizer.token,
            body: { title: unique('文字里的链接'), qq_group: '12345', qq_group_link: `邀请你加入： ${qqLink('Ab1Z')} 请打开` }
        });
        assert.equal(textLink.status, 201);
        assert.equal(textLink.data.qq_group_link, qqLink('Ab1Z'));
    });

    await test('/api/dinners 前缀与 /dinners 等价', async () => {
        const created = await call('POST', '/api/dinners', {
            token: organizer.token, body: { title: unique('API 私密'), visibility: 'private', qq_group: '12345' }
        });
        assert.equal(created.status, 201, JSON.stringify(created.data));
        const detail = await call('GET', `/api/dinners/${created.data.id}`, { token: organizer.token });
        assert.equal(detail.status, 200);
        assert.equal(detail.data.visibility, 'private');
        assert.equal(detail.data.share_key, created.data.share_key);
        const list = await call('GET', '/api/dinners', { token: organizer.token });
        assert.equal(list.status, 200);
        assert.equal(list.headers.get('cache-control'), 'private, no-store');
        assert.ok(list.data.some(item => item.id === created.data.id));
    });

    console.log('GET /dinners 列表');

    const publicEvent = await createDinner(organizer.token, { title: `列表公开-${randomUUID().slice(0, 8)}` });
    const listPrivate = await createDinner(organizer.token, { title: `列表私密-${randomUUID().slice(0, 8)}`, visibility: 'private' });
    const listPrivateId = listPrivate.id;

    await test('匿名列表只含公开活动，每项带 visibility、无 share_key、私有缓存头', async () => {
        const response = await call('GET', '/dinners');
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.ok(Array.isArray(response.data));
        assert.ok(response.data.some(item => item.id === publicEvent.id), '公开活动应出现');
        assert.equal(response.data.some(item => item.id === listPrivateId), false, '别人的私密活动不应出现');
        for (const item of response.data) {
            assert.ok(['public', 'private'].includes(item.visibility), `visibility=${item.visibility}`);
            assert.equal(hasOwn(item, 'share_key'), false, `列表项 ${item.id} 不应带 share_key`);
        }
    });

    await test('发起人/成员能看私密活动，外人拿 key 也不能进列表', async () => {
        const organizerList = await call('GET', '/dinners', { token: organizer.token });
        const mine = organizerList.data.find(item => item.id === listPrivateId);
        assert.ok(mine, '发起人列表应包含自己的私密活动');
        assert.equal(mine.visibility, 'private');
        assert.equal(hasOwn(mine, 'share_key'), false);
        const outsiderWithKey = await call('GET', `/dinners?key=${listPrivate.share_key}`, { token: outsider.token });
        assert.equal(outsiderWithKey.data.some(item => item.id === listPrivateId), false, '列表不接受分享 key');
        const moderatorList = await call('GET', '/dinners', { token: moderator.token });
        assert.equal(moderatorList.data.some(item => item.id === listPrivateId), false, '管理员列表不含别人的私密活动');
        db._raw.prepare('INSERT INTO DinnerParticipant (dinner_id, user_id) VALUES (?, ?)').run(listPrivateId, member.id);
        try {
            const memberList = await call('GET', '/dinners', { token: member.token });
            const joined = memberList.data.find(item => item.id === listPrivateId);
            assert.ok(joined, '已加入的成员列表应包含私密活动');
            assert.equal(joined.visibility, 'private');
            assert.equal(hasOwn(joined, 'share_key'), false);
        } finally {
            db._raw.prepare('DELETE FROM DinnerParticipant WHERE dinner_id = ? AND user_id = ?').run(listPrivateId, member.id);
        }
    });

    await test('列表搜索同样隐藏无权私密活动', async () => {
        const query = encodeURIComponent(listPrivate.title);
        const outsiderSearch = await call('GET', `/dinners?q=${query}`, { token: outsider.token });
        assert.deepEqual(outsiderSearch.data, []);
        const organizerSearch = await call('GET', `/dinners?q=${query}`, { token: organizer.token });
        assert.equal(organizerSearch.data.length, 1);
        assert.equal(organizerSearch.data[0].id, listPrivateId);
    });

    console.log('GET /dinners/:id');

    const detailPrivate = await createDinner(organizer.token, {
        title: unique('详情私密'), visibility: 'private', description: '详情说明', qq_group: '12345'
    });
    const detailPath = `/dinners/${detailPrivate.id}`;
    const detailKey = detailPrivate.share_key;

    await test('公开详情匿名可看，带私有缓存头且无 share_key', async () => {
        const response = await call('GET', `/dinners/${publicEvent.id}`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(response.data.visibility, 'public');
        assert.equal(hasOwn(response.data, 'share_key'), false);
    });

    await test('私密详情无 key/错 key/错 key 加后缀均 404', async () => {
        for (const [label, token, suffix] of [
            ['匿名', undefined, ''],
            ['外人', outsider.token, ''],
            ['拿错 key 的外人', outsider.token, `?key=${'x'.repeat(detailKey.length)}`],
            ['拿错 key 加 QQ 后缀', outsider.token, `?key=${encodeURIComponent(`${'x'.repeat(detailKey.length)}?qq_aio_chat_type=2`)}`]
        ]) {
            const response = await call('GET', `${detailPath}${suffix}`, { token });
            assertNotFound(response, label);
        }
    });

    await test('分享 key 只给发起人和已加入成员，管理员与拿 key 的非成员都没有', async () => {
        const organizerView = await call('GET', detailPath, { token: organizer.token });
        assert.equal(organizerView.status, 200);
        assert.equal(organizerView.data.share_key, detailKey);
        assert.equal(organizerView.data.is_organizer, true);

        db._raw.prepare('INSERT INTO DinnerParticipant (dinner_id, user_id) VALUES (?, ?)').run(detailPrivate.id, member.id);
        try {
            const memberView = await call('GET', detailPath, { token: member.token });
            assert.equal(memberView.status, 200);
            assert.equal(memberView.data.share_key, detailKey);
            assert.equal(memberView.data.is_joined, true);
        } finally {
            db._raw.prepare('DELETE FROM DinnerParticipant WHERE dinner_id = ? AND user_id = ?').run(detailPrivate.id, member.id);
        }

        const adminView = await call('GET', detailPath, { token: moderator.token });
        assert.equal(adminView.status, 200);
        assert.equal(hasOwn(adminView.data, 'share_key'), false, '管理员不是成员时不应拿到 share_key');
        assert.equal(adminView.data.is_joined, false);

        const adminWrongKey = await call('GET', `${detailPath}?key=${'y'.repeat(detailKey.length)}`, { token: moderator.token });
        assert.equal(adminWrongKey.status, 200, '管理员本就可见，错 key 不应影响');
        assert.equal(hasOwn(adminWrongKey.data, 'share_key'), false);

        for (const token of [undefined, outsider.token]) {
            const visitor = await call('GET', `${detailPath}?key=${detailKey}`, { token });
            assert.equal(visitor.status, 200);
            assert.equal(visitor.data.visibility, 'private');
            assert.equal(visitor.data.qq_group, '12345');
            assert.equal(hasOwn(visitor.data, 'share_key'), false, '拿 key 的非成员不应拿到 share_key');
            assert.equal(visitor.data.is_joined, false);
        }
    });

    await test('正确 key 后接 QQ 的 ? & # 后缀均通过，错 key 仍拒绝', async () => {
        for (const suffix of ['?qq_aio_chat_type=2', '&from=share', '#preview']) {
            const encoded = await call('GET', `${detailPath}?key=${encodeURIComponent(detailKey + suffix)}`);
            assert.equal(encoded.status, 200, `编码后缀 ${suffix}`);
            assert.equal(encoded.data.id, detailPrivate.id);
            const raw = await call('GET', `${detailPath}?key=${detailKey}${suffix}`);
            assert.equal(raw.status, 200, `原样后缀 ${suffix}`);
        }
        assertNotFound(await call('GET', `${detailPath}?key=${detailKey}x`), 'key 多一个字符');
        assertNotFound(await call('GET', `${detailPath}?key=${detailKey.slice(0, -1)}`), 'key 少一个字符');
        assertNotFound(await call('GET', `/dinners/999999`), '不存在的活动');
        assertNotFound(await call('GET', '/dinners/abc'), '非法 id');
    });

    await test('有 qq_group 时不返回旧 contact_info；没有时保留旧字段', async () => {
        const legacyContact = rawDinner({
            title: unique('旧联系方式'), contactInfo: '旧联系方式', description: '兼容'
        });
        const legacyContactView = await call('GET', `/dinners/${legacyContact}`);
        assert.equal(legacyContactView.status, 200);
        assert.equal(legacyContactView.data.contact_info, '旧联系方式');
        assert.equal(legacyContactView.data.qq_group, null);

        const legacyWithGroup = rawDinner({
            title: unique('旧联系方式加群'), contactInfo: '旧联系方式', qqGroup: '12345',
            qqGroupLink: qqLink('Ab1Z')
        });
        const legacyWithGroupView = await call('GET', `/dinners/${legacyWithGroup}`);
        assert.equal(legacyWithGroupView.status, 200);
        assert.equal(legacyWithGroupView.data.qq_group, '12345');
        assert.equal(legacyWithGroupView.data.qq_group_link, qqLink('Ab1Z'));
        assert.equal(legacyWithGroupView.data.contact_info, undefined, '有 qq_group 时旧 contact_info 必须隐藏');

        const patched = await call('PATCH', `/dinners/${legacyContact}/schedule`, {
            token: organizer.token, body: { qq_group: '12345' }
        });
        assert.equal(patched.status, 200);
        assert.equal(patched.data.qq_group, '12345');
        assert.equal(patched.data.contact_info, undefined);
        const patchedView = await call('GET', `/dinners/${legacyContact}`);
        assert.equal(patchedView.data.contact_info, undefined);
    });

    console.log('私密活动的 404 优先级');

    const blocked = await createDinner(organizer.token, { title: unique('无权私密'), visibility: 'private' });
    const blockedPath = `/dinners/${blocked.id}`;
    const blockedKey = blocked.share_key;

    await test('七条写/分享路由：匿名、外人、封禁者、错 key 全部先 404', async () => {
        const routes = [
            ['PUT', '/participants/me', {}],
            ['DELETE', '/participants/me', undefined],
            ['PUT', '/proposals/me', { places: '不是数组', times: [] }],
            ['PATCH', '/schedule', { visibility: 'private' }],
            ['DELETE', '', undefined],
            ['GET', '/share', undefined],
            ['GET', '/og-image', undefined]
        ];
        for (const [method, suffix, body] of routes) {
            for (const [label, token] of [['匿名', undefined], ['外人', outsider.token], ['封禁者', banned.token]]) {
                for (const query of ['', `?key=${'z'.repeat(blockedKey.length)}`]) {
                    const result = await call(method, `${blockedPath}${suffix}${query}`, { token, body });
                    assertNotFound(result, `${label} ${method} ${suffix}${query}`);
                }
            }
            const invalidToken = await call(method, `${blockedPath}${suffix}?key=${'z'.repeat(blockedKey.length)}`, {
                token: 'not.a.valid.jwt', body
            });
            assertNotFound(invalidToken, `无效 token ${method} ${suffix}`);
            assertNotFound(await call(method, `/dinners/999999${suffix}`, { token: outsider.token, body }),
                `不存在活动 ${method} ${suffix}`);
        }
        const invalidAnonymous = await call('PATCH', `${blockedPath}/schedule?key=${'z'.repeat(blockedKey.length)}`, {
            headers: { Authorization: 'Bearer not.a.valid.jwt' }, body: { visibility: 'private' }
        });
        assertNotFound(invalidAnonymous, '无效 token 且错 key');
    });

    await test('活动已结束时，无权访问仍是 404（不是 409）', async () => {
        const ended = await createDinner(organizer.token, { title: unique('已结束私密'), visibility: 'private' });
        const endedKey = ended.share_key;
        db._raw.prepare("UPDATE DinnerEvent SET status = 'closed' WHERE id = ?").run(ended.id);
        const endedPath = `/dinners/${ended.id}`;
        for (const suffix of ['/participants/me', '/proposals/me', '/schedule', '']) {
            const method = suffix === '/participants/me' || suffix === '/proposals/me' ? 'PUT'
                : suffix === '/schedule' ? 'PATCH' : 'DELETE';
            const result = await call(method, `${endedPath}${suffix}`, {
                token: outsider.token, body: suffix === '/schedule' ? { visibility: 'private' } : {}
            });
            assertNotFound(result, `已结束 ${method} ${suffix}`);
        }
        assertNotFound(await call('GET', `${endedPath}/share`), '已结束分享页无 key');
        assertNotFound(await call('GET', `${endedPath}/og-image`), '已结束 OG 无 key');
        const withKey = await call('PATCH', `${endedPath}/schedule`, { token: outsider.token, body: { place_name: '越权' } });
        assertNotFound(withKey, '已结束且无 key 的 PATCH');
        // 有访问权时才轮到 409：发起人 PATCH、外人带 key 加入都被“已结束”挡住。
        const organizerEnded = await call('PATCH', `${endedPath}/schedule`, { token: organizer.token, body: { place_name: '越权' } });
        assert.equal(organizerEnded.status, 409);
        const outsiderEnded = await call('PUT', `${endedPath}/participants/me?key=${endedKey}`, { token: outsider.token });
        assert.equal(outsiderEnded.status, 409);
    });

    await test('能访问但非发起人：PATCH/PUT 提案/DELETE 是 403，匿名带 key 是 401', async () => {
        assert.equal((await call('PATCH', `${blockedPath}/schedule?key=${blockedKey}`, {
            token: outsider.token, body: { place_name: '越权' }
        })).status, 403);
        assert.equal((await call('PUT', `${blockedPath}/proposals/me?key=${blockedKey}`, {
            token: outsider.token, body: { places: [], times: [] }
        })).status, 403);
        assert.equal((await call('DELETE', `${blockedPath}?key=${blockedKey}`, { token: outsider.token })).status, 403);
        assert.equal((await call('PATCH', `${blockedPath}/schedule?key=${blockedKey}`, {
            body: { place_name: '匿名' }
        })).status, 401);
        assert.equal((await call('PUT', `${blockedPath}/proposals/me?key=${blockedKey}`, {
            body: { places: [], times: [] }
        })).status, 401);
        assert.equal((await call('DELETE', `${blockedPath}?key=${blockedKey}`)).status, 401);
        assert.equal((await call('PATCH', `${blockedPath}/schedule`, { token: moderator.token, body: { place_name: '管理员' } })).status, 403);
        assert.equal((await call('PUT', `${blockedPath}/proposals/me`, { token: moderator.token, body: { places: [], times: [] } })).status, 403);
        assertNotFound(await call('PUT', `${blockedPath}/participants/me`, { token: moderator.token }), '管理员无 key 加入');
    });

    console.log('加入与退出');

    const joinEvent = await createDinner(organizer.token, { title: unique('加入测试'), visibility: 'private' });
    const joinPath = `/dinners/${joinEvent.id}`;
    const joinKey = joinEvent.share_key;

    await test('无 key/错 key 加入 404，带 query key 加入后无 key 可看且列表可见', async () => {
        assertNotFound(await call('PUT', `${joinPath}/participants/me`, { token: outsider.token }), '无 key 加入');
        assertNotFound(await call('PUT', `${joinPath}/participants/me?key=wrong`, { token: outsider.token }), '错 key 加入');
        const joined = await call('PUT', `${joinPath}/participants/me?key=${joinKey}`, { token: member.token });
        assert.equal(joined.status, 200, JSON.stringify(joined.data));
        assert.equal(joined.data.is_joined, true);
        assert.equal(joined.data.share_key, joinKey, '加入后成员应拿到 share_key');
        assert.equal(joined.data.participant_count, 2);
        const view = await call('GET', joinPath, { token: member.token });
        assert.equal(view.status, 200);
        assert.equal(view.data.share_key, joinKey);
        const list = await call('GET', '/dinners', { token: member.token });
        const item = list.data.find(entry => entry.id === joinEvent.id);
        assert.ok(item, '加入后列表应出现');
        assert.equal(item.visibility, 'private');
        assert.equal(hasOwn(item, 'share_key'), false);
    });

    await test('重复加入幂等；封禁者带 key 403；匿名带 key 401；管理员无 key 404', async () => {
        const again = await call('PUT', `${joinPath}/participants/me`, { token: member.token });
        assert.equal(again.status, 200);
        assert.equal(again.data.participant_count, 2, '重复加入不应重复计数');
        assert.equal((await call('PUT', `${joinPath}/participants/me?key=${joinKey}`, { token: banned.token })).status, 403);
        assert.equal((await call('PUT', `${joinPath}/participants/me?key=${joinKey}`)).status, 401);
        assertNotFound(await call('PUT', `${joinPath}/participants/me`, { token: moderator.token }), '管理员无 key 加入');
    });

    await test('退出后无 key 404、列表消失；带 key 重复退出幂等', async () => {
        const left = await call('DELETE', `${joinPath}/participants/me`, { token: member.token });
        assert.equal(left.status, 200);
        assert.equal(left.data.is_joined, false);
        assert.equal(hasOwn(left.data, 'share_key'), false);
        assert.equal(left.data.participant_count, 1);
        assertNotFound(await call('GET', joinPath, { token: member.token }), '退出后无 key 详情');
        const list = await call('GET', '/dinners', { token: member.token });
        assert.equal(list.data.some(entry => entry.id === joinEvent.id), false, '退出后列表应消失');
        assertNotFound(await call('DELETE', `${joinPath}/participants/me`, { token: member.token }), '无 key 重复退出');
        const leftWithKey = await call('DELETE', `${joinPath}/participants/me?key=${joinKey}`, { token: member.token });
        assert.equal(leftWithKey.status, 200, '带 key 重复退出应幂等');
        assert.equal(leftWithKey.data.participant_count, 1);
    });

    await test('body key 可加入，key 后接 QQ 参数也可加入；之后可再次退出', async () => {
        const byBody = await call('PUT', `${joinPath}/participants/me?key=wrong`, {
            token: member.token, body: { key: joinKey }
        });
        assert.equal(byBody.status, 200, JSON.stringify(byBody.data));
        assert.equal(byBody.data.is_joined, true);
        assert.equal((await call('DELETE', `${joinPath}/participants/me?key=${joinKey}`, { token: member.token })).status, 200);
        const bodyWithSuffix = await call('PUT', `${joinPath}/participants/me`, {
            token: member.token, body: { key: `${joinKey}?qq_aio_chat_type=2` }
        });
        assert.equal(bodyWithSuffix.status, 200);
        assert.equal(bodyWithSuffix.data.is_joined, true);
        assert.equal(bodyWithSuffix.data.share_key, joinKey);
        assert.equal((await call('DELETE', `${joinPath}/participants/me?key=${joinKey}`, { token: member.token })).status, 200);
    });

    console.log('PATCH /:id/schedule');

    const scheduleEvent = await createDinner(organizer.token, {
        title: unique('安排测试'), visibility: 'private', description: '安排'
    });
    const schedulePath = `/dinners/${scheduleEvent.id}/schedule`;
    const scheduleKey = scheduleEvent.share_key;

    await test('安排权限：非发起人 403/401/404，发起人可写', async () => {
        assert.equal((await call('PATCH', `${schedulePath}?key=${scheduleKey}`, {
            token: outsider.token, body: { place_name: '越权' }
        })).status, 403);
        assertNotFound(await call('PATCH', schedulePath, {
            token: outsider.token, body: { place_name: '越权' }
        }), '外人无 key');
        assert.equal((await call('PATCH', schedulePath, {
            token: moderator.token, body: { place_name: '管理员' }
        })).status, 403);
        assert.equal((await call('PATCH', `${schedulePath}?key=${scheduleKey}`, {
            body: { place_name: '匿名' }
        })).status, 401);
        const own = await call('PATCH', schedulePath, { token: organizer.token, body: { place_name: '自家店' } });
        assert.equal(own.status, 200);
        assert.equal(own.data.place_name, '自家店');
    });

    await test('PATCH QQ 群：同校验、去空白、&amp; 还原、空字符串清空、有链接无群号 400', async () => {
        const updated = await call('PATCH', schedulePath, {
            token: organizer.token,
            body: { qq_group: ' 123456 ', qq_group_link: qqLinkCases.valid[1].input }
        });
        assert.equal(updated.status, 200, JSON.stringify(updated.data));
        assert.equal(updated.data.qq_group, '123456');
        assert.equal(updated.data.qq_group_link, qqLinkCases.valid[1].value);
        const row = () => db._raw.prepare('SELECT qq_group, qq_group_link, contact_info FROM DinnerEvent WHERE id = ?').get(scheduleEvent.id);
        assert.equal(row().qq_group, '123456');
        assert.equal(row().qq_group_link, qqLinkCases.valid[1].value);

        for (const [body, error] of [
            [{ qq_group: '022222' }, INVALID_GROUP],
            [{ qq_group: '123456', qq_group_link: 'http://qm.qq.com/q/Ab1Z' }, INVALID_LINK],
            [{ qq_group: '123456', qq_group_link: 'https://qm.qq.com/q/Ab1Z#x' }, INVALID_LINK],
            [{ qq_group: '' }, GROUP_REQUIRED]
        ]) {
            const before = { ...row() };
            const response = await call('PATCH', schedulePath, { token: organizer.token, body });
            assert.equal(response.status, 400, `${JSON.stringify(body)} → ${response.status}`);
            assert.deepEqual(response.data, { error });
            assert.deepEqual({ ...row() }, before, `校验失败不应落库：${JSON.stringify(body)}`);
        }

        const cleared = await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group: '', qq_group_link: '' }
        });
        assert.equal(cleared.status, 200);
        assert.equal(cleared.data.qq_group, null);
        assert.equal(cleared.data.qq_group_link, null);
        // 清空群号后只补链接：保存后的状态是“有链接没有群号”，必须 400。
        const linkOnly = await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group_link: qqLinkCases.valid[3].input }
        });
        assert.equal(linkOnly.status, 400);
        assert.deepEqual(linkOnly.data, { error: GROUP_REQUIRED });

        // 空字符串可分别清空：有群号无链接时清群号、清链接，以及有群号时单独清链接。
        assert.equal((await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group: '12345' }
        })).status, 200);
        const clearEmptyLink = await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group_link: '' }
        });
        assert.equal(clearEmptyLink.status, 200);
        assert.equal(clearEmptyLink.data.qq_group, '12345');
        assert.equal(clearEmptyLink.data.qq_group_link, null);
        const clearEmptyGroup = await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group: '' }
        });
        assert.equal(clearEmptyGroup.status, 200);
        assert.equal(clearEmptyGroup.data.qq_group, null);
        assert.equal(clearEmptyGroup.data.qq_group_link, null);
        assert.equal((await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group: '12345', qq_group_link: qqLink('Ab1Z') }
        })).status, 200);
        const clearLinkOnly = await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group_link: '' }
        });
        assert.equal(clearLinkOnly.status, 200);
        assert.equal(clearLinkOnly.data.qq_group, '12345');
        assert.equal(clearLinkOnly.data.qq_group_link, null);
        assert.equal((await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group: '' }
        })).status, 200);
    });

    await test('PATCH contact_info 只能传空字符串清空', async () => {
        assert.equal((await call('PATCH', schedulePath, {
            token: organizer.token, body: { contact_info: '新自由文本' }
        })).status, 400);
        assert.equal((await call('PATCH', schedulePath, {
            token: organizer.token, body: { contact_info: null }
        })).status, 400);
        const cleared = await call('PATCH', schedulePath, {
            token: organizer.token, body: { contact_info: '' }
        });
        assert.equal(cleared.status, 200);
        assert.equal(cleared.data.contact_info, '');
        const setGroup = await call('PATCH', schedulePath, {
            token: organizer.token, body: { qq_group: '12345', qq_group_link: qqLink('Ab1Z') }
        });
        assert.equal(setGroup.status, 200);
        assert.equal(setGroup.data.contact_info, undefined, '有群号时旧 contact_info 不返回');
        assert.equal(db._raw.prepare('SELECT contact_info FROM DinnerEvent WHERE id = ?').get(scheduleEvent.id).contact_info, '');
    });

    await test('visibility: private 一律 400，非法值 400', async () => {
        const privateAttempt = await call('PATCH', schedulePath, {
            token: organizer.token, body: { visibility: 'private' }
        });
        assert.equal(privateAttempt.status, 400);
        assert.equal(privateAttempt.data.error, '公开聚餐不能改为私密');
        for (const visibility of ['hidden', 'Public', null, 0, true]) {
            const response = await call('PATCH', schedulePath, { token: organizer.token, body: { visibility } });
            assert.equal(response.status, 400, `visibility=${JSON.stringify(visibility)}`);
        }
        assert.equal(db._raw.prepare('SELECT visibility FROM DinnerEvent WHERE id = ?').get(scheduleEvent.id).visibility, 'private');
        const publicEventForCheck = await createDinner(organizer.token, { title: unique('公开不可改私密') });
        assert.equal((await call('PATCH', `/dinners/${publicEventForCheck.id}/schedule`, {
            token: organizer.token, body: { visibility: 'private' }
        })).status, 400);
    });

    await test('私密改公开后公共列表出现、无 key 可看、share_key 清空', async () => {
        const published = await call('PATCH', schedulePath, { token: organizer.token, body: { visibility: 'public' } });
        assert.equal(published.status, 200, JSON.stringify(published.data));
        assert.equal(published.data.visibility, 'public');
        assert.equal(hasOwn(published.data, 'share_key'), false);
        assert.equal(db._raw.prepare('SELECT visibility, share_key FROM DinnerEvent WHERE id = ?').get(scheduleEvent.id).share_key, null);
        const anonymousView = await call('GET', `/dinners/${scheduleEvent.id}`);
        assert.equal(anonymousView.status, 200);
        assert.equal(anonymousView.data.visibility, 'public');
        const publicList = await call('GET', '/dinners');
        assert.ok(publicList.data.some(item => item.id === scheduleEvent.id));
        assert.equal(publicList.data.find(item => item.id === scheduleEvent.id).visibility, 'public');
        const repeat = await call('PATCH', schedulePath, { token: organizer.token, body: { visibility: 'public' } });
        assert.equal(repeat.status, 200, '重复改为公开应幂等成功');
        const privateAgain = await call('PATCH', schedulePath, { token: organizer.token, body: { visibility: 'private' } });
        assert.equal(privateAgain.status, 400);
    });

    console.log('分享页与 OG 图');

    const sharePrivate = await createDinner(organizer.token, {
        title: unique('分享私密'),
        visibility: 'private',
        description: '# 标题\n**加粗**和[链接](https://example.test/) `<标记>&`\n\n<div>原始 HTML</div><script>alert(1)</script>',
        qq_group: '12345'
    });
    const sharePath = `/dinners/${sharePrivate.id}/share`;
    const ogPath = `/dinners/${sharePrivate.id}/og-image`;
    const shareKey = sharePrivate.share_key;

    await test('私密分享页：私有缓存/noindex/no-referrer 头与 meta、链接和 og:image 带 key', async () => {
        const response = await call('GET', `${sharePath}?key=${shareKey}`);
        assert.equal(response.status, 200, JSON.stringify(response.data).slice(0, 300));
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.match(response.data, /<meta name="robots" content="noindex,nofollow">/);
        assert.match(response.data, /<meta name="referrer" content="no-referrer">/);
        assert.ok(response.data.includes(`/dinners/${sharePrivate.id}/og-image?key=${shareKey}"`), 'og:image 应带 key');
        assert.ok(response.data.includes(`/#/dinners/${sharePrivate.id}?key=${shareKey}"`), '打开详情页链接应带 key');
        const encodedKeyShare = await call('GET', `${sharePath}?key=${encodeURIComponent(`${shareKey}?qq_aio_chat_type=2`)}`);
        assert.equal(encodedKeyShare.status, 200, '带 QQ 后缀的 key 也应能打开分享页');
    });

    await test('私密分享页说明是纯文本：Markdown 标记去掉、HTML 转义、脚本清除', async () => {
        const response = await call('GET', `${sharePath}?key=${shareKey}`);
        const html = response.data;
        assert.match(html, /<p>标题\s+加粗和链接 &lt;标记&gt;&amp;\s+原始 HTML<\/p>/);
        assert.match(html, /<meta property="og:description" content="[^"]*标题 加粗和链接 &lt;标记&gt;&amp; 原始 HTML"/);
        assert.doesNotMatch(html, /\*\*加粗\*\*|<div>原始 HTML<\/div>|<script>alert\(1\)<\/script>|alert\(1\)|https:\/\/example\.test\//);
        assert.ok(html.includes('加粗') && html.includes('链接') && html.includes('原始 HTML'));
    });

    await test('私密分享页无 key/错 key/管理员 token 均 404，key 后缀通过', async () => {
        assertNotFound(await call('GET', sharePath), '分享页无 key');
        assertNotFound(await call('GET', `${sharePath}?key=${'q'.repeat(shareKey.length)}`), '分享页错 key');
        assertNotFound(await call('GET', sharePath, { token: organizer.token }), '分享页不认登录身份');
        assert.equal((await call('GET', `${sharePath}?key=${shareKey}?qq_aio_chat_type=2`)).status, 200);
        assert.ok((await call('GET', `/api/dinners/${sharePrivate.id}/share?key=${shareKey}`)).headers.get('cache-control') === 'private, no-store');
    });

    await test('私密 OG 图：私有缓存/noindex/no-referrer、SVG 转义、无 key 404、后缀 key 通过', async () => {
        const response = await call('GET', `${ogPath}?key=${shareKey}`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.match(response.headers.get('content-type') || '', /^image\/svg\+xml/);
        assert.ok(String(response.data).includes('分享私密'));
        assertNotFound(await call('GET', ogPath), 'OG 无 key');
        assertNotFound(await call('GET', `${ogPath}?key=${'q'.repeat(shareKey.length)}`), 'OG 错 key');
        assert.equal((await call('GET', `${ogPath}?key=${shareKey}?qq_aio_chat_type=2`)).status, 200);
    });

    await test('公开分享页与 OG 头保持不变，页面不含 key', async () => {
        const publicShare = await createDinner(organizer.token, {
            title: unique('公开分享'),
            description: '# 公开标题\n**公开加粗** <b>HTML</b><script>alert(2)</script>'
        });
        const page = await call('GET', `/dinners/${publicShare.id}/share`);
        assert.equal(page.status, 200);
        assert.equal(page.headers.get('cache-control'), null);
        assert.equal(page.headers.get('x-robots-tag'), null);
        assert.equal(page.headers.get('referrer-policy'), null);
        assert.doesNotMatch(page.data, /\?key=|name="robots"|name="referrer"/);
        assert.match(page.data, /公开标题[\s\S]*公开加粗 HTML/);
        // 分享页只输出纯文本：Markdown 标记和 HTML 标签都不能以源码形式出现，脚本标签也不能保留。
        assert.doesNotMatch(page.data, /\*\*公开加粗\*\*|<b>HTML<\/b>|<\/?script\b/i);
        assert.equal(page.data.includes('<script'), false);
        const og = await call('GET', `/dinners/${publicShare.id}/og-image`);
        assert.equal(og.status, 200);
        assert.equal(og.headers.get('cache-control'), 'public, max-age=300');
        assert.equal(og.headers.get('x-robots-tag'), null);
        assert.equal(og.headers.get('referrer-policy'), null);
        assert.doesNotMatch(String(og.data), /\?key=/);
    });

    await test('请求日志：dinners 与 api/dinners 路径的 key 被打码', () => {
        assert.match(sanitizeUrl(`/dinners/${detailPrivate.id}?key=${detailKey}`), /key=%5BREDACTED%5D/);
        assert.match(sanitizeUrl(`/api/dinners/${detailPrivate.id}/share?key=${encodeURIComponent(`${detailKey}?qq_aio_chat_type=2`)}`),
            /key=%5BREDACTED%5D/);
        const redacted = sanitizeUrl(`${sharePath}?key=${shareKey}&qq_aio_chat_type=2`);
        assert.match(redacted, /key=%5BREDACTED%5D/);
        assert.match(redacted, /qq_aio_chat_type=2/);
        assert.equal(sanitizeUrl(`/dinners/${detailPrivate.id}`), `/dinners/${detailPrivate.id}`);
    });

    console.log('删除');

    await test('拿 key 的非成员/成员不能删除，发起人删除后 key 与列表都失效', async () => {
        const deletePrivate = await createDinner(organizer.token, {
            title: unique('删除私密'), visibility: 'private'
        });
        const key = deletePrivate.share_key;
        db._raw.prepare('INSERT INTO DinnerParticipant (dinner_id, user_id) VALUES (?, ?)').run(deletePrivate.id, member.id);
        db._raw.prepare('INSERT INTO DinnerProposal (dinner_id, user_id, places, times) VALUES (?, ?, ?, ?)')
            .run(deletePrivate.id, member.id, JSON.stringify(['候选店']), JSON.stringify([]));
        assert.equal((await call('DELETE', `/dinners/${deletePrivate.id}?key=${key}`, { token: outsider.token })).status, 403);
        assert.equal((await call('DELETE', `/dinners/${deletePrivate.id}?key=${key}`, { token: member.token })).status, 403);
        assertNotFound(await call('DELETE', `/dinners/${deletePrivate.id}`, { token: outsider.token }), '无 key 删除');
        const deleted = await call('DELETE', `/dinners/${deletePrivate.id}`, { token: organizer.token });
        assert.equal(deleted.status, 200);
        assert.deepEqual(deleted.data, { success: true, id: deletePrivate.id });
        assertNotFound(await call('GET', `/dinners/${deletePrivate.id}?key=${key}`), '删除后带 key 详情');
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerParticipant WHERE dinner_id = ?').get(deletePrivate.id).n, 0);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerProposal WHERE dinner_id = ?').get(deletePrivate.id).n, 0);
        const list = await call('GET', '/dinners', { token: organizer.token });
        assert.equal(list.data.some(item => item.id === deletePrivate.id), false);
        assertNotFound(await call('DELETE', `/dinners/${deletePrivate.id}`, { token: organizer.token }), '重复删除');
    });

    await test('管理员可删别人的私密活动并记审计；删除结束后活动访问 404', async () => {
        const moderated = await createDinner(organizer.token, {
            title: unique('管理员删除'), visibility: 'private'
        });
        const key = moderated.share_key;
        assertNotFound(await call('DELETE', `/dinners/${moderated.id}`, { token: outsider.token }), '外人删除');
        const deleted = await call('DELETE', `/api/dinners/${moderated.id}`, { token: moderator.token });
        assert.equal(deleted.status, 200);
        const audit = db._raw.prepare("SELECT details FROM AdminAudit WHERE action = 'delete-dinner' AND details LIKE ?")
            .get(`%${moderated.id}%`);
        assert.deepEqual(JSON.parse(audit.details), { dinner_id: moderated.id, title: moderated.title });
        assertNotFound(await call('GET', `/dinners/${moderated.id}?key=${key}`), '管理员删除后带 key');
        assertNotFound(await call('DELETE', `/dinners/${moderated.id}`, { token: moderator.token }), '重复管理员删除');
    });

    console.log(`\n通过 ${passed} / 失败 ${failures.length}`);
    for (const { name, error } of failures) {
        console.error(`失败：${name} → ${error.message}`);
        console.error(String(error.stack || '').split('\n').slice(1, 4).join('\n'));
    }
    if (failures.length) process.exitCode = 1;
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    try { db._raw.close(); } catch { /* already closed */ }
    fs.rmSync(directory, { recursive: true, force: true });
});
