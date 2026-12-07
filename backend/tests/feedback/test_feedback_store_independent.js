'use strict';

// Independent acceptance checks for the feedback store/service slice.
//
// test_feedback.js already covers the HTTP form, validation, image encoding,
// permissions, audit-failure rollback (without checking the screenshot rows),
// the 11th-per-day 429 and account-deletion cascade. This file focuses on the
// remaining contract: a mid-write image failure must leave neither feedback nor
// image rows; the per-user limit is per user and leaves no rejected row; the
// admin list combines status/type filters, pages and global counts correctly;
// images stay attached to their own feedback in upload order; audit rollback
// preserves the screenshot bytes.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const sharp = require('sharp');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-feedback-independent-'));
process.env.DB_FILE = path.join(temp, 'test.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.JWT_SECRET = 'independent-feedback-store-test-secret-0123456789abcdef';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init, client } = require('../../infrastructure/database');
const logger = require('../../infrastructure/logger');
const feedback = require('../../modules/feedback/services/feedbackService');
const feedbackStore = require('../../modules/feedback/stores/feedbackStore');

const sql = db._raw;
const results = [];

async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`ok ${results.length} - ${name}`);
    } catch (error) {
        results.push({ name, ok: false, error });
        console.log(`not ok ${results.length} - ${name}`);
        console.log(`  ${String(error && error.stack || error).split('\n').join('\n  ')}`);
    }
}

function user(name, qq = null) {
    const id = randomUUID();
    sql.prepare('INSERT INTO User (id, username, password, qq) VALUES (?, ?, ?, ?)').run(id, name, 'unused', qq);
    return id;
}

function feedbackRow({
    userId,
    type = 'bug',
    content = '反馈内容',
    status = 'open',
    handledBy = null,
    handledTime = null,
    createdTime = null
}) {
    const info = sql.prepare(`INSERT INTO UserFeedback
        (user_id, type, content, status, handled_by, handled_time, created_time)
        VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))`).run(
        userId, type, content, status, handledBy, handledTime, createdTime
    );
    return Number(info.lastInsertRowid);
}

function imageRow(feedbackId, position, data, width = 10, height = 20, id = randomUUID()) {
    sql.prepare(`INSERT INTO UserFeedbackImage (id, feedback_id, position, data, width, height)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, feedbackId, position, data, width, height);
    return id;
}

function imageSnapshot(feedbackId) {
    return sql.prepare(`SELECT id, feedback_id, position, data, width, height
        FROM UserFeedbackImage WHERE feedback_id = ? ORDER BY position`).all(feedbackId)
        .map(row => ({ ...row, data: Buffer.from(row.data) }));
}

function imageCountForUser(userId) {
    return sql.prepare(`SELECT COUNT(*) AS n FROM UserFeedbackImage i
        JOIN UserFeedback f ON f.id = i.feedback_id WHERE f.user_id = ?`).get(userId).n;
}

(async () => {
    init();

    await test('an image insert failure rolls back the feedback row and every image', async () => {
        const owner = user('image-failure-owner');
        const png = await sharp({
            create: { width: 12, height: 8, channels: 4, background: '#e2789f' }
        }).png().toBuffer();
        sql.exec('DROP TRIGGER IF EXISTS fail_feedback_image_write');
        sql.exec(`CREATE TRIGGER fail_feedback_image_write
            BEFORE INSERT ON UserFeedbackImage
            WHEN NEW.position = 1
            BEGIN
                SELECT RAISE(ABORT, 'forced image write failure');
            END`);
        try {
            assert.equal(imageCountForUser(owner), 0);
            await assert.rejects(
                feedback.submitFeedback({
                    userId: owner,
                    body: { type: 'bug', content: '图片写到一半失败' },
                    files: [{ buffer: png }, { buffer: png }],
                    userAgent: 'independent-test'
                }),
                /forced image write failure|constraint/i
            );
            assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM UserFeedback WHERE user_id = ?').get(owner).n, 0);
            assert.equal(imageCountForUser(owner), 0);
        } finally {
            sql.exec('DROP TRIGGER IF EXISTS fail_feedback_image_write');
        }

        const id = await feedback.submitFeedback({
            userId: owner,
            body: { type: 'bug', content: '重试成功' },
            files: [{ buffer: png }, { buffer: png }],
            userAgent: 'independent-test'
        });
        assert.ok(Number.isInteger(id));
        assert.equal(imageCountForUser(owner), 2, 'a failed image write must not poison later submissions');
    });

    await test('the 24h limit is per user and a rejected submission writes nothing', async () => {
        const limited = user('feedback-limited');
        const other = user('feedback-other');
        for (let i = 0; i < feedback.LIMITS.perDay; i += 1) {
            feedbackRow({ userId: limited, type: 'other', content: `第 ${i + 1} 条` });
        }
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM UserFeedback WHERE user_id = ?').get(limited).n, 10);
        await assert.rejects(
            feedback.submitFeedback({ userId: limited, body: { type: 'other', content: '第 11 条' } }),
            error => error instanceof feedback.FeedbackError && error.status === 429
        );
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM UserFeedback WHERE user_id = ?').get(limited).n, 10, 'rejected row must not be written');
        assert.equal(client.read(tx => feedbackStore.countRecentFeedback(tx, limited)), 10);

        const otherId = await feedback.submitFeedback({ userId: other, body: { type: 'bug', content: '别的住民不受影响' } });
        assert.ok(Number.isInteger(otherId));
        assert.equal(client.read(tx => feedbackStore.countRecentFeedback(tx, other)), 1);

        sql.prepare("UPDATE UserFeedback SET created_time = datetime('now', '-25 hours') WHERE user_id = ?").run(limited);
        assert.equal(client.read(tx => feedbackStore.countRecentFeedback(tx, limited)), 0);
        const laterId = await feedback.submitFeedback({ userId: limited, body: { type: 'other', content: '隔天再来' } });
        assert.ok(Number.isInteger(laterId));
        assert.equal(client.read(tx => feedbackStore.countRecentFeedback(tx, limited)), 1);
    });

    await test('admin list filters every status/type combination, pages, and keeps global counts', () => {
        sql.prepare('DELETE FROM UserFeedback').run();
        const ownerA = user('list-owner-a', '20001');
        const ownerB = user('list-owner-b', '20002');
        const handler = user('list-handler');

        const rows = [
            { id: feedbackRow({ userId: ownerA, type: 'bug', content: 'a-open-bug' }), user: ownerA, type: 'bug', status: 'open' },
            { id: feedbackRow({ userId: ownerB, type: 'suggestion', content: 'b-open-suggestion' }), user: ownerB, type: 'suggestion', status: 'open' },
            { id: feedbackRow({ userId: ownerA, type: 'bug', content: 'a-resolved-bug', status: 'resolved', handledBy: handler, handledTime: '2026-01-01 00:00:00' }), user: ownerA, type: 'bug', status: 'resolved' },
            { id: feedbackRow({ userId: ownerB, type: 'report', content: 'b-resolved-report', status: 'resolved', handledBy: handler, handledTime: '2026-01-01 00:00:01' }), user: ownerB, type: 'report', status: 'resolved' },
            { id: feedbackRow({ userId: ownerA, type: 'other', content: 'a-open-other' }), user: ownerA, type: 'other', status: 'open' },
            { id: feedbackRow({ userId: ownerB, type: 'account', content: 'b-resolved-account', status: 'resolved', handledBy: handler, handledTime: '2026-01-01 00:00:02' }), user: ownerB, type: 'account', status: 'resolved' },
            { id: feedbackRow({ userId: ownerA, type: 'report', content: 'a-open-report' }), user: ownerA, type: 'report', status: 'open' }
        ];
        const expectedIds = (status, type) => rows
            .filter(row => (status === 'all' || row.status === status) && (!type || row.type === type))
            .map(row => row.id)
            .sort((a, b) => b - a);

        for (const status of ['open', 'resolved', 'all']) {
            for (const type of feedback.FEEDBACK_TYPES) {
                const page = feedback.listFeedback({ status, type, page: 1, pageSize: 50 });
                assert.deepEqual(page.items.map(item => item.id), expectedIds(status, type), `${status}/${type}`);
                assert.equal(page.total, expectedIds(status, type).length, `${status}/${type} total`);
                assert.equal(page.page, 1);
                assert.equal(page.pageSize, 50);
                assert.deepEqual(page.counts, { open: 4, resolved: 3 }, `${status}/${type} global counts`);
                assert.deepEqual(page.items.map(item => item.images), page.items.map(() => []));
            }
        }

        const allTypes = feedback.listFeedback({ status: 'all', type: '', page: 1, pageSize: 20 });
        assert.equal(allTypes.total, 7);
        assert.deepEqual(allTypes.items.map(item => item.id), expectedIds('all', ''));
        assert.equal(allTypes.items.find(item => item.id === rows[3].id).username, 'list-owner-b');
        assert.equal(allTypes.items.find(item => item.id === rows[3].id).qq, '20002');
        assert.equal(allTypes.items.find(item => item.id === rows[3].id).handler_username, 'list-handler');
        assert.ok(allTypes.items.find(item => item.id === rows[3].id).handled_time);
        assert.equal(allTypes.items.find(item => item.id === rows[0].id).handled_time, null);

        const page1 = feedback.listFeedback({ status: 'all', page: 1, pageSize: 3 });
        const page2 = feedback.listFeedback({ status: 'all', page: 2, pageSize: 3 });
        const page3 = feedback.listFeedback({ status: 'all', page: 3, pageSize: 3 });
        const page4 = feedback.listFeedback({ status: 'all', page: 4, pageSize: 3 });
        assert.deepEqual(page1.items.map(item => item.id), expectedIds('all', '').slice(0, 3));
        assert.deepEqual(page2.items.map(item => item.id), expectedIds('all', '').slice(3, 6));
        assert.deepEqual(page3.items.map(item => item.id), expectedIds('all', '').slice(6, 9));
        assert.deepEqual(page4.items, []);
        assert.equal(page4.total, 7);
        assert.deepEqual(
            [...page1.items, ...page2.items, ...page3.items].map(item => item.id).sort((a, b) => a - b),
            rows.map(row => row.id).sort((a, b) => a - b)
        );

        assert.equal(feedback.listFeedback({ status: 'all', pageSize: 100 }).pageSize, 50);
        assert.equal(feedback.listFeedback({ status: 'all', pageSize: 0 }).pageSize, 20);
        assert.equal(feedback.listFeedback({ status: 'all', pageSize: -5 }).pageSize, 1);
        assert.equal(feedback.listFeedback({ status: 'all', page: 0 }).page, 1);
        assert.equal(feedback.listFeedback({ status: 'all', page: -3 }).page, 1);
    });

    await test('each feedback only exposes its own images, ordered by position', () => {
        sql.prepare('DELETE FROM UserFeedback').run();
        const ownerA = user('images-owner-a');
        const ownerB = user('images-owner-b');
        const a = feedbackRow({ userId: ownerA, content: 'with-two-images' });
        const b = feedbackRow({ userId: ownerB, content: 'with-one-image' });
        const c = feedbackRow({ userId: ownerA, content: 'without-images' });
        const aFirst = imageRow(a, 0, Buffer.from('a-zero'), 33, 44);
        const aSecond = imageRow(a, 1, Buffer.from('a-one'), 11, 22);
        const bOnly = imageRow(b, 0, Buffer.from('b-zero'), 55, 66);

        const listed = feedback.listFeedback({ status: 'all', pageSize: 50 });
        const byId = new Map(listed.items.map(item => [item.id, item]));
        assert.deepEqual(byId.get(a).images.map(image => image.id), [aFirst, aSecond]);
        assert.deepEqual(byId.get(a).images, [
            { id: aFirst, width: 33, height: 44 },
            { id: aSecond, width: 11, height: 22 }
        ]);
        assert.deepEqual(byId.get(b).images, [{ id: bOnly, width: 55, height: 66 }]);
        assert.deepEqual(byId.get(c).images, []);
        for (const item of listed.items) {
            for (const image of item.images) {
                assert.deepEqual(Object.keys(image).sort(), ['height', 'id', 'width']);
                assert.equal(image.feedback_id, undefined);
                assert.equal(image.position, undefined);
                assert.equal(image.data, undefined);
            }
        }

        assert.deepEqual(Buffer.from(feedback.getImage(aFirst).data), Buffer.from('a-zero'));
        assert.deepEqual(Buffer.from(feedback.getImage(aSecond).data), Buffer.from('a-one'));
        assert.deepEqual(Buffer.from(feedback.getImage(bOnly).data), Buffer.from('b-zero'));
        assert.equal(feedback.getImage('missing-image'), undefined);
    });

    await test('status/delete audits use request context and rollback keeps the screenshot bytes', () => {
        const owner = user('audit-owner');
        const admin = user('audit-admin');
        const id = feedbackRow({ userId: owner, type: 'bug', content: 'audit target' });
        const imageId = imageRow(id, 0, Buffer.from('screenshot-before-rollback'), 128, 256);
        const beforeImage = imageSnapshot(id);

        const resolved = logger.runWithContext({ ip: '203.0.113.7', requestId: 'req-feedback-context' }, () =>
            feedback.setFeedbackStatus({ id, status: 'resolved', adminId: admin })
        );
        assert.equal(resolved, true);
        let row = sql.prepare('SELECT * FROM UserFeedback WHERE id = ?').get(id);
        assert.equal(row.status, 'resolved');
        assert.equal(row.handled_by, admin);
        assert.ok(row.handled_time);
        let audit = sql.prepare('SELECT * FROM AdminAudit WHERE action = ? ORDER BY id DESC LIMIT 1').get('resolve-feedback');
        assert.equal(audit.admin_id, admin);
        assert.equal(audit.target_user_id, owner);
        assert.equal(audit.ip, '203.0.113.7');
        assert.equal(audit.request_id, 'req-feedback-context');
        assert.deepEqual(JSON.parse(audit.details), { feedback_id: id, type: 'bug' });

        const reopened = logger.runWithContext({ ip: '203.0.113.8', requestId: 'req-feedback-reopen' }, () =>
            feedback.setFeedbackStatus({ id, status: 'open', adminId: admin })
        );
        assert.equal(reopened, true);
        row = sql.prepare('SELECT * FROM UserFeedback WHERE id = ?').get(id);
        assert.equal(row.status, 'open');
        assert.equal(row.handled_by, null);
        assert.equal(row.handled_time, null);
        audit = sql.prepare('SELECT * FROM AdminAudit WHERE action = ? ORDER BY id DESC LIMIT 1').get('reopen-feedback');
        assert.equal(audit.target_user_id, owner);
        assert.equal(audit.ip, '203.0.113.8');
        assert.equal(audit.request_id, 'req-feedback-reopen');
        assert.deepEqual(JSON.parse(audit.details), { feedback_id: id, type: 'bug' });

        // Put it back into the resolved state so an audit failure while reopening
        // is observable: the row must stay resolved.
        assert.equal(logger.runWithContext({ ip: '203.0.113.9', requestId: 'req-feedback-resolved-again' }, () =>
            feedback.setFeedbackStatus({ id, status: 'resolved', adminId: admin })
        ), true);
        const resolvedRow = sql.prepare('SELECT status, handled_by, handled_time FROM UserFeedback WHERE id = ?').get(id);
        const auditCount = sql.prepare('SELECT COUNT(*) AS n FROM AdminAudit').get().n;

        sql.exec('DROP TRIGGER IF EXISTS fail_feedback_audit_independent');
        sql.exec(`CREATE TRIGGER fail_feedback_audit_independent
            BEFORE INSERT ON AdminAudit
            BEGIN
                SELECT RAISE(ABORT, 'forced audit failure');
            END`);
        try {
            assert.throws(
                () => feedback.setFeedbackStatus({ id, status: 'open', adminId: admin }),
                /forced audit failure|constraint/i
            );
            assert.deepEqual(sql.prepare('SELECT status, handled_by, handled_time FROM UserFeedback WHERE id = ?').get(id), resolvedRow);
            assert.deepEqual(imageSnapshot(id), beforeImage);

            assert.throws(
                () => feedback.removeFeedback({ id, adminId: admin }),
                /forced audit failure|constraint/i
            );
            assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM UserFeedback WHERE id = ?').get(id).n, 1);
            assert.deepEqual(imageSnapshot(id), beforeImage);
            assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM AdminAudit').get().n, auditCount);
        } finally {
            sql.exec('DROP TRIGGER IF EXISTS fail_feedback_audit_independent');
        }

        assert.equal(feedback.setFeedbackStatus({ id: 999999, status: 'resolved', adminId: admin }), false);
        assert.equal(feedback.removeFeedback({ id: 999999, adminId: admin }), false);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM AdminAudit').get().n, auditCount);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM UserFeedbackImage WHERE id = ?').get(imageId).n, 1);
    });

    const passed = results.filter(item => item.ok).length;
    console.log(`\n${passed}/${results.length} feedback store acceptance cases passed.`);
    if (passed !== results.length) {
        for (const item of results.filter(entry => !entry.ok)) {
            console.error(`FAILED: ${item.name}`);
            console.error(String(item.error && item.error.message || item.error));
        }
        process.exitCode = 1;
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    try { sql.close(); } catch (error) { /* ignore */ }
    fs.rmSync(temp, { recursive: true, force: true });
});
