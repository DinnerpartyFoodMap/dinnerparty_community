const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dinner-test-'));
process.env.DB_FILE = path.join(directory, 'dinners.sqlite');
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

function testQqGroupValidation() {
    assert.deepEqual(normalizeQqGroup(' 12345 '), { value: '12345' });
    assert.deepEqual(normalizeQqGroup(' '), { value: null });
    assert.deepEqual(normalizeQqGroupLink(' '), { value: null });
    for (const input of ['012345', '1234', '1'.repeat(13), '1234x', 12345]) {
        assert.deepEqual(normalizeQqGroup(input), { error: 'QQ 群号应为 5–12 位数字' });
    }
    for (const { input, value } of qqLinkCases.valid) {
        assert.deepEqual(normalizeQqGroupLink(input), { value }, input);
    }
    for (const input of qqLinkCases.invalid) {
        assert.deepEqual(normalizeQqGroupLink(input), { error: '加群链接无效，请粘贴 QQ 群官网生成的链接' }, input);
    }
}

async function testPrivateDinners(call, { organizer, member, outsider, moderator, banned, organizerId }) {
    const description = '# 标题\n**加粗**和[链接](https://example.test/) `<标记>&`\n\n<div>原始 HTML</div>';
    const { input: qqGroupHtml, value: qqGroupLink } = qqLinkCases.valid[1];
    const title = '仅邀请火锅';
    const base = { title, description, qq_group: ' 12345 ', qq_group_link: qqGroupHtml, contact_info: '忽略此字段' };
    assert.deepEqual((await call('POST', '', organizer, { ...base, visibility: 'hidden' })).data,
        { code: 'DINNER_INVALID', error: '可见范围无效' });
    const groupRequired = { error: '填写加群链接时请同时填写 QQ 群号' };
    assert.deepEqual((await call('POST', '', organizer, { ...base, qq_group: '' })).data,
        { ...groupRequired, code: 'DINNER_INVALID' });
    const created = await call('POST', '', organizer, { ...base, visibility: 'private' });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const { id, share_key: key } = created.data;
    assert.match(key, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(Buffer.from(key, 'base64url').length, 16);
    assert.equal(created.data.visibility, 'private');
    assert.equal(created.data.qq_group, '12345');
    assert.equal(created.data.qq_group_link, qqGroupLink);
    assert.equal(created.data.contact_info, undefined);
    assert.equal(db._raw.prepare('SELECT contact_info FROM DinnerEvent WHERE id = ?').get(id).contact_info, null);

    init();
    assert.equal(db._raw.prepare('SELECT share_key FROM DinnerEvent WHERE id = ?').get(id).share_key, key);
    assert.throws(() => db._raw.prepare('UPDATE DinnerEvent SET share_key = ? WHERE id = 4').run(key), /UNIQUE/);
    assert.throws(() => db._raw.prepare("UPDATE DinnerEvent SET visibility = 'hidden' WHERE id = 4").run(), /CHECK/);

    const event = `/${id}`;
    const eventQuery = `?key=${key}`;
    const searchQuery = `?q=${encodeURIComponent(title)}`;
    const checkList = async (token, visible, visibility = 'private') => {
        for (const query of ['', searchQuery]) {
            const result = await call('GET', query, token);
            assert.equal(result.status, 200);
            assert.equal(result.headers.get('cache-control'), 'private, no-store');
            assert.ok(result.data.every(item => !Object.hasOwn(item, 'share_key')));
            assert.equal(result.data.find(item => item.id === id)?.visibility, visible ? visibility : undefined);
        }
    };
    for (const token of [undefined, outsider, moderator]) {
        await checkList(token, false);
    }
    await checkList(organizer, true);
    assert.deepEqual((await call('GET', `${searchQuery}&key=${key}`)).data, []);
    const notFound = { error: '聚餐活动不存在' };
    const routes = [
        ['GET', ''], ['PUT', '/participants/me'], ['DELETE', '/participants/me'],
        ['PUT', '/proposals/me'], ['PATCH', '/schedule'], ['DELETE', ''], ['GET', '/share'], ['GET', '/og-image']
    ];
    // 即使活动结束、请求体缺失或账号被封禁，无访问权时仍先返回相同的 404。
    db._raw.prepare("UPDATE DinnerEvent SET status = 'closed' WHERE id = ?").run(id);
    for (const [method, suffix] of routes) {
        const expected = suffix === '/schedule' || (method === 'GET' && suffix === '')
            ? { ...notFound, code: 'DINNER_NOT_FOUND' } : notFound;
        for (const token of [undefined, outsider, banned]) {
            for (const query of ['', `?key=${'x'.repeat(key.length)}`]) {
                const result = await call(method, `${event}${suffix}${query}`, token);
                assert.equal(result.status, 404, `${method} ${suffix} ${JSON.stringify(result.data)}`);
                assert.deepEqual(result.data, expected);
            }
        }
        const missing = await call(method, `/999999${suffix}`, outsider);
        assert.equal(missing.status, 404);
        assert.deepEqual(missing.data, expected);
    }
    assert.equal((await call('PUT', `${event}/participants/me${eventQuery}`, outsider)).status, 409);
    assert.equal((await call('PUT', `${event}/participants/me${eventQuery}`, banned)).status, 403);
    db._raw.prepare("UPDATE DinnerEvent SET status = 'open' WHERE id = ?").run(id);

    assert.equal((await call('GET', event, organizer)).data.share_key, key);
    const adminDetail = await call('GET', event, moderator);
    assert.equal(adminDetail.status, 200);
    assert.equal(adminDetail.data.qq_group_link, qqGroupLink);
    assert.equal(adminDetail.data.share_key, undefined);
    const adminJoin = await call('PUT', `${event}/participants/me`, moderator);
    assert.equal(adminJoin.status, 404);
    assert.deepEqual(adminJoin.data, notFound);
    for (const suffix of ['?qq_aio_chat_type=2', '&from=share', '#preview']) {
        const visitor = await call('GET', `${event}?key=${encodeURIComponent(key + suffix)}`, outsider);
        assert.equal(visitor.status, 200);
        assert.equal(visitor.data.qq_group, '12345');
        assert.equal(visitor.data.qq_group_link, qqGroupLink);
        assert.equal(visitor.data.share_key, undefined);
    }
    assert.equal((await call('PATCH', `${event}/schedule${eventQuery}`, outsider, { place_name: '越权' })).status, 403);
    assert.equal((await call('PUT', `${event}/proposals/me${eventQuery}`, outsider, { places: [], times: [] })).status, 403);
    assert.equal((await call('DELETE', `${event}${eventQuery}`, outsider)).status, 403);
    const joined = await call('PUT', `${event}/participants/me?key=wrong`, member, { key: `${key}?qq_aio_chat_type=2` });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.share_key, key);
    assert.equal((await call('GET', event, member)).data.share_key, key);
    await checkList(member, true);
    const left = await call('DELETE', `${event}/participants/me`, member);
    assert.equal(left.status, 200);
    assert.equal(left.data.share_key, undefined);
    assert.equal((await call('GET', event, member)).status, 404);
    await checkList(member, false);

    for (const endpoint of ['/share', '/og-image']) {
        assert.equal((await call('GET', event + endpoint, organizer)).status, 404);
        const result = await call('GET', `${event}${endpoint}${eventQuery}?qq_aio_chat_type=2`);
        assert.equal(result.status, 200);
        assert.equal(result.headers.get('cache-control'), 'private, no-store');
        assert.equal(result.headers.get('x-robots-tag'), 'noindex, nofollow');
        assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
    }
    const share = await call('GET', `${event}/share${eventQuery}`);
    assert.match(share.data, /<meta name="robots" content="noindex,nofollow">/);
    assert.match(share.data, /<meta name="referrer" content="no-referrer">/);
    assert.ok(share.data.includes(`/dinners/${id}/og-image?key=${key}"`));
    assert.ok(share.data.includes(`/#/dinners/${id}?key=${key}"`));
    assert.match(share.data, /<p>标题\s+加粗和链接 &lt;标记&gt;&amp;\s+原始 HTML<\/p>/);
    assert.match(share.data, /<meta property="og:description" content="[^"]*标题 加粗和链接 &lt;标记&gt;&amp; 原始 HTML"/);
    assert.doesNotMatch(share.data, /\*\*加粗\*\*|<div>原始 HTML<\/div>/);
    for (const prefix of ['/dinners', '/api/dinners']) {
        assert.match(sanitizeUrl(`${prefix}${event}/share${eventQuery}`), /key=%5BREDACTED%5D/);
    }

    const schedule = `${event}/schedule`;
    assert.equal((await call('PATCH', schedule, organizer, { contact_info: '新自由文本' })).status, 400);
    assert.deepEqual((await call('PATCH', schedule, organizer, { qq_group: '' })).data,
        { ...groupRequired, code: 'DINNER_SCHEDULE_INVALID' });
    const replacementLink = qqLinkCases.valid[3].value;
    const changed = await call('PATCH', schedule, organizer, { qq_group: '123456', qq_group_link: replacementLink });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.qq_group, '123456');
    assert.equal(changed.data.qq_group_link, replacementLink);
    const cleared = await call('PATCH', schedule, organizer, { qq_group: '', qq_group_link: '' });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.qq_group, null);
    assert.equal(cleared.data.qq_group_link, null);

    const published = await call('PATCH', schedule, organizer, { visibility: 'public' });
    assert.equal(published.status, 200);
    assert.equal(published.data.visibility, 'public');
    assert.equal(published.data.share_key, undefined);
    assert.equal(db._raw.prepare('SELECT share_key FROM DinnerEvent WHERE id = ?').get(id).share_key, null);
    await checkList(undefined, true, 'public');
    assert.equal((await call('GET', event)).status, 200);
    const dbTimestamp = db._raw.prepare('SELECT updated_time FROM DinnerEvent WHERE id = ?');
    db._raw.prepare("UPDATE DinnerEvent SET updated_time = '2000-01-01' WHERE id = ?").run(id);
    assert.equal((await call('PATCH', schedule, organizer, { visibility: 'public' })).status, 200);
    assert.equal(dbTimestamp.get(id).updated_time, '2000-01-01');
    const rejected = await call('PATCH', schedule, organizer, { visibility: 'private' });
    assert.equal(rejected.status, 400);
    assert.deepEqual(rejected.data, { code: 'DINNER_SCHEDULE_INVALID', error: '公开聚餐不能改为私密' });

    const publicShare = await call('GET', `${event}/share`);
    const publicOg = await call('GET', `${event}/og-image`);
    assert.equal(publicShare.status, 200);
    assert.equal(publicOg.status, 200);
    assert.equal(publicShare.headers.get('cache-control'), null);
    assert.equal(publicOg.headers.get('cache-control'), 'public, max-age=300');
    for (const result of [publicShare, publicOg]) {
        assert.equal(result.headers.get('x-robots-tag'), null);
        assert.equal(result.headers.get('referrer-policy'), null);
    }
    assert.doesNotMatch(publicShare.data, /\?key=|name="robots"|name="referrer"/);
    assert.match(publicShare.data, /<meta property="og:description" content="[^"]*加粗和链接 &lt;标记&gt;&amp;/);

    const legacy = db._raw.prepare("INSERT INTO DinnerEvent (title, contact_info, creator_id) VALUES ('旧聚餐', '旧联系方式', ?)")
        .run(organizerId).lastInsertRowid;
    const legacySchedule = `/${legacy}/schedule`;
    assert.equal((await call('GET', `/${legacy}`)).data.contact_info, '旧联系方式');
    assert.equal((await call('PATCH', legacySchedule, organizer, { qq_group: '12345' })).data.contact_info, undefined);
    assert.equal((await call('PATCH', legacySchedule, organizer, { qq_group: '' })).data.contact_info, '旧联系方式');
    assert.equal((await call('PATCH', legacySchedule, organizer, { contact_info: '' })).data.contact_info, '');

    const second = await call('POST', '', organizer, { title: '私密删除测试', visibility: 'private' });
    assert.equal(second.status, 201);
    assert.notEqual(second.data.share_key, key);
    const deleted = await call('DELETE', `/${second.data.id}`, moderator);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.data, { success: true, id: second.data.id });
    assert.deepEqual((await call('GET', `/${second.data.id}?key=${second.data.share_key}`)).data,
        { ...notFound, code: 'DINNER_NOT_FOUND' });
    assert.deepEqual(JSON.parse(db._raw.prepare("SELECT details FROM AdminAudit WHERE action = 'delete-dinner'").get().details),
        { dinner_id: second.data.id, title: '私密删除测试' });
}

/** 列表里自己发起或加入的聚餐排在最前，其余按开始时间；未登录只按时间 */
async function testJoinedFirst(call, { organizer, member, outsider }) {
    const at = days => new Date(Date.now() + days * 86_400_000).toISOString();
    const create = async (token, title, days) => {
        const result = await call('POST', '', token, { title, start_time: at(days) });
        assert.equal(result.status, 201, JSON.stringify(result.data));
        return result.data.id;
    };
    const late = await create(organizer, '排序测试甲', 3);
    const soon = await create(organizer, '排序测试乙', 1);
    const middle = await create(organizer, '排序测试丙', 2);
    const other = await create(outsider, '排序测试丁', 4);
    assert.equal((await call('PUT', `/${late}/participants/me`, member)).status, 200);
    const order = async token => (await call('GET', `?q=${encodeURIComponent('排序测试')}`, token)).data.map(item => item.id);
    assert.deepEqual(await order(), [soon, middle, late, other], '未登录按开始时间');
    assert.deepEqual(await order(member), [late, soon, middle, other], '已加入的排最前');
    assert.deepEqual(await order(outsider), [other, soon, middle, late], '自己发起的排最前');
    assert.deepEqual(await order(organizer), [soon, middle, late, other], '多场都加入时组内仍按时间');
    assert.equal((await call('DELETE', `/${late}/participants/me`, member)).status, 200);
    assert.deepEqual(await order(member), [soon, middle, late, other], '退出后回到原位');
    for (const id of [late, soon, middle]) assert.equal((await call('DELETE', `/${id}`, organizer)).status, 200);
    assert.equal((await call('DELETE', `/${other}`, outsider)).status, 200);
}

async function testProposalComments(call, { organizer, organizerId, member, memberId, outsider, outsiderId, moderator, moderatorId }) {
    const created = await call('POST', '', organizer, { title: '评论测试', visibility: 'private' });
    assert.equal(created.status, 201);
    const { id, share_key: key } = created.data;
    const event = `/${id}`;
    const join = `${event}/participants/me`;
    const save = `${event}/proposals/me`;
    const proposal = { places: ['提案保密地点'], times: [] };
    const post = (token, content, userId = memberId, extra = {}) =>
        call('POST', `${event}/proposals/${userId}/comments`, token, { content, ...extra });
    const remove = (token, commentId) => call('DELETE', `${event}/comments/${commentId}`, token);
    const comments = (detail, userId = memberId) => detail.members.find(item => item.id === userId).proposal.comments;
    const notFound = { error: '聚餐活动不存在' };

    for (const result of [await post(outsider, null), await remove(outsider, 'bad-id')]) {
        assert.equal(result.status, 404);
        assert.deepEqual(result.data, notFound);
    }
    assert.equal((await post(undefined, '访客', memberId, { key })).status, 401);
    assert.equal((await call('DELETE', `${event}/comments/1?key=${key}`)).status, 401);
    assert.equal((await call('PUT', join, member, { key })).status, 200);
    assert.deepEqual((await call('PUT', save, member, proposal)).data.my_proposal, proposal);
    for (const [content, code] of [[null, 'DINNER_COMMENT_INVALID'], [' \t\n ', 'DINNER_COMMENT_INVALID'],
        ['😀'.repeat(201), 'DINNER_COMMENT_TOO_LONG']]) {
        const result = await post(organizer, content);
        assert.equal(result.status, 400);
        assert.equal(result.data.code, code);
    }
    assert.equal((await post(organizer, '没有提案', organizerId)).data.code, 'DINNER_PROPOSAL_NOT_FOUND');
    assert.equal((await post(organizer, '没有提案', 'x'.repeat(65))).status, 404);
    for (const token of [outsider, moderator]) {
        const denied = await post(token, '未加入', memberId, { key });
        assert.equal(denied.status, 403);
        assert.equal(denied.data.code, 'DINNER_COMMENT_FORBIDDEN');
    }

    const createdComment = await post(organizer, '  提案\n\t 评论  ');
    assert.equal(createdComment.status, 201);
    assert.equal(createdComment.data.can_comment, true);
    assert.deepEqual(createdComment.data.proposals, [{ proposer_name: '成员', ...proposal }]);
    const [first] = comments(createdComment.data);
    assert.deepEqual(first.author, { id: organizerId, username: '发起人' });
    assert.equal(first.content, '提案 评论');
    assert.equal(first.created_at, new Date(first.created_at).toISOString());
    const emoji = '😀'.repeat(200);
    const reply = await post(member, emoji);
    assert.equal(reply.status, 201);
    assert.deepEqual(reply.data.my_proposal, proposal);
    const [received, own] = comments(reply.data);
    assert.ok(received.id < own.id);
    assert.equal(received.can_delete, false);
    assert.equal(own.can_delete, true);
    assert.equal(own.content, emoji);

    init();
    const adminDetail = (await call('GET', event, moderator)).data;
    assert.equal(adminDetail.can_view_proposals, true);
    assert.equal(adminDetail.can_comment, false);
    assert.deepEqual(comments(adminDetail).map(comment => [comment.id, comment.can_delete]), [[first.id, true], [own.id, true]]);
    for (const token of [undefined, outsider]) {
        const guest = await call('GET', `${event}?key=${key}`, token);
        assert.equal(guest.status, 200);
        assert.equal(guest.data.can_view_proposals, false);
        assert.equal(guest.data.can_comment, false);
        assert.equal(Object.hasOwn(guest.data, 'proposals'), false);
        assert.ok(guest.data.members.every(item => item.proposal === null));
        assert.doesNotMatch(JSON.stringify(guest.data), /提案保密地点|提案 评论|comments/);
    }
    for (const path of ['', `${event}/share?key=${key}`, `${event}/og-image?key=${key}`]) {
        const result = await call('GET', path, organizer);
        assert.equal(result.status, 200);
        assert.doesNotMatch(JSON.stringify(result.data), /提案保密地点|提案 评论|"comments"|"proposals"/);
    }

    for (const commentId of [first.id, 'bad-id']) {
        const denied = await call('DELETE', `${event}/comments/${commentId}?key=${key}`, outsider);
        assert.equal(denied.status, 403);
        assert.deepEqual(denied.data, { code: 'DINNER_COMMENT_FORBIDDEN', error: '没有权限删除这条评论' });
    }
    assert.equal((await call('PUT', join, outsider, { key })).status, 200);
    const denied = await remove(outsider, first.id);
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.data, { code: 'DINNER_COMMENT_FORBIDDEN', error: '不能删除别人的评论' });
    for (const invalid of [0, '1.5', '9007199254740992']) {
        const missing = await remove(organizer, invalid);
        assert.equal(missing.status, 404);
        assert.equal(missing.data.code, 'DINNER_COMMENT_NOT_FOUND');
    }
    assert.equal((await call('DELETE', `/4/comments/${first.id}`, organizer)).data.code, 'DINNER_COMMENT_NOT_FOUND');
    const revised = await call('PUT', save, member, { ...proposal, places: ['更新的地点'] });
    assert.equal(revised.status, 200);
    assert.deepEqual(comments(revised.data).map(comment => comment.id), [first.id, own.id]);

    db._raw.prepare("UPDATE DinnerEvent SET status = 'closed' WHERE id = ?").run(id);
    const ended = await post(organizer, '结束后发布', organizerId);
    assert.equal(ended.status, 409);
    assert.equal(ended.data.code, 'DINNER_ENDED');
    assert.equal((await post(moderator, '结束后越权')).status, 403);
    const moderated = await remove(moderator, own.id);
    assert.equal(moderated.status, 200);
    assert.deepEqual(comments(moderated.data).map(comment => comment.id), [first.id]);
    const ownDelete = await remove(organizer, first.id);
    assert.equal(ownDelete.status, 200);
    assert.equal(ownDelete.data.can_comment, false);
    db._raw.prepare("UPDATE DinnerEvent SET status = 'open' WHERE id = ?").run(id);
    for (const token of [member, organizer]) {
        const another = await post(member, '可删除的评论');
        assert.equal(another.status, 201);
        assert.equal((await remove(token, comments(another.data)[0].id)).status, 200);
    }
    const audits = db._raw.prepare("SELECT admin_id, target_user_id, details FROM AdminAudit WHERE action = 'delete-dinner-comment'").all();
    assert.deepEqual(audits, [{ admin_id: moderatorId, target_user_id: memberId,
        details: JSON.stringify({ dinner_id: id, comment_id: own.id, content: '😀'.repeat(50) }) }]);

    assert.equal((await call('PUT', save, outsider, proposal)).status, 200);
    const createCrossComments = async () => {
        assert.equal((await post(outsider, '给成员')).status, 201);
        assert.equal((await post(member, '给另一位成员', outsiderId)).status, 201);
    };
    const storedComments = () => db._raw.prepare('SELECT content FROM DinnerProposalComment WHERE dinner_id = ? ORDER BY id').all(id)
        .map(row => row.content);
    await createCrossComments();
    assert.equal((await call('PUT', save, member, { places: [], times: [] })).status, 200);
    assert.deepEqual(storedComments(), ['给另一位成员']);
    assert.equal((await call('PUT', save, member, proposal)).status, 200);
    await createCrossComments();
    assert.equal((await call('DELETE', join, member)).data.can_view_proposals, false);
    assert.deepEqual(storedComments(), []);

    assert.equal((await call('PUT', join, member, { key })).status, 200);
    assert.equal((await call('PUT', save, member, proposal)).status, 200);
    await createCrossComments();
    db._raw.prepare('DELETE FROM User WHERE id = ?').run(outsiderId); // 与账号注销接口相同的删除操作
    assert.deepEqual(storedComments(), []);
    assert.equal((await post(organizer, '随聚餐删除')).status, 201);
    assert.equal((await call('DELETE', event, organizer)).status, 200);
    assert.deepEqual(storedComments(), []);
    assert.deepEqual(db._raw.pragma('foreign_key_check'), []);
}

async function testProposalCommentLimits(call, { organizer, organizerId, member, memberId }) {
    const create = async title => {
        const result = await call('POST', '', organizer, { title });
        assert.equal(result.status, 201);
        const { id } = result.data;
        assert.equal((await call('PUT', `/${id}/participants/me`, member)).status, 200);
        assert.equal((await call('PUT', `/${id}/proposals/me`, member, { places: ['地点'], times: [] })).status, 200);
        return id;
    };
    const first = await create('限额测试甲');
    const second = await create('限额测试乙');
    const post = id => call('POST', `/${id}/proposals/${memberId}/comments`, organizer, { content: '测试限额' });
    const sql = db._raw;
    const seed = sql.prepare(`INSERT INTO DinnerProposalComment (dinner_id, proposal_user_id, author_id, content, created_at)
        VALUES (?, ?, ?, '计数样本', ?)`);
    const day = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    const midnight = Date.parse(`${day}T00:00:00+08:00`);
    const today = new Date(midnight).toISOString();
    const yesterday = new Date(midnight - 1).toISOString();
    seed.run(first, memberId, organizerId, yesterday);
    const refundable = seed.run(first, memberId, organizerId, today).lastInsertRowid;
    for (let i = 1; i < 49; i++) seed.run(first, memberId, organizerId, today);
    const results = await Promise.all([post(first), post(second)]);
    assert.deepEqual(results.map(result => result.status).sort(), [201, 429]);
    assert.equal(results.find(result => result.status === 429).data.code, 'DINNER_COMMENT_QUOTA');
    assert.equal((await call('DELETE', `/${first}/comments/${refundable}`, organizer)).status, 200);
    assert.equal((await post(second)).status, 201);

    const count = sql.prepare('SELECT COUNT(*) AS n FROM DinnerProposalComment WHERE dinner_id = ?').get(first).n;
    for (let i = count; i < 100; i++) seed.run(first, memberId, organizerId, yesterday);
    const full = await post(first);
    assert.equal(full.status, 409);
    assert.equal(full.data.code, 'DINNER_COMMENT_FULL');
    const all = (await call('GET', `/${first}`, organizer)).data.members.find(item => item.id === memberId).proposal.comments;
    assert.equal(all.length, 100);
    assert.deepEqual(all.map(comment => comment.id), all.map(comment => comment.id).sort((a, b) => a - b));
    for (const id of [first, second]) assert.equal((await call('DELETE', `/${id}`, organizer)).status, 200);
}

async function main() {
    testQqGroupValidation();
    const organizerId = randomUUID();
    db._raw.exec(`CREATE TABLE DinnerEvent (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT,
        place_name TEXT NOT NULL, start_time DATETIME NOT NULL, max_participants INTEGER,
        contact_info TEXT, status TEXT DEFAULT 'open', creator_id TEXT NOT NULL,
        created_time DATETIME DEFAULT CURRENT_TIMESTAMP, updated_time DATETIME
    );`);
    db._raw.prepare(`INSERT INTO DinnerEvent (id, title, place_name, start_time, creator_id, contact_info)
        VALUES (4, '旧火锅', '旧店', '2020-01-01T18:00:00.000Z', ?, '旧活动联系方式'),
               (20, '已删除', '旧店', '2020-01-01T18:00:00.000Z', ?, NULL)`).run(organizerId, organizerId);
    db._raw.exec('DELETE FROM DinnerEvent WHERE id = 20');
    init();
    const sessions = createSessionStore(new FakeRedis());
    setSessionStoreForTesting(sessions);

    const addUser = async (name, id = randomUUID()) => {
        db._raw.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(id, name, 'unused');
        const { sid } = await sessions.createSession(id);
        return jwt.sign({ id, sid }, JWT_SECRET, { algorithm: 'HS256' });
    };
    const organizer = await addUser('发起人', organizerId);
    const memberId = randomUUID();
    const member = await addUser('成员', memberId);
    const outsiderId = randomUUID();
    const outsider = await addUser('其他住民', outsiderId);
    const moderatorId = randomUUID();
    const moderator = await addUser('管理员', moderatorId);
    db._raw.prepare("UPDATE User SET admin_level = 'KOMACHI' WHERE id = ?").run(moderatorId);
    const bannedId = randomUUID();
    const banned = await addUser('封禁住民', bannedId);
    db._raw.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(bannedId);
    const app = express();
    app.use(express.json());
    app.use('/dinners', dinners);
    const server = await new Promise(resolve => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const call = async (method, pathname, token, body) => {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetch(`http://127.0.0.1:${server.address().port}/dinners${pathname}`, {
            method, headers, body: body === undefined ? undefined : JSON.stringify(body)
        });
        const data = response.headers.get('content-type')?.includes('application/json')
            ? await response.json() : await response.text();
        return { status: response.status, data, headers: response.headers };
    };

    try {
        const created = await call('POST', '', organizer, { title: '新火锅', description: '周末见', max_participants: 2 });
        assert.equal(created.status, 201, JSON.stringify(created.data));
        const { id, start_time, place_name } = created.data;
        assert.ok(id > 20, '迁移不会重用已删除的活动 ID');
        assert.equal(start_time, null);
        assert.equal(place_name, null);
        assert.equal(created.data.accept_proposals, true);
        assert.equal(created.data.visibility, 'public');
        assert.equal(created.data.share_key, undefined);
        const legacy = (await call('GET', '/4')).data;
        assert.equal(legacy.accept_proposals, true, '旧活动默认接受提案');
        assert.equal(legacy.visibility, 'public');
        assert.equal(legacy.share_key, undefined);
        assert.equal(legacy.contact_info, '旧活动联系方式');
        const event = `/${id}`;

        assert.deepEqual((await call('GET', '')).data.map(item => item.id), [id]);
        assert.deepEqual((await call('GET', '?include_ended=1&q=旧店')).data.map(item => item.id), [4]);
        assert.deepEqual((await call('GET', '?include_ended=1&q=周末见')).data.map(item => item.id), [id]);
        assert.deepEqual((await call('GET', '?q=%25')).data, []);
        assert.equal((await call('GET', '/4')).data.is_ended, true);
        assert.equal((await call('PUT', '/4/participants/me', member)).status, 409);

        const time = new Date(Date.now() + 86_400_000).toISOString();
        const proposal = { places: ['一店', '二店', '三店'], times: [time] };
        assert.equal((await call('PUT', `${event}/proposals/me`, member, proposal)).status, 403);
        assert.equal((await call('PUT', `${event}/participants/me`)).status, 401);
        assert.equal((await call('PATCH', `${event}/schedule`, outsider, { place_name: '越权' })).status, 403);
        const joins = await Promise.all([member, outsider].map(token => call('PUT', `${event}/participants/me`, token)));
        assert.deepEqual(joins.map(result => result.status).sort(), [200, 409]);
        const joined = joins[0].status === 200 ? member : outsider;
        const notJoined = joined === member ? outsider : member;
        assert.equal((await call('PUT', `${event}/participants/me`, joined)).data.participant_count, 2);
        assert.equal((await call('PUT', `${event}/proposals/me`, joined, { ...proposal, places: [...proposal.places, '四店'] })).status, 400);
        assert.equal((await call('PUT', `${event}/proposals/me`, joined, { ...proposal, times: [time, new Date(Date.now() + 172_800_000).toISOString()] })).status, 400);
        assert.equal((await call('PUT', `${event}/proposals/me`, joined, { places: ['旧时间'], times: ['2020-01-01T18:00:00Z'] })).status, 400);
        assert.equal((await call('PUT', `${event}/proposals/me`, joined, proposal)).status, 200);
        assert.deepEqual((await call('GET', event, joined)).data.my_proposal, proposal);
        db._raw.prepare('INSERT INTO Place (id, name, longitude, latitude) VALUES (42, ?, 120, 30)').run('一店');
        const markedProposal = { ...proposal, place_refs: [{ name: '一店', id: 42, index: 0 }] };
        assert.deepEqual((await call('PUT', `${event}/proposals/me`, joined, markedProposal)).data.my_proposal, markedProposal);
        assert.deepEqual((await call('PUT', `${event}/proposals/me`, joined, proposal)).data.my_proposal, markedProposal, '旧客户端保存保留标记关联');
        assert.equal((await call('PUT', `${event}/proposals/me`, joined, { ...proposal, place_refs: [{ name: '一店', id: '42' }] })).status, 400);
        assert.deepEqual((await call('PUT', `${event}/proposals/me`, joined, { ...proposal, place_refs: [{ name: '二店', id: 42 }] })).data.my_proposal, proposal, '名称不符不能伪造标记');
        db._raw.prepare('INSERT INTO Place (id, name, longitude, latitude) VALUES (43, ?, 121, 31)').run('一店');
        const sameNames = { places: ['一店', '一店'], times: [], place_refs: [{ name: '一店', id: 42, index: 0 }, { name: '一店', id: 43, index: 1 }] };
        assert.deepEqual((await call('PUT', `${event}/proposals/me`, joined, sameNames)).data.my_proposal, sameNames, '同名不同标记按槽位保留');
        await call('PUT', `${event}/proposals/me`, joined, { ...proposal, place_refs: [] });
        assert.equal((await call('GET', event, organizer)).data.proposals.length, 1);
        const guest = (await call('GET', event)).data;
        assert.equal(guest.proposals, undefined);
        assert.equal(guest.can_view_proposals, false);
        const people = guest.members;
        assert.equal(people.length, 2);
        assert.equal(people[0].id, organizerId);
        assert.equal(people[0].is_organizer, true);
        assert.equal(people[0].username, '发起人');
        assert.equal(people[1].proposal, null);
        const loggedGuest = (await call('GET', event, notJoined)).data;
        assert.equal(loggedGuest.can_view_proposals, false);
        assert.equal(loggedGuest.members[1].proposal, null);
        assert.equal(typeof people[1].has_avatar, 'boolean');
        assert.equal(people[1].password, undefined);
        assert.equal((await call('PATCH', `${event}/schedule`, joined, { accept_proposals: false })).status, 403);
        assert.equal((await call('PATCH', `${event}/schedule`, organizer, { accept_proposals: 'false' })).status, 400);
        const closedProposals = await call('PATCH', `${event}/schedule`, organizer, { accept_proposals: false });
        assert.equal(closedProposals.data.accept_proposals, false);
        init();
        assert.equal((await call('GET', event)).data.accept_proposals, false, '再次初始化不会重置关闭的开关');
        assert.equal((await call('PUT', `${event}/proposals/me`, joined, { places: ['新店'], times: [] })).status, 409);
        assert.deepEqual((await call('GET', event, organizer)).data.members[1].proposal,
            { ...proposal, comments: [] }, '关闭后保留已有提案');
        assert.equal((await call('PATCH', `${event}/schedule`, organizer, { accept_proposals: true })).data.accept_proposals, true);

        const scheduled = await call('PATCH', `${event}/schedule`, organizer, { place_name: '二店' });
        assert.equal(scheduled.data.place_name, '二店');
        assert.equal(scheduled.data.start_time, null);
        const confirmed = await call('PATCH', `${event}/schedule`, organizer, { start_time: time });
        assert.equal(confirmed.data.place_name, '二店');
        assert.equal(confirmed.data.start_time, time);
        assert.equal((await call('DELETE', `${event}/participants/me`, joined)).data.participant_count, 1);
        assert.equal((await call('GET', event)).data.members.length, 1);
        assert.deepEqual((await call('GET', event, organizer)).data.proposals, []);
        assert.equal((await call('PUT', `${event}/participants/me`, joined)).status, 200);
        assert.equal((await call('PUT', `${event}/proposals/me`, joined, proposal)).status, 200);
        assert.equal((await call('DELETE', event, organizer)).status, 200);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerParticipant').get().n, 0);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerProposal').get().n, 0);
        assert.equal((await call('POST', '', organizer, { title: '不收提案', accept_proposals: false })).data.accept_proposals, false);
        assert.equal((await call('POST', '', organizer, { title: '非法开关', accept_proposals: 'false' })).status, 400);
        await testPrivateDinners(call, { organizer, member, outsider, moderator, banned, organizerId });
        await testJoinedFirst(call, { organizer, member, outsider });
        await testProposalCommentLimits(call, { organizer, organizerId, member, memberId });
        await testProposalComments(call, { organizer, organizerId, member, memberId, outsider, outsiderId, moderator, moderatorId });
        console.log('聚餐迁移、列表筛选与排序、参与、提案及评论、私密访问、QQ 群校验、分享与级联清理通过');
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
    db._raw.close();
    fs.rmSync(directory, { recursive: true, force: true });
});
