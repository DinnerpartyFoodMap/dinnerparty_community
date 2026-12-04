// 聚餐提案评论独立验收测试：只按接口与验收标准检查，不复用 test_dinners.js 的实现细节。
// 覆盖：详情可见性与字段、发布/删除权限与错误码、正文规整与码位上限、每份提案上限、
// 北京日额度、联动删除、管理员审计、并发额度与并发上限。
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dinner-comments-acceptance-'));
process.env.DB_FILE = path.join(directory, 'comments.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';

const { db, init } = require('../../infrastructure/database');
const { setSessionStoreForTesting } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const { JWT_SECRET } = require('../../modules/accounts/services/jwtSecret');
const { FakeRedis } = require('../helpers/fakeRedis');
const dinners = require('../../modules/community/routes/dinners');

const NOT_FOUND = '聚餐活动不存在';
const INVALID = 'DINNER_COMMENT_INVALID';
const TOO_LONG = 'DINNER_COMMENT_TOO_LONG';
const FORBIDDEN = 'DINNER_COMMENT_FORBIDDEN';
const ENDED = 'DINNER_ENDED';
const PROPOSAL_NOT_FOUND = 'DINNER_PROPOSAL_NOT_FOUND';
const FULL = 'DINNER_COMMENT_FULL';
const QUOTA = 'DINNER_COMMENT_QUOTA';
const DAY_MS = 86_400_000;
const SECRET_PLACE = '保密提案地点-6b1d';
const SECRET_COMMENT = '保密评论正文-4c8e';
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

let server;
let call;
let organizer;
let memberA;
let memberB;
let outsider;
let moderator;
let quotaAuthor;
let yesterdayAuthor;
let midnightAuthor;
let burstAuthor;
let burstFullAuthor;
let passed = 0;
const failures = [];

const unique = (() => {
    let sequence = 0;
    return prefix => `${prefix}-${++sequence}-${randomUUID().slice(0, 6)}`;
})();
const future = (ms = DAY_MS) => new Date(Date.now() + ms).toISOString();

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

function assertCode(result, status, code, label = '') {
    assert.equal(result.status, status, `${label} 期望状态 ${status}，实际 ${result.status} ${JSON.stringify(result.data)}`);
    assert.equal(result.data.code, code, `${label} 期望 code=${code}，实际 ${JSON.stringify(result.data)}`);
    assert.ok(result.data.error, `${label} 缺少 error`);
}

function assertPrivateNotFound(result, label = '') {
    assert.equal(result.status, 404, `${label} 期望 404，实际 ${result.status} ${JSON.stringify(result.data)}`);
    assert.deepEqual(result.data, { error: NOT_FOUND }, `${label} 的 404 文案`);
}

async function createDinner(token = organizer.token, body = {}) {
    const result = await call('POST', '/dinners', { token, body: { title: unique('评论验收'), ...body } });
    assert.equal(result.status, 201, `创建聚餐失败：${result.status} ${JSON.stringify(result.data)}`);
    return result.data;
}

async function joinDinner(dinnerId, user, key) {
    const query = key ? `?key=${encodeURIComponent(key)}` : '';
    const result = await call('PUT', `/dinners/${dinnerId}/participants/me${query}`, {
        token: user.token,
        body: key ? { key } : undefined
    });
    assert.equal(result.status, 200, `加入聚餐失败：${result.status} ${JSON.stringify(result.data)}`);
    return result;
}

async function saveProposal(dinnerId, user, proposal) {
    const result = await call('PUT', `/dinners/${dinnerId}/proposals/me`, { token: user.token, body: proposal });
    assert.equal(result.status, 200, `保存提案失败：${result.status} ${JSON.stringify(result.data)}`);
    return result;
}

function postComment(dinnerId, proposalUserId, user, content, extra = {}) {
    return call('POST', `/dinners/${dinnerId}/proposals/${encodeURIComponent(String(proposalUserId))}/comments`, {
        token: user?.token,
        body: { content, ...extra }
    });
}

async function postAndGet(dinnerId, proposalUserId, user, content, extra = {}) {
    const result = await postComment(dinnerId, proposalUserId, user, content, extra);
    assert.equal(result.status, 201, `发布评论失败：${result.status} ${JSON.stringify(result.data)}`);
    const comments = commentsOf(result.data, proposalUserId);
    return comments[comments.length - 1];
}

function deleteComment(dinnerId, commentId, user, query = '') {
    return call('DELETE', `/dinners/${dinnerId}/comments/${encodeURIComponent(String(commentId))}${query}`, {
        token: user?.token
    });
}

function getDetail(dinnerId, user, query = '') {
    return call('GET', `/dinners/${dinnerId}${query}`, { token: user?.token });
}

function membersProposal(detail, userId) {
    const member = detail.members.find(item => item.id === userId);
    assert.ok(member, `详情中缺少成员 ${userId}`);
    return member.proposal;
}

function commentsOf(detail, userId) {
    const proposal = membersProposal(detail, userId);
    assert.ok(proposal, `成员 ${userId} 的提案不可见`);
    assert.ok(Array.isArray(proposal.comments), `成员 ${userId} 的提案没有 comments`);
    return proposal.comments;
}

function assertCommentShape(comment, expectedAuthor) {
    assert.deepEqual(Object.keys(comment).sort(), ['author', 'can_delete', 'content', 'created_at', 'id']);
    assert.deepEqual(Object.keys(comment.author).sort(), ['id', 'username']);
    assert.equal(comment.author.id, expectedAuthor.id);
    assert.equal(comment.author.username, expectedAuthor.username);
    assert.equal(typeof comment.content, 'string');
    assert.match(comment.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(new Date(comment.created_at).toISOString(), comment.created_at);
    assert.ok(Number.isSafeInteger(comment.id) && comment.id > 0);
    assert.equal(typeof comment.can_delete, 'boolean');
}

function proposalCommentCount(dinnerId, proposalUserId) {
    return db._raw.prepare(`SELECT COUNT(*) AS n FROM DinnerProposalComment
        WHERE dinner_id = ? AND proposal_user_id = ?`).get(dinnerId, proposalUserId).n;
}

function dinnerCommentCount(dinnerId) {
    return db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerProposalComment WHERE dinner_id = ?').get(dinnerId).n;
}

function seedComment(dinnerId, proposalUserId, authorId, content, createdAt) {
    return Number(db._raw.prepare(`INSERT INTO DinnerProposalComment
        (dinner_id, proposal_user_id, author_id, content, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(dinnerId, proposalUserId, authorId, content, createdAt).lastInsertRowid);
}

function beijingDayWindow() {
    const day = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    const start = Date.parse(`${day}T00:00:00+08:00`);
    return { day, start, end: start + DAY_MS };
}

function todayCount(authorId) {
    const { start, end } = beijingDayWindow();
    return db._raw.prepare(`SELECT COUNT(*) AS n FROM DinnerProposalComment
        WHERE author_id = ? AND created_at >= ? AND created_at < ?`)
        .get(authorId, new Date(start).toISOString(), new Date(end).toISOString()).n;
}

function auditsForDinner(dinnerId) {
    return db._raw.prepare(`SELECT admin_id, target_user_id, details FROM AdminAudit
        WHERE action = 'delete-dinner-comment' ORDER BY id`).all()
        .map(row => ({ ...row, details: JSON.parse(row.details) }))
        .filter(row => row.details && row.details.dinner_id === dinnerId);
}

function statusSummary(results) {
    return results.map(result => result.status).join(',');
}

async function main() {
    init();
    const sessions = createSessionStore(new FakeRedis());
    setSessionStoreForTesting(sessions);

    const addUser = async (username, { adminLevel = null } = {}) => {
        const id = randomUUID();
        db._raw.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(id, username, 'unused');
        if (adminLevel) db._raw.prepare('UPDATE User SET admin_level = ? WHERE id = ?').run(adminLevel, id);
        const { sid } = await sessions.createSession(id);
        return { id, username, token: jwt.sign({ id, sid }, JWT_SECRET, { algorithm: 'HS256' }) };
    };

    organizer = await addUser('评论发起人');
    memberA = await addUser('评论成员甲');
    memberB = await addUser('评论成员乙');
    outsider = await addUser('评论路人');
    moderator = await addUser('评论管理员', { adminLevel: 'KOMACHI' });
    quotaAuthor = await addUser('额度作者');
    yesterdayAuthor = await addUser('昨日额度作者');
    midnightAuthor = await addUser('午夜额度作者');
    burstAuthor = await addUser('并发额度作者');
    burstFullAuthor = await addUser('并发上限作者');

    const app = express();
    app.use(express.json());
    app.use('/dinners', dinners);
    server = await new Promise(resolve => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    call = async (method, pathname, { token, body } = {}) => {
        const headers = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const response = await fetch(`${origin}${pathname}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await response.text();
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        return { status: response.status, data, text, headers: response.headers };
    };

    console.log('详情可见性');

    await test('公开活动：路人看不到提案/评论，发起人、成员、manage_comments 管理员可见', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('公开可见性'), start_time: future() });
        await joinDinner(dinner.id, memberA);
        await joinDinner(dinner.id, memberB);
        await saveProposal(dinner.id, memberA, { places: [SECRET_PLACE], times: [] });
        await saveProposal(dinner.id, memberB, { places: ['乙候选店'], times: [] });
        const posted = await postComment(dinner.id, memberA.id, organizer, SECRET_COMMENT);
        assert.equal(posted.status, 201, JSON.stringify(posted.data));

        for (const [label, user] of [['未登录', undefined], ['已登录未加入', outsider]]) {
            const result = await getDetail(dinner.id, user);
            assert.equal(result.status, 200, `${label} 应能查看公开活动详情`);
            assert.equal(result.data.can_view_proposals, false, `${label} can_view_proposals`);
            assert.equal(result.data.can_comment, false, `${label} can_comment`);
            assert.equal(hasOwn(result.data, 'proposals'), false, `${label} 不应有 proposals`);
            assert.equal(hasOwn(result.data, 'my_proposal'), false, `${label} 不应有 my_proposal`);
            assert.ok(result.data.members.every(member => member.proposal === null), `${label} 的成员提案应全为 null`);
            const json = JSON.stringify(result.data);
            assert.equal(json.includes(SECRET_PLACE), false, `${label} 泄露了提案地点`);
            assert.equal(json.includes(SECRET_COMMENT), false, `${label} 泄露了评论正文`);
            assert.equal(json.includes('"comments"'), false, `${label} 响应中不应出现 comments`);
        }

        for (const [label, user, canComment] of [
            ['发起人', organizer, true],
            ['已加入成员', memberA, true],
            ['管理员', moderator, false]
        ]) {
            const result = await getDetail(dinner.id, user);
            assert.equal(result.status, 200);
            assert.equal(result.data.can_view_proposals, true, `${label} can_view_proposals`);
            assert.equal(result.data.can_comment, canComment, `${label} can_comment`);
            assert.ok(result.data.members.every(member => member.is_organizer
                ? member.proposal === null : member.proposal && Array.isArray(member.proposal.comments)));
            const comments = commentsOf(result.data, memberA.id);
            assert.equal(comments.length, 1);
            assert.equal(comments[0].content, SECRET_COMMENT);
            assert.equal(comments[0].author.id, organizer.id);
            assert.equal(hasOwn(result.data, 'proposals'), user === organizer, `${label} proposals 兼容字段`);
            assert.equal(hasOwn(result.data, 'my_proposal'), user === memberA, `${label} my_proposal 兼容字段`);
        }
    });

    await test('私密活动：持 key 未加入时也看不到提案/评论，加入后才可见；管理员非成员可看不可评', async () => {
        const dinner = await createDinner(organizer.token, {
            title: unique('私密可见性'), visibility: 'private'
        });
        const key = dinner.share_key;
        assert.ok(key, '私密活动应有 share_key');
        await joinDinner(dinner.id, memberA, key);
        await saveProposal(dinner.id, memberA, { places: [SECRET_PLACE], times: [] });
        const posted = await postComment(dinner.id, memberA.id, organizer, SECRET_COMMENT, { key });
        assert.equal(posted.status, 201, JSON.stringify(posted.data));

        assertPrivateNotFound(await getDetail(dinner.id, outsider), '私密无 key 路人详情');

        for (const [label, user] of [['未登录', undefined], ['持 key 路人', outsider]]) {
            const result = await getDetail(dinner.id, user, `?key=${encodeURIComponent(key)}`);
            assert.equal(result.status, 200, `${label} 持 key 应能查看`);
            assert.equal(result.data.can_view_proposals, false);
            assert.equal(result.data.can_comment, false);
            assert.equal(hasOwn(result.data, 'proposals'), false);
            assert.equal(hasOwn(result.data, 'my_proposal'), false);
            assert.ok(result.data.members.every(member => member.proposal === null));
            const json = JSON.stringify(result.data);
            assert.equal(json.includes(SECRET_PLACE), false, `${label} 泄露了提案地点`);
            assert.equal(json.includes(SECRET_COMMENT), false, `${label} 泄露了评论正文`);
        }

        const adminDetail = await getDetail(dinner.id, moderator);
        assert.equal(adminDetail.status, 200, '管理员无 key 也能访问私密活动');
        assert.equal(adminDetail.data.can_view_proposals, true);
        assert.equal(adminDetail.data.can_comment, false);

        const joined = await call('PUT', `/dinners/${dinner.id}/participants/me`, {
            token: outsider.token,
            body: { key }
        });
        assert.equal(joined.status, 200);
        const memberDetail = await getDetail(dinner.id, outsider);
        assert.equal(memberDetail.status, 200);
        assert.equal(memberDetail.data.can_view_proposals, true);
        assert.equal(memberDetail.data.can_comment, true);
        assert.equal(commentsOf(memberDetail.data, memberA.id)[0].content, SECRET_COMMENT);
        assert.equal((await postComment(dinner.id, memberA.id, outsider, '加入后评论')).status, 201);
    });

    await test('详情评论字段：id 升序、ISO UTC、作者字段、can_delete 按视角计算，无评论的提案返回 []', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('评论字段') });
        await joinDinner(dinner.id, memberA);
        await joinDinner(dinner.id, memberB);
        await saveProposal(dinner.id, memberA, { places: ['甲店'], times: [] });
        await saveProposal(dinner.id, memberB, { places: ['乙店'], times: [] });

        const empty = await getDetail(dinner.id, organizer);
        assert.deepEqual(commentsOf(empty.data, memberB.id), []);

        const c1 = await postAndGet(dinner.id, memberA.id, organizer, '第一条');
        const c2 = await postAndGet(dinner.id, memberA.id, memberA, '第二条');
        const c3 = await postAndGet(dinner.id, memberA.id, memberB, '第三条');
        const c4 = await postAndGet(dinner.id, memberB.id, memberA, '乙提案评论');

        // 按 id 升序，而不是 created_at。
        db._raw.prepare('UPDATE DinnerProposalComment SET created_at = ? WHERE id = ?')
            .run('2999-01-01T00:00:00.000Z', c1.id);
        db._raw.prepare('UPDATE DinnerProposalComment SET created_at = ? WHERE id = ?')
            .run('2000-01-01T00:00:00.000Z', c3.id);

        const organizerDetail = await getDetail(dinner.id, organizer);
        const aComments = commentsOf(organizerDetail.data, memberA.id);
        assert.deepEqual(aComments.map(comment => comment.id), [c1.id, c2.id, c3.id]);
        assert.deepEqual(aComments.map(comment => comment.created_at),
            ['2999-01-01T00:00:00.000Z', c2.created_at, '2000-01-01T00:00:00.000Z']);
        for (const comment of aComments) assertCommentShape(comment, comment.author.id === organizer.id
            ? organizer : comment.author.id === memberA.id ? memberA : memberB);
        assert.ok(aComments.every(comment => comment.can_delete === true), '发起人可删全部评论');
        assertCommentShape(commentsOf(organizerDetail.data, memberB.id)[0], memberA);

        const memberADetail = await getDetail(dinner.id, memberA);
        assert.deepEqual(commentsOf(memberADetail.data, memberA.id).map(comment => comment.can_delete), [false, true, false]);
        assert.deepEqual(commentsOf(memberADetail.data, memberB.id).map(comment => comment.can_delete), [true]);

        const memberBDetail = await getDetail(dinner.id, memberB);
        assert.deepEqual(commentsOf(memberBDetail.data, memberA.id).map(comment => comment.can_delete), [false, false, true]);
        assert.deepEqual(commentsOf(memberBDetail.data, memberB.id).map(comment => comment.can_delete), [false]);

        const adminDetail = await getDetail(dinner.id, moderator);
        assert.ok(commentsOf(adminDetail.data, memberA.id).every(comment => comment.can_delete === true));
        assert.ok(commentsOf(adminDetail.data, memberB.id).every(comment => comment.can_delete === true));
    });

    await test('兼容字段：发起人的 proposals 与成员的 my_proposal 都不带 comments', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('兼容字段') });
        await joinDinner(dinner.id, memberA);
        await joinDinner(dinner.id, memberB);
        await saveProposal(dinner.id, memberA, { places: ['甲'], times: [] });
        await saveProposal(dinner.id, memberB, { places: ['乙'], times: [] });
        await postAndGet(dinner.id, memberA.id, organizer, '兼容评论');
        await postAndGet(dinner.id, memberB.id, memberA, '兼容评论二');

        const organizerDetail = await getDetail(dinner.id, organizer);
        assert.equal(Array.isArray(organizerDetail.data.proposals), true);
        assert.equal(organizerDetail.data.proposals.length, 2);
        for (const proposal of organizerDetail.data.proposals) {
            assert.equal(hasOwn(proposal, 'comments'), false, 'proposals 兼容字段不应带评论');
        }
        for (const member of organizerDetail.data.members) {
            if (member.proposal) assert.ok(Array.isArray(member.proposal.comments));
        }

        for (const user of [memberA, memberB]) {
            const detail = await getDetail(dinner.id, user);
            assert.ok(hasOwn(detail.data, 'my_proposal'));
            assert.equal(hasOwn(detail.data.my_proposal, 'comments'), false, 'my_proposal 不应带评论');
            assert.ok(Array.isArray(detail.data.my_proposal.places));
            assert.ok(Array.isArray(detail.data.my_proposal.times));
        }
    });

    await test('列表、分享页、OG 图都不含提案或评论内容', async () => {
        const dinner = await createDinner(organizer.token, {
            title: unique('不泄露端点'), visibility: 'private'
        });
        const key = dinner.share_key;
        await joinDinner(dinner.id, memberA, key);
        await saveProposal(dinner.id, memberA, { places: [SECRET_PLACE], times: [] });
        await postAndGet(dinner.id, memberA.id, organizer, SECRET_COMMENT);
        const query = `?key=${encodeURIComponent(key)}`;

        for (const [label, user] of [['发起人', organizer], ['成员', memberA], ['管理员', moderator], ['游客', undefined]]) {
            const list = await call('GET', '/dinners', { token: user?.token });
            assert.equal(list.status, 200, `${label} 列表`);
            const json = JSON.stringify(list.data);
            assert.equal(json.includes(SECRET_PLACE), false, `${label} 列表泄露提案`);
            assert.equal(json.includes(SECRET_COMMENT), false, `${label} 列表泄露评论`);
            assert.equal(json.includes('"comments"'), false, `${label} 列表含 comments`);
            assert.equal(json.includes('"proposals"'), false, `${label} 列表含 proposals`);

            const share = await call('GET', `/dinners/${dinner.id}/share${query}`, { token: user?.token });
            assert.equal(share.status, 200, `${label} 分享页`);
            assert.equal(share.text.includes(SECRET_PLACE), false, `${label} 分享页泄露提案`);
            assert.equal(share.text.includes(SECRET_COMMENT), false, `${label} 分享页泄露评论`);

            const og = await call('GET', `/dinners/${dinner.id}/og-image${query}`, { token: user?.token });
            assert.equal(og.status, 200, `${label} OG 图`);
            assert.equal(og.text.includes(SECRET_PLACE), false, `${label} OG 图泄露提案`);
            assert.equal(og.text.includes(SECRET_COMMENT), false, `${label} OG 图泄露评论`);
        }
    });

    console.log('发布评论');

    await test('发布：未登录 401，私密无权 404，持 key 非成员或管理员 403', async () => {
        const publicDinner = await createDinner(organizer.token, { title: unique('发布公开') });
        await joinDinner(publicDinner.id, memberA);
        await saveProposal(publicDinner.id, memberA, { places: ['公开'], times: [] });

        const privateDinner = await createDinner(organizer.token, {
            title: unique('发布私密'), visibility: 'private'
        });
        const key = privateDinner.share_key;
        await joinDinner(privateDinner.id, memberA, key);
        await saveProposal(privateDinner.id, memberA, { places: ['私密'], times: [] });

        assert.equal((await postComment(publicDinner.id, memberA.id, undefined, '访客')).status, 401);
        assert.equal((await call('POST',
            `/dinners/${privateDinner.id}/proposals/${memberA.id}/comments?key=${encodeURIComponent(key)}`,
            { body: { content: '访客' } })).status, 401);
        assert.equal((await postComment(privateDinner.id, memberA.id, undefined, '访客', { key })).status, 401);

        assertPrivateNotFound(await postComment(privateDinner.id, memberA.id, undefined, '未登录无 key'), '私密未登录无 key 发布');
        assertPrivateNotFound(await postComment(privateDinner.id, memberA.id, outsider, '无 key'), '私密无 key 发布');
        assertPrivateNotFound(await postComment(privateDinner.id, memberA.id, outsider, '无 key', { key: 'x'.repeat(key.length) }),
            '私密错误 key 发布');

        assertCode(await postComment(privateDinner.id, memberA.id, outsider, '有 key 未加入', { key }), 403, FORBIDDEN, '持 key 路人');
        assertCode(await postComment(privateDinner.id, memberA.id, moderator, '管理员非成员', { key }), 403, FORBIDDEN, '管理员非成员');
        assertCode(await postComment(privateDinner.id, memberA.id, moderator, '管理员无 key'), 403, FORBIDDEN, '管理员无 key');
        assertCode(await postComment(publicDinner.id, memberA.id, outsider, '公开路人'), 403, FORBIDDEN, '公开路人');
        assertCode(await postComment(publicDinner.id, memberA.id, moderator, '公开管理员'), 403, FORBIDDEN, '公开管理员');
        assert.equal(dinnerCommentCount(publicDinner.id), 0);
        assert.equal(dinnerCommentCount(privateDinner.id), 0);
    });

    await test('发布：content 非字符串或折空白后为空返回 400 DINNER_COMMENT_INVALID', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('内容校验') });
        await joinDinner(dinner.id, memberA);
        await saveProposal(dinner.id, memberA, { places: ['校验'], times: [] });

        for (const content of [null, undefined, 42, true, {}, [], ['文本'], ' ', '\n\t\r', '\u3000', '\u00a0', ' \n\u3000\t ']) {
            const result = await postComment(dinner.id, memberA.id, organizer, content);
            assertCode(result, 400, INVALID, `content=${JSON.stringify(content)}`);
        }
        assert.equal(dinnerCommentCount(dinner.id), 0);
    });

    await test('发布：按 Unicode 码位限制 200，空白先折成一个空格，存规整后的文本', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('码位边界') });
        await joinDinner(dinner.id, memberA);
        await saveProposal(dinner.id, memberA, { places: ['边界'], times: [] });

        const exact = '😀'.repeat(200);
        const exactComment = await postAndGet(dinner.id, memberA.id, organizer, exact);
        assert.equal(exactComment.content, exact);
        assert.equal(Array.from(exactComment.content).length, 200);

        assertCode(await postComment(dinner.id, memberA.id, organizer, '😀'.repeat(201)), 400, TOO_LONG, '201 个 emoji');

        const folded = await postAndGet(dinner.id, memberA.id, organizer, '  第一\n\t行  \r\n 第二  ');
        assert.equal(folded.content, '第一 行 第二');
        assert.equal(db._raw.prepare('SELECT content FROM DinnerProposalComment WHERE id = ?').get(folded.id).content,
            '第一 行 第二');

        const longSpaces = await postAndGet(dinner.id, memberA.id, organizer, `  x${' '.repeat(1000)}  `);
        assert.equal(longSpaces.content, 'x');
        assert.equal(dinnerCommentCount(dinner.id), 3);
    });

    await test('发布：只有发起人和已加入成员可评论，提案人可以评论自己的提案', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('成员权限') });
        await joinDinner(dinner.id, memberA);
        await saveProposal(dinner.id, memberA, { places: ['成员'], times: [] });

        assertCode(await postComment(dinner.id, memberA.id, outsider, '路人'), 403, FORBIDDEN, '路人');
        assertCode(await postComment(dinner.id, memberA.id, moderator, '管理员'), 403, FORBIDDEN, '管理员');
        assertCode(await postComment(dinner.id, memberA.id, memberB, '未加入'), 403, FORBIDDEN, '未加入成员');
        assert.equal((await postComment(dinner.id, memberA.id, memberA, '自己的提案')).status, 201);
        assert.equal((await postComment(dinner.id, memberA.id, organizer, '发起人')).status, 201);

        await joinDinner(dinner.id, memberB);
        assert.equal((await postComment(dinner.id, memberA.id, memberB, '加入后')).status, 201);
        assert.equal((await call('DELETE', `/dinners/${dinner.id}/participants/me`, { token: memberB.token })).status, 200);
        assertCode(await postComment(dinner.id, memberA.id, memberB, '退出后'), 403, FORBIDDEN, '退出后');
        assert.equal(dinnerCommentCount(dinner.id), 2, '退出成员的评论应随退出删除');
    });

    await test('发布：活动结束后 409 DINNER_ENDED，非成员仍是 403；结束不影响删除', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('结束发布') });
        await joinDinner(dinner.id, memberA);
        await joinDinner(dinner.id, memberB);
        await saveProposal(dinner.id, memberA, { places: ['结束'], times: [] });
        const c1 = await postAndGet(dinner.id, memberA.id, organizer, '结束前发起人');
        const c2 = await postAndGet(dinner.id, memberA.id, memberA, '结束前成员');
        const c3 = await postAndGet(dinner.id, memberA.id, memberB, '结束前乙');

        db._raw.prepare("UPDATE DinnerEvent SET status = 'closed' WHERE id = ?").run(dinner.id);
        const closedDetail = await getDetail(dinner.id, organizer);
        assert.equal(closedDetail.data.can_view_proposals, true);
        assert.equal(closedDetail.data.can_comment, false);
        assert.equal(commentsOf(closedDetail.data, memberA.id).length, 3);
        assert.ok(commentsOf(closedDetail.data, memberA.id).every(comment => comment.can_delete === true));

        assertCode(await postComment(dinner.id, memberA.id, organizer, '结束后发起人'), 409, ENDED, '结束后发起人');
        assertCode(await postComment(dinner.id, memberA.id, memberA, '结束后成员'), 409, ENDED, '结束后成员');
        assertCode(await postComment(dinner.id, memberA.id, outsider, '结束后路人'), 403, FORBIDDEN, '结束后路人');
        assertCode(await postComment(dinner.id, memberA.id, moderator, '结束后管理员'), 403, FORBIDDEN, '结束后管理员');

        assert.equal((await deleteComment(dinner.id, c2.id, memberA)).status, 200);
        assert.equal((await deleteComment(dinner.id, c3.id, moderator)).status, 200);
        assert.equal((await deleteComment(dinner.id, c1.id, organizer)).status, 200);

        db._raw.prepare("UPDATE DinnerEvent SET status = 'open', start_time = NULL WHERE id = ?").run(dinner.id);
        const c4 = await postAndGet(dinner.id, memberA.id, organizer, '开始前最后一条');
        db._raw.prepare('UPDATE DinnerEvent SET start_time = ? WHERE id = ?')
            .run(new Date(Date.now() - DAY_MS).toISOString(), dinner.id);
        const pastDetail = await getDetail(dinner.id, organizer);
        assert.equal(pastDetail.data.can_view_proposals, true);
        assert.equal(pastDetail.data.can_comment, false);
        assertCode(await postComment(dinner.id, memberA.id, organizer, '开始时间已过'), 409, ENDED, '开始时间已过');
        assert.equal((await deleteComment(dinner.id, c4.id, organizer)).status, 200);
    });

    await test('发布：提案不存在、userId 超过 64 字符、清空提案后都返回 404', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('无提案') });
        await joinDinner(dinner.id, memberA);
        await joinDinner(dinner.id, memberB);
        await saveProposal(dinner.id, memberA, { places: ['存在'], times: [] });

        assert.equal((await call('PUT', `/dinners/${dinner.id}/proposals/me`, {
            token: organizer.token, body: { places: ['发起人'], times: [] }
        })).status, 403, '发起人不能提交提案');

        assertCode(await postComment(dinner.id, organizer.id, organizer, '发起人无提案'), 404, PROPOSAL_NOT_FOUND, '发起人');
        assertCode(await postComment(dinner.id, memberB.id, organizer, '成员无提案'), 404, PROPOSAL_NOT_FOUND, '成员无提案');
        assertCode(await postComment(dinner.id, randomUUID(), organizer, '随机 id'), 404, PROPOSAL_NOT_FOUND, '随机 id');
        assertCode(await postComment(dinner.id, 'x'.repeat(64), organizer, '64 字符'), 404, PROPOSAL_NOT_FOUND, '64 字符');
        assertCode(await postComment(dinner.id, 'x'.repeat(65), organizer, '65 字符'), 404, PROPOSAL_NOT_FOUND, '65 字符');

        assert.equal((await saveProposal(dinner.id, memberA, { places: [], times: [] })).status, 200);
        assertCode(await postComment(dinner.id, memberA.id, organizer, '已清空'), 404, PROPOSAL_NOT_FOUND, '已清空');
        assert.equal(dinnerCommentCount(dinner.id), 0);
    });

    await test('发布：每份提案最多 100 条，满后 409 DINNER_COMMENT_FULL，删一条后可再发', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('百条上限') });
        await joinDinner(dinner.id, memberA);
        await saveProposal(dinner.id, memberA, { places: ['满'], times: [] });

        const old = new Date(Date.now() - 2 * DAY_MS).toISOString();
        const seeded = [];
        for (let i = 0; i < 99; i += 1) {
            seeded.push(seedComment(dinner.id, memberA.id, organizer.id, `预置-${i}`, old));
        }
        assert.equal(proposalCommentCount(dinner.id, memberA.id), 99);
        const hundredth = await postAndGet(dinner.id, memberA.id, memberA, '第 100 条');
        assert.equal(proposalCommentCount(dinner.id, memberA.id), 100);
        assertCode(await postComment(dinner.id, memberA.id, memberA, '第 101 条'), 409, FULL, '成员第 101 条');
        assertCode(await postComment(dinner.id, memberA.id, organizer, '发起人第 101 条'), 409, FULL, '发起人第 101 条');
        assert.equal(proposalCommentCount(dinner.id, memberA.id), 100);

        assert.equal((await deleteComment(dinner.id, seeded[0], organizer)).status, 200);
        assert.equal(proposalCommentCount(dinner.id, memberA.id), 99);
        assert.equal((await postComment(dinner.id, memberA.id, memberA, '补满')).status, 201);
        assert.equal(proposalCommentCount(dinner.id, memberA.id), 100);

        const detail = await getDetail(dinner.id, organizer);
        const comments = commentsOf(detail.data, memberA.id);
        assert.equal(comments.length, 100);
        assert.deepEqual(comments.map(comment => comment.id), [...comments.map(comment => comment.id)].sort((a, b) => a - b));
        assert.ok(comments.some(comment => comment.id === hundredth.id));
    });

    await test('发布：北京日 50 条现存评论额度（跨聚餐、删除返还、昨日与午夜边界）', async () => {
        const { start } = beijingDayWindow();
        const todayStamp = offset => new Date(Math.max(start + 1, Date.now() - offset * 1000)).toISOString();
        const yesterdayStamp = offset => new Date(start - DAY_MS + offset * 1000).toISOString();

        const first = await createDinner(organizer.token, { title: unique('额度甲') });
        const second = await createDinner(organizer.token, { title: unique('额度乙') });
        for (const dinner of [first, second]) {
            await joinDinner(dinner.id, quotaAuthor);
            await saveProposal(dinner.id, quotaAuthor, { places: ['额度'], times: [] });
        }

        let offset = 0;
        for (let i = 0; i < 25; i += 1) seedComment(first.id, quotaAuthor.id, quotaAuthor.id, `额度甲-${i}`, todayStamp(offset++));
        for (let i = 0; i < 24; i += 1) seedComment(second.id, quotaAuthor.id, quotaAuthor.id, `额度乙-${i}`, todayStamp(offset++));
        for (let i = 0; i < 10; i += 1) seedComment(first.id, quotaAuthor.id, quotaAuthor.id, `昨日-${i}`, yesterdayStamp(i));
        assert.equal(todayCount(quotaAuthor.id), 49);

        assert.equal((await postComment(first.id, quotaAuthor.id, quotaAuthor, '第 50 条')).status, 201);
        assert.equal(todayCount(quotaAuthor.id), 50);
        assertCode(await postComment(second.id, quotaAuthor.id, quotaAuthor, '跨聚餐第 51 条'), 429, QUOTA, '跨聚餐额度');
        assert.equal(todayCount(quotaAuthor.id), 50);

        const refundable = db._raw.prepare(`SELECT id FROM DinnerProposalComment
            WHERE author_id = ? AND created_at >= ? ORDER BY id LIMIT 1`)
            .get(quotaAuthor.id, new Date(start).toISOString()).id;
        assert.equal((await deleteComment(first.id, refundable, quotaAuthor)).status, 200);
        assert.equal(todayCount(quotaAuthor.id), 49);
        assert.equal((await postComment(second.id, quotaAuthor.id, quotaAuthor, '删除后补发')).status, 201);
        assert.equal(todayCount(quotaAuthor.id), 50);

        const yesterdayDinner = await createDinner(organizer.token, { title: unique('昨日额度') });
        await joinDinner(yesterdayDinner.id, yesterdayAuthor);
        await saveProposal(yesterdayDinner.id, yesterdayAuthor, { places: ['昨日'], times: [] });
        for (let i = 0; i < 50; i += 1) {
            seedComment(yesterdayDinner.id, yesterdayAuthor.id, yesterdayAuthor.id, `昨日满额-${i}`, yesterdayStamp(i));
        }
        assert.equal(todayCount(yesterdayAuthor.id), 0);
        assert.equal((await postComment(yesterdayDinner.id, yesterdayAuthor.id, yesterdayAuthor, '昨日不占今日')).status, 201);

        const midnightDinner = await createDinner(organizer.token, { title: unique('午夜额度') });
        await joinDinner(midnightDinner.id, midnightAuthor);
        await saveProposal(midnightDinner.id, midnightAuthor, { places: ['午夜'], times: [] });
        const midnight = new Date(start).toISOString();
        for (let i = 0; i < 50; i += 1) {
            seedComment(midnightDinner.id, midnightAuthor.id, midnightAuthor.id, `午夜满额-${i}`, midnight);
        }
        assert.equal(todayCount(midnightAuthor.id), 50);
        assertCode(await postComment(midnightDinner.id, midnightAuthor.id, midnightAuthor, '午夜后第 51 条'),
            429, QUOTA, '北京日午夜');
    });

    console.log('删除评论');

    await test('删除：未登录 401，私密无 key 404，非成员持 key 403；成员非作者 403', async () => {
        const publicDinner = await createDinner(organizer.token, { title: unique('删除公开') });
        await joinDinner(publicDinner.id, memberA);
        await saveProposal(publicDinner.id, memberA, { places: ['公开删除'], times: [] });
        const publicComment = await postAndGet(publicDinner.id, memberA.id, organizer, '公开评论');

        const privateDinner = await createDinner(organizer.token, {
            title: unique('删除私密'), visibility: 'private'
        });
        const key = privateDinner.share_key;
        await joinDinner(privateDinner.id, memberA, key);
        await saveProposal(privateDinner.id, memberA, { places: ['私密删除'], times: [] });
        const privateComment = await postAndGet(privateDinner.id, memberA.id, organizer, '私密评论', { key });

        assert.equal((await deleteComment(publicDinner.id, publicComment.id, undefined)).status, 401);
        assert.equal((await call('DELETE',
            `/dinners/${privateDinner.id}/comments/${privateComment.id}?key=${encodeURIComponent(key)}`)).status, 401);

        assertPrivateNotFound(await deleteComment(privateDinner.id, privateComment.id, undefined), '私密未登录无 key 删除');
        assertPrivateNotFound(await deleteComment(privateDinner.id, privateComment.id, outsider), '私密无 key 删除');
        assertPrivateNotFound(await deleteComment(privateDinner.id, privateComment.id, outsider,
            `?key=${'x'.repeat(key.length)}`), '私密错误 key 删除');
        assertPrivateNotFound(await deleteComment(privateDinner.id, 999999, outsider), '私密无 key 删除无效 id');
        assertCode(await deleteComment(privateDinner.id, privateComment.id, outsider, `?key=${encodeURIComponent(key)}`),
            403, FORBIDDEN, '私密持 key 路人删除');
        assertCode(await deleteComment(privateDinner.id, 999999, outsider, `?key=${encodeURIComponent(key)}`),
            403, FORBIDDEN, '私密持 key 路人删除无效 id');

        assertCode(await deleteComment(publicDinner.id, publicComment.id, outsider), 403, FORBIDDEN, '公开路人删除');
        assertCode(await deleteComment(publicDinner.id, 999999, outsider), 403, FORBIDDEN, '公开路人删除无效 id');
        assertCode(await deleteComment(publicDinner.id, publicComment.id, memberA), 403, FORBIDDEN, '成员删别人的评论');

        await joinDinner(privateDinner.id, memberB, key);
        assertCode(await deleteComment(privateDinner.id, privateComment.id, memberB), 403, FORBIDDEN, '私密成员删别人的评论');
        assert.equal(dinnerCommentCount(publicDinner.id), 1);
        assert.equal(dinnerCommentCount(privateDinner.id), 1);

        const adminDeleted = await deleteComment(privateDinner.id, privateComment.id, moderator);
        assert.equal(adminDeleted.status, 200, '管理员无 key 可删私密评论');
        assert.equal(adminDeleted.data.can_view_proposals, true);
        assert.equal(dinnerCommentCount(privateDinner.id), 0);
    });

    await test('删除：无效 commentId 与别的聚餐评论返回 404，重复删除返回 404', async () => {
        const first = await createDinner(organizer.token, { title: unique('删除非法甲') });
        const second = await createDinner(organizer.token, { title: unique('删除非法乙') });
        for (const dinner of [first, second]) {
            await joinDinner(dinner.id, memberA);
            await saveProposal(dinner.id, memberA, { places: ['非法'], times: [] });
        }
        const firstComment = await postAndGet(first.id, memberA.id, organizer, '第一场评论');
        const secondComment = await postAndGet(second.id, memberA.id, organizer, '第二场评论');

        for (const invalid of [0, -1, '1.5', '1e3', 'abc', '9007199254740992', ' 1', '+1']) {
            assertCode(await deleteComment(first.id, invalid, organizer), 404, 'DINNER_COMMENT_NOT_FOUND', `非法 id ${invalid}`);
        }
        assertCode(await deleteComment(first.id, secondComment.id, organizer), 404, 'DINNER_COMMENT_NOT_FOUND', '跨聚餐评论');
        assert.equal(dinnerCommentCount(first.id), 1);
        assert.equal(dinnerCommentCount(second.id), 1);

        assertCode(await deleteComment(first.id, 0, memberA), 404, 'DINNER_COMMENT_NOT_FOUND', '成员非法 id');
        assertCode(await deleteComment(first.id, 0, moderator), 404, 'DINNER_COMMENT_NOT_FOUND', '管理员非法 id');
        assert.equal((await deleteComment(first.id, firstComment.id, organizer)).status, 200);
        assertCode(await deleteComment(first.id, firstComment.id, organizer), 404, 'DINNER_COMMENT_NOT_FOUND', '重复删除');
        assert.equal(dinnerCommentCount(first.id), 0);
        assert.equal(dinnerCommentCount(second.id), 1);
    });

    await test('删除：管理员按管理员身份删除写审计，作者/发起人删除不写', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('审计') });
        await joinDinner(dinner.id, memberA);
        await saveProposal(dinner.id, memberA, { places: ['审计'], times: [] });

        const adminTarget = await postAndGet(dinner.id, memberA.id, memberA, '😀'.repeat(60));
        assert.equal((await deleteComment(dinner.id, adminTarget.id, moderator)).status, 200);
        let audits = auditsForDinner(dinner.id);
        assert.equal(audits.length, 1);
        assert.equal(audits[0].admin_id, moderator.id);
        assert.equal(audits[0].target_user_id, memberA.id);
        assert.deepEqual(audits[0].details, {
            dinner_id: dinner.id,
            comment_id: adminTarget.id,
            content: '😀'.repeat(50)
        });

        const organizerTarget = await postAndGet(dinner.id, memberA.id, memberA, '发起人删除');
        assert.equal((await deleteComment(dinner.id, organizerTarget.id, organizer)).status, 200);
        assert.equal(auditsForDinner(dinner.id).length, 1);

        const authorTarget = await postAndGet(dinner.id, memberA.id, memberA, '作者删除');
        assert.equal((await deleteComment(dinner.id, authorTarget.id, memberA)).status, 200);
        assert.equal(auditsForDinner(dinner.id).length, 1);

        const adminOrganized = await createDinner(moderator.token, { title: unique('管理员发起') });
        await joinDinner(adminOrganized.id, memberA);
        await saveProposal(adminOrganized.id, memberA, { places: ['管理员发起'], times: [] });
        const byMember = await postAndGet(adminOrganized.id, memberA.id, memberA, '管理员作为发起人删除');
        assert.equal((await deleteComment(adminOrganized.id, byMember.id, moderator)).status, 200);
        assert.equal(auditsForDinner(adminOrganized.id).length, 0, '发起人自己删不写审计');
    });

    await test('发布：重复提交同一正文会生成两条评论，重复删除同一条返回 404', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('重复提交') });
        await joinDinner(dinner.id, memberA);
        await saveProposal(dinner.id, memberA, { places: ['重复'], times: [] });
        const first = await postAndGet(dinner.id, memberA.id, organizer, '重复正文');
        const second = await postAndGet(dinner.id, memberA.id, organizer, '重复正文');
        assert.notEqual(first.id, second.id);
        assert.equal(dinnerCommentCount(dinner.id), 2);
        assert.equal((await deleteComment(dinner.id, first.id, organizer)).status, 200);
        assertCode(await deleteComment(dinner.id, first.id, organizer), 404, 'DINNER_COMMENT_NOT_FOUND', '重复删除');
        assert.equal(dinnerCommentCount(dinner.id), 1);
    });

    console.log('联动删除');

    await test('成员退出：删除本场作者评论、提案及其评论，其他聚餐评论保留', async () => {
        const first = await createDinner(organizer.token, { title: unique('退出级联甲') });
        const second = await createDinner(organizer.token, { title: unique('退出级联乙') });
        for (const dinner of [first, second]) {
            await joinDinner(dinner.id, memberA);
            await joinDinner(dinner.id, memberB);
            await saveProposal(dinner.id, memberA, { places: ['甲提案'], times: [] });
            await saveProposal(dinner.id, memberB, { places: ['乙提案'], times: [] });
        }

        const a1 = await postAndGet(first.id, memberA.id, organizer, '提案甲-发起人');
        const a2 = await postAndGet(first.id, memberA.id, memberB, '提案甲-乙');
        const b1 = await postAndGet(first.id, memberB.id, memberA, '提案乙-甲');
        const b2 = await postAndGet(first.id, memberB.id, memberB, '提案乙-乙');
        const own = await postAndGet(first.id, memberA.id, memberA, '提案甲-甲自己');
        const other1 = await postAndGet(second.id, memberB.id, memberA, '另一场-甲');
        const other2 = await postAndGet(second.id, memberA.id, organizer, '另一场-发起人');
        assert.ok(new Set([a1.id, a2.id, b1.id, b2.id, own.id]).size === 5);

        const left = await call('DELETE', `/dinners/${first.id}/participants/me`, { token: memberA.token });
        assert.equal(left.status, 200);
        assert.equal(left.data.can_view_proposals, false);
        assert.equal(left.data.can_comment, false);
        assert.deepEqual(db._raw.prepare('SELECT id FROM DinnerProposalComment WHERE dinner_id = ? ORDER BY id')
            .all(first.id).map(row => row.id), [b2.id]);
        assert.deepEqual(db._raw.prepare('SELECT id FROM DinnerProposalComment WHERE dinner_id = ? ORDER BY id')
            .all(second.id).map(row => row.id), [other1.id, other2.id]);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerProposal WHERE dinner_id = ? AND user_id = ?')
            .get(first.id, memberA.id).n, 0);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerProposal WHERE dinner_id = ? AND user_id = ?')
            .get(second.id, memberA.id).n, 1);

        const firstDetail = await getDetail(first.id, organizer);
        assert.equal(firstDetail.data.members.some(member => member.id === memberA.id), false);
        assert.deepEqual(commentsOf(firstDetail.data, memberB.id).map(comment => comment.id), [b2.id]);
        const secondDetail = await getDetail(second.id, organizer);
        assert.deepEqual(commentsOf(secondDetail.data, memberB.id).map(comment => comment.id), [other1.id]);
        assert.deepEqual(commentsOf(secondDetail.data, memberA.id).map(comment => comment.id), [other2.id]);
        assert.deepEqual(db._raw.pragma('foreign_key_check'), []);
    });

    await test('修改提案保留评论，清空提案删除该提案下全部评论', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('清空提案') });
        await joinDinner(dinner.id, memberA);
        await joinDinner(dinner.id, memberB);
        await saveProposal(dinner.id, memberA, { places: ['旧地点'], times: [] });
        await saveProposal(dinner.id, memberB, { places: ['乙地点'], times: [] });
        const onA = await postAndGet(dinner.id, memberA.id, organizer, '甲提案评论');
        const onB = await postAndGet(dinner.id, memberB.id, organizer, '乙提案评论');

        const revised = await saveProposal(dinner.id, memberA, { places: ['新地点'], times: [] });
        assert.deepEqual(commentsOf(revised.data, memberA.id).map(comment => comment.id), [onA.id]);
        assert.equal(db._raw.prepare('SELECT content FROM DinnerProposalComment WHERE id = ?').get(onA.id).content, '甲提案评论');

        const cleared = await saveProposal(dinner.id, memberA, { places: [], times: [] });
        assert.equal(membersProposal(cleared.data, memberA.id), null);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerProposalComment WHERE dinner_id = ? AND proposal_user_id = ?')
            .get(dinner.id, memberA.id).n, 0);
        assert.deepEqual(commentsOf(cleared.data, memberB.id).map(comment => comment.id), [onB.id]);
        assert.equal((await postComment(dinner.id, memberA.id, organizer, '清空后')).data.code, PROPOSAL_NOT_FOUND);
    });

    await test('删除聚餐：该聚餐的提案与评论级联清理，别的聚餐不受影响', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('删除聚餐') });
        const other = await createDinner(organizer.token, { title: unique('删除聚餐保留') });
        for (const target of [dinner, other]) {
            await joinDinner(target.id, memberA);
            await saveProposal(target.id, memberA, { places: ['级联'], times: [] });
            await postAndGet(target.id, memberA.id, organizer, '聚餐内评论');
        }

        assert.equal((await call('DELETE', `/dinners/${dinner.id}`, { token: organizer.token })).status, 200);
        for (const table of ['DinnerProposalComment', 'DinnerProposal', 'DinnerParticipant', 'DinnerEvent']) {
            const column = table === 'DinnerEvent' ? 'id' : 'dinner_id';
            assert.equal(db._raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(dinner.id).n, 0, table);
        }
        assert.equal(dinnerCommentCount(other.id), 1);
        assert.deepEqual(db._raw.pragma('foreign_key_check'), []);
    });

    await test('注销账号（DELETE FROM User）：作者评论、成员提案及提案评论一并删除', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('注销账号') });
        await joinDinner(dinner.id, memberA);
        await joinDinner(dinner.id, memberB);
        await saveProposal(dinner.id, memberA, { places: ['甲提案'], times: [] });
        await saveProposal(dinner.id, memberB, { places: ['乙提案'], times: [] });
        await postAndGet(dinner.id, memberA.id, organizer, '甲提案-发起人');
        await postAndGet(dinner.id, memberA.id, memberB, '甲提案-乙');
        await postAndGet(dinner.id, memberB.id, memberA, '乙提案-甲');
        const survives = await postAndGet(dinner.id, memberB.id, organizer, '乙提案-发起人');

        db._raw.prepare('DELETE FROM User WHERE id = ?').run(memberA.id);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerParticipant WHERE dinner_id = ? AND user_id = ?')
            .get(dinner.id, memberA.id).n, 0);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerProposal WHERE dinner_id = ? AND user_id = ?')
            .get(dinner.id, memberA.id).n, 0);
        assert.deepEqual(db._raw.prepare('SELECT id FROM DinnerProposalComment WHERE dinner_id = ? ORDER BY id')
            .all(dinner.id).map(row => row.id), [survives.id]);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerProposalComment WHERE author_id = ?').get(memberA.id).n, 0);
        assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM DinnerEvent WHERE id = ?').get(dinner.id).n, 1);
        assert.deepEqual(db._raw.pragma('foreign_key_check'), []);
    });

    console.log('并发');

    await test('并发发布：同一作者并发 60 条，最终当日现存评论不超过 50', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('并发额度') });
        await joinDinner(dinner.id, burstAuthor);
        await saveProposal(dinner.id, burstAuthor, { places: ['并发额度'], times: [] });
        assert.equal(todayCount(burstAuthor.id), 0);

        const results = await Promise.all(Array.from({ length: 60 }, (_, index) =>
            postComment(dinner.id, burstAuthor.id, burstAuthor, `并发额度-${index}`)));
        const success = results.filter(result => result.status === 201);
        const limited = results.filter(result => result.status === 429);
        assert.equal(results.every(result => result.status === 201 || result.status === 429), true,
            `出现意外状态：${statusSummary(results)}`);
        assert.equal(success.length, 50, `成功数：${success.length}，状态：${statusSummary(results)}`);
        assert.equal(limited.length, 10);
        assert.ok(limited.every(result => result.data.code === QUOTA));
        assert.equal(todayCount(burstAuthor.id), 50);
        assert.equal(dinnerCommentCount(dinner.id), 50);

        const detail = await getDetail(dinner.id, burstAuthor);
        const comments = commentsOf(detail.data, burstAuthor.id);
        assert.equal(comments.length, 50);
        assert.deepEqual(comments.map(comment => comment.id), [...comments.map(comment => comment.id)].sort((a, b) => a - b));
    });

    await test('并发发布：同一提案冲到 100 条以上，最终现存评论不超过 100', async () => {
        const dinner = await createDinner(organizer.token, { title: unique('并发上限') });
        await joinDinner(dinner.id, burstFullAuthor);
        await saveProposal(dinner.id, burstFullAuthor, { places: ['并发上限'], times: [] });
        const old = new Date(Date.now() - 2 * DAY_MS).toISOString();
        for (let i = 0; i < 95; i += 1) {
            seedComment(dinner.id, burstFullAuthor.id, organizer.id, `预置-${i}`, old);
        }
        assert.equal(todayCount(burstFullAuthor.id), 0);

        const results = await Promise.all(Array.from({ length: 10 }, (_, index) =>
            postComment(dinner.id, burstFullAuthor.id, burstFullAuthor, `冲满-${index}`)));
        const success = results.filter(result => result.status === 201);
        const full = results.filter(result => result.status === 409);
        assert.equal(results.every(result => result.status === 201 || result.status === 409), true,
            `出现意外状态：${statusSummary(results)}`);
        assert.equal(success.length, 5, `成功数：${success.length}，状态：${statusSummary(results)}`);
        assert.equal(full.length, 5);
        assert.ok(full.every(result => result.data.code === FULL));
        assert.equal(proposalCommentCount(dinner.id, burstFullAuthor.id), 100);
        assert.equal(todayCount(burstFullAuthor.id), 5);

        const detail = await getDetail(dinner.id, burstFullAuthor);
        const comments = commentsOf(detail.data, burstFullAuthor.id);
        assert.equal(comments.length, 100);
        assert.deepEqual(comments.map(comment => comment.id), [...comments.map(comment => comment.id)].sort((a, b) => a - b));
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
    if (server) {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
    try { db._raw.close(); } catch { /* already closed */ }
    fs.rmSync(directory, { recursive: true, force: true });
});
