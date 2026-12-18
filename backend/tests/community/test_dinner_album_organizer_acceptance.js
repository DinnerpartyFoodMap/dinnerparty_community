// 聚餐相册：发起人随时可以上传，其他成员仍是开始后 7 天内 —— 独立验收测试。
// 只按任务给出的接口和验收标准设计用例，不复用其他测试的实现细节。
// 覆盖：发起人四个时段上传/其他成员窗口/非成员与封禁；can_upload 与窗口字段；
// 开始前照片只给发起人与 manage_comments 管理员；is_organizer；开始前删除与审计；
// 纪念卡背景（开始前发起人可看、成员不可看）；额度（30/300/60）；地点聚餐开始前不出现。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { FakeRedis } = require('../helpers/fakeRedis');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dinner-organizer-acceptance-'));
Object.assign(process.env, {
    DB_FILE: path.join(directory, 'test.sqlite'),
    UPLOADS_DIR: path.join(directory, 'uploads'),
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false',
    IMAGE_STORAGE: 'local',
    OSS_PREFIX: 'food',
    OSS_PUBLIC_BASE_URL: '',
    ANTI_SCRAPE_MODE: 'off',
    JWT_SECRET: 'dinner-organizer-acceptance-synthetic-secret-32chars'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
require('../helpers/localRatingSummaries').useLocalRatingSummaries();

const { db, init } = require('../../infrastructure/database');
const { beijingClock, DAY_MS } = require('../../infrastructure/beijingClock');
const { setSessionStoreForTesting } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const storage = require('../../modules/media/services/imageStorage');
const dinners = require('../../modules/community/routes/dinners');
const places = require('../../modules/places/routes/places');
const users = require('../../modules/accounts/routes/users');

const sql = db._raw;
const sessions = createSessionStore(new FakeRedis());
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const future = (hours = 2) => new Date(Date.now() + hours * 3_600_000).toISOString();
const listKeyParam = key => `?key=${encodeURIComponent(key)}`;
const createBody = (title, extra = {}) => ({ title, start_time: future(2), ...extra });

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

function assertStatus(result, status, label = '') {
    assert.equal(result.status, status,
        `${label} 期望 ${status}，实际 ${result.status} ${JSON.stringify(result.data).slice(0, 300)}`);
}

function assertCode(result, status, code, label = '') {
    assertStatus(result, status, label);
    assert.equal(result.data?.code, code, `${label} 期望 code=${code}，实际 ${JSON.stringify(result.data)}`);
    assert.equal(typeof result.data?.error, 'string', `${label} 缺少 error 文案`);
    assert.match(result.data.error, /\p{Script=Han}/u, `${label} error 不是中文：${result.data.error}`);
}

function assertStatusWithChinese(result, status, label = '') {
    assertStatus(result, status, label);
    assert.equal(typeof result.data?.error, 'string', `${label} 缺少 error 文案`);
    assert.match(result.data.error, /\p{Script=Han}/u, `${label} error 不是中文：${result.data.error}`);
}

function form(fields, file, field) {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    if (file) body.append(field, new Blob([file], { type: 'image/png' }), 'upload.png');
    return body;
}

async function main() {
    init();
    setSessionStoreForTesting(sessions);

    async function makeUser(username, adminLevel = null) {
        const id = randomUUID();
        sql.prepare('INSERT INTO User (id, username, admin_level) VALUES (?, ?, ?)').run(id, username, adminLevel);
        const { sid } = await sessions.createSession(id);
        return { id, username, token: jwt.sign({ id, sid }, process.env.JWT_SECRET, { algorithm: 'HS256' }) };
    }

    const host = await makeUser('验收发起人');
    const member = await makeUser('验收参加者');
    const other = await makeUser('验收路人');
    const moderator = await makeUser('验收内容管理员', 'KOMACHI');
    const quotaMemberLimit = await makeUser('验收30张发起人');
    const quotaAlbumLimit = await makeUser('验收300张发起人');
    const quotaDailyLimit = await makeUser('验收每日额度发起人');
    const seedUploader = await makeUser('验收底数上传者');

    const app = express();
    app.use(cors(), express.json());
    app.use('/dinners', dinners);
    app.use('/api/dinners', dinners);
    app.use('/places', places);
    app.use('/users', users);
    const server = await new Promise(resolve => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, url, user, body) => {
        const headers = { Origin: 'https://frontend.test' };
        if (user) headers.Authorization = `Bearer ${user.token}`;
        if (body !== undefined && !(body instanceof FormData)) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        const response = await fetch(origin + url, { method, headers, body });
        const type = response.headers.get('content-type') || '';
        let data;
        if (type.includes('json')) data = await response.json();
        else if (type.startsWith('image/') || type.startsWith('application/octet-stream')) {
            data = Buffer.from(await response.arrayBuffer());
        } else data = await response.text();
        return { data, status: response.status, headers: response.headers };
    };

    const createRaw = (body, user = host) => call('POST', '/dinners', user, body);
    const createDinner = async (body, user = host) => {
        const result = await createRaw(body, user);
        assertStatus(result, 201, '创建聚餐');
        return result.data;
    };
    const detail = (id, user, key) => call('GET', `/dinners/${id}${key === undefined ? '' : listKeyParam(key)}`, user);
    const album = (id, user, key) => call('GET', `/dinners/${id}/album${key === undefined ? '' : listKeyParam(key)}`, user);
    const joinDinner = async (dinner, user) => {
        const result = await call('PUT', `/dinners/${dinner.id}/participants/me`, user,
            dinner.share_key ? { key: dinner.share_key } : {});
        assertStatus(result, 200, `加入聚餐 ${dinner.id}`);
        return result.data;
    };
    const postPhoto = (id, user, file, field = 'image') => call('POST', `/dinners/${id}/photos`, user, form({}, file, field));
    const deletePhoto = (id, photoId, user) => call('DELETE', `/dinners/${id}/photos/${photoId}`, user);
    const putCard = (id, user, fields) => call('PUT', `/dinners/${id}/card`, user, fields);
    const getBackground = (id, user, index = 0) => call('GET', `/dinners/${id}/card/background/${index}`, user);
    const startDinnerAt = (id, iso) => sql.prepare('UPDATE DinnerEvent SET start_time = ? WHERE id = ?').run(iso, id);
    const startHoursAgo = (id, hours) => startDinnerAt(id, new Date(Date.now() - hours * 3_600_000).toISOString());
    const seedPhoto = sql.prepare('INSERT INTO DinnerPhoto (dinner_id, uploader_id, url, created_at) VALUES (?, ?, ?, ?)');
    const photoCount = dinnerId => sql.prepare('SELECT COUNT(*) AS n FROM DinnerPhoto WHERE dinner_id = ?').get(dinnerId).n;
    const diskPath = url => {
        const name = storage.localUploadName(url);
        assert.ok(name, `不是本地图片地址：${url}`);
        return path.join(storage.LOCAL_UPLOAD_DIR, name);
    };
    const fileExists = url => fs.existsSync(diskPath(url));
    const assertGone = url => assert.equal(fileExists(url), false, `图片文件仍然存在：${url}`);

    const png = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#8a3b3b' } }).png().toBuffer();
    const jpeg = await sharp(png).jpeg().toBuffer();
    const gif = await sharp(png).gif().toBuffer();
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1);
    fs.mkdirSync(path.join(storage.LOCAL_UPLOAD_DIR, 'dinners'), { recursive: true });

    const insertPlace = sql.prepare(`INSERT INTO Place
        (name, longitude, latitude, exterior_images, creator_id, moderation_status) VALUES (?, ?, ?, ?, ?, ?)`);
    const placeId = Number(insertPlace.run('发起人验收餐厅', 121.47, 31.23, '[]', host.id, 'visible').lastInsertRowid);

    // 四个时段：未定时间 / 已定未开始 / 开始后 7 天内 / 开始 7 天后
    const periodDefs = [
        { key: 'undated', body: { start_time: null }, started: false, open: false },
        { key: 'before', body: { start_time: future(4) }, started: false, open: false },
        { key: 'open', body: { start_time: future(2) }, startHoursAgo: 2, started: true, open: true },
        { key: 'closed', body: { start_time: future(2) }, startHoursAgo: 24 * 8, started: true, open: false }
    ];
    const periods = [];
    for (const definition of periodDefs) {
        const priv = await createDinner(createBody(`时段-私密-${definition.key}`, {
            ...definition.body, visibility: 'private'
        }));
        const pub = await createDinner(createBody(`时段-公开-${definition.key}`, { ...definition.body }));
        await joinDinner(priv, member);
        await joinDinner(pub, member);
        if (definition.startHoursAgo) {
            startHoursAgo(priv.id, definition.startHoursAgo);
            startHoursAgo(pub.id, definition.startHoursAgo);
        }
        const startTime = definition.body.start_time === null
            ? null
            : definition.startHoursAgo
                ? new Date(Date.now() - definition.startHoursAgo * 3_600_000).toISOString()
                : priv.start_time;
        // 直接读回数据库里的开始时间，避免序列化差异影响 album_closes_at 比较
        const stored = sql.prepare('SELECT start_time FROM DinnerEvent WHERE id = ?').get(priv.id).start_time;
        const closes = stored ? new Date(Date.parse(stored.replace(' ', 'T').replace(/(?:Z|[+-]\d{2}:?\d{2})$/i, '') + 'Z') + 7 * DAY_MS).toISOString() : null;
        periods.push({ ...definition, priv, pub, startTime, stored, closes });
    }
    const periodByKey = key => periods.find(period => period.key === key);

    console.log('\n== 1. 详情与相册的上传权限和窗口字段 ==');

    await test('can_upload：发起人四个时段都是 true；其他成员只在窗口内 true；非成员/未登录/管理员 false', async () => {
        for (const period of periods) {
            const { priv, pub } = period;
            const hostDetail = await detail(priv.id, host);
            assertStatus(hostDetail, 200, `${period.key} 发起人详情`);
            assert.equal(hostDetail.data.is_organizer, true, `${period.key} 详情 is_organizer`);
            assert.equal(hostDetail.data.album.can_upload, true, `${period.key} 发起人详情 can_upload`);
            const hostAlbum = await album(priv.id, host);
            assertStatus(hostAlbum, 200, `${period.key} 发起人相册`);
            assert.equal(hostAlbum.data.is_organizer, true, `${period.key} 相册 is_organizer`);
            assert.equal(hostAlbum.data.can_upload, true, `${period.key} 发起人相册 can_upload`);
            assert.equal(hostAlbum.data.can_view_dinner, true, `${period.key} 发起人 can_view_dinner`);

            const memberDetail = await detail(priv.id, member);
            assertStatus(memberDetail, 200, `${period.key} 成员详情`);
            assert.equal(memberDetail.data.is_organizer, false, `${period.key} 成员详情 is_organizer`);
            assert.equal(memberDetail.data.album.can_upload, period.open, `${period.key} 成员详情 can_upload`);
            const memberAlbum = await album(priv.id, member);
            assertStatus(memberAlbum, 200, `${period.key} 成员相册`);
            assert.equal(memberAlbum.data.is_organizer, false, `${period.key} 成员相册 is_organizer`);
            assert.equal(memberAlbum.data.can_upload, period.open, `${period.key} 成员相册 can_upload`);

            for (const [label, viewer] of [['非成员', other], ['内容管理员非成员', moderator]]) {
                const publicDetail = await detail(pub.id, viewer);
                assertStatus(publicDetail, 200, `${period.key} ${label}公开详情`);
                assert.equal(publicDetail.data.is_organizer, false, `${period.key} ${label}详情 is_organizer`);
                assert.equal(publicDetail.data.album.can_upload, false, `${period.key} ${label}详情 can_upload`);
                const publicAlbum = await album(pub.id, viewer);
                assertStatus(publicAlbum, 200, `${period.key} ${label}公开相册`);
                assert.equal(publicAlbum.data.is_organizer, false, `${period.key} ${label}相册 is_organizer`);
                assert.equal(publicAlbum.data.can_upload, false, `${period.key} ${label}相册 can_upload`);
            }
            const moderatorPrivate = await detail(priv.id, moderator);
            assertStatus(moderatorPrivate, 200, `${period.key} 管理员私密详情`);
            assert.equal(moderatorPrivate.data.album.can_upload, false, `${period.key} 管理员私密详情 can_upload`);
            assert.equal(moderatorPrivate.data.is_organizer, false, `${period.key} 管理员私密详情 is_organizer`);
            const moderatorPrivateAlbum = await album(priv.id, moderator);
            assertStatus(moderatorPrivateAlbum, 200, `${period.key} 管理员私密相册`);
            assert.equal(moderatorPrivateAlbum.data.can_upload, false, `${period.key} 管理员私密相册 can_upload`);
            assert.equal(moderatorPrivateAlbum.data.is_organizer, false, `${period.key} 管理员私密相册 is_organizer`);

            const anonymousDetail = await detail(pub.id);
            assertStatus(anonymousDetail, 200, `${period.key} 未登录公开详情`);
            assert.equal(anonymousDetail.data.is_organizer, false);
            assert.equal(anonymousDetail.data.album.can_upload, false, `${period.key} 未登录详情 can_upload`);
            const anonymousAlbum = await album(pub.id);
            assertStatus(anonymousAlbum, 200, `${period.key} 未登录公开相册`);
            assert.equal(anonymousAlbum.data.is_organizer, false);
            assert.equal(anonymousAlbum.data.can_upload, false, `${period.key} 未登录相册 can_upload`);
        }
    });

    await test('has_started / album_open / album_closes_at 仍描述其他成员的窗口（未定时间 closes 为 null）', async () => {
        for (const period of periods) {
            for (const [label, viewer] of [['发起人', host], ['成员', member]]) {
                const detailView = await detail(period.priv.id, viewer);
                const albumView = await album(period.priv.id, viewer);
                for (const [where, payload] of [['详情', detailView.data], ['相册', albumView.data.dinner]]) {
                    assert.equal(payload.has_started, period.started, `${period.key} ${label}${where} has_started`);
                    assert.equal(payload.album_open, period.open, `${period.key} ${label}${where} album_open`);
                    if (period.key === 'undated') {
                        assert.equal(payload.album_closes_at, null, `${period.key} ${label}${where} album_closes_at`);
                    } else {
                        assert.equal(Date.parse(payload.album_closes_at), Date.parse(period.closes),
                            `${period.key} ${label}${where} album_closes_at`);
                    }
                }
            }
        }
    });

    console.log('\n== 2. 发起人上传四个时段都成功，其他成员仍受窗口限制 ==');

    await test('发起人上传：开始前、开始后、7 天后都 201；其他成员：409/409/201/409；非成员与管理员 403', async () => {
        for (const period of periods) {
            const hostPhoto = await postPhoto(period.priv.id, host, png);
            assertStatus(hostPhoto, 201, `${period.key} 发起人上传`);
            assert.equal(hostPhoto.data.can_delete, true, `${period.key} 发起人返回 can_delete`);
            assert.deepEqual(hostPhoto.data.uploader, { id: host.id, username: host.username });
            assert.match(hostPhoto.data.url, /^\/uploads\/dinners\//);
            assert.equal(fileExists(hostPhoto.data.url), true, `${period.key} 发起人上传文件存在`);

            const memberResult = await postPhoto(period.priv.id, member, png);
            if (period.open) {
                assertStatus(memberResult, 201, `${period.key} 成员上传`);
                assert.equal(fileExists(memberResult.data.url), true);
            } else {
                assertCode(memberResult, 409,
                    period.started ? 'DINNER_ALBUM_CLOSED' : 'DINNER_NOT_STARTED', `${period.key} 成员上传`);
            }
        }
        for (const period of periods) {
            for (const [label, user] of [['非成员', other], ['管理员', moderator]]) {
                assertCode(await postPhoto(period.pub.id, user, png), 403, 'DINNER_PHOTO_FORBIDDEN',
                    `${period.key} ${label}上传`);
            }
        }
        assertCode(await postPhoto(periodByKey('open').pub.id, undefined, png), 401, 'AUTH_REQUIRED', '未登录上传');
    });

    await test('重复提交同一张图各自生成新照片；缺图、错字段、GIF 400，超大 413，未知聚餐 404', async () => {
        const dinner = periodByKey('open').priv;
        const before = photoCount(dinner.id);
        const first = await postPhoto(dinner.id, host, png);
        const second = await postPhoto(dinner.id, host, png);
        assertStatus(first, 201, '第一次');
        assertStatus(second, 201, '重复上传');
        assert.notEqual(first.data.id, second.data.id);
        assert.notEqual(first.data.url, second.data.url);
        assert.equal(photoCount(dinner.id), before + 2);
        assert.equal(fileExists(first.data.url) && fileExists(second.data.url), true);

        assertCode(await call('POST', `/dinners/${dinner.id}/photos`, host, form({}, null)), 400, 'DINNER_IMAGE_INVALID', '缺图');
        assertCode(await postPhoto(dinner.id, host, png, 'file'), 400, 'DINNER_IMAGE_INVALID', '错字段名');
        assertCode(await postPhoto(dinner.id, host, gif), 400, 'DINNER_IMAGE_INVALID', 'GIF');
        assertCode(await postPhoto(dinner.id, host, huge), 413, 'DINNER_IMAGE_TOO_LARGE', '超大');
        assertCode(await postPhoto('99999999', host, png), 404, 'DINNER_NOT_FOUND', '未知聚餐');
        assert.equal(photoCount(dinner.id), before + 2, '失败的上传不应新增照片行');
    });

    await test('被封禁的发起人上传 403 AUTH_USER_BANNED，解禁后恢复', async () => {
        const dinner = await createDinner(createBody('封禁发起人', { visibility: 'private' }));
        await joinDinner(dinner, member);
        sql.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(host.id);
        try {
            assertCode(await postPhoto(dinner.id, host, png), 403, 'AUTH_USER_BANNED', '封禁发起人上传');
            assert.equal(photoCount(dinner.id), 0);
        } finally {
            sql.prepare('UPDATE User SET is_banned = 0 WHERE id = ?').run(host.id);
        }
        assertStatus(await postPhoto(dinner.id, host, png), 201, '解禁后上传');
    });

    await test('发起人受每人每场 30 张限制（第 30 张成功，第 31 张 409）', async () => {
        const dinner = await createDinner(createBody('发起人30张', { visibility: 'private' }), quotaMemberLimit);
        await joinDinner(dinner, member);
        const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();
        for (let index = 0; index < 29; index += 1) {
            seedPhoto.run(dinner.id, quotaMemberLimit.id, `https://seed.test/q30-${index}.png`, yesterday);
        }
        assertStatus(await postPhoto(dinner.id, quotaMemberLimit, png), 201, '第 30 张');
        assertCode(await postPhoto(dinner.id, quotaMemberLimit, png), 409, 'DINNER_PHOTO_LIMIT', '第 31 张');
        assert.equal(photoCount(dinner.id), 30);
    });

    await test('发起人受每场 300 张限制（第 300 张成功，第 301 张 409）', async () => {
        const dinner = await createDinner(createBody('发起人300张', { visibility: 'private' }), quotaAlbumLimit);
        await joinDinner(dinner, member);
        const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();
        for (let index = 0; index < 299; index += 1) {
            seedPhoto.run(dinner.id, seedUploader.id, `https://seed.test/q300-${index}.png`, yesterday);
        }
        assertStatus(await postPhoto(dinner.id, quotaAlbumLimit, png), 201, '第 300 张');
        assertCode(await postPhoto(dinner.id, quotaAlbumLimit, png), 409, 'DINNER_ALBUM_FULL', '第 301 张');
        assert.equal(photoCount(dinner.id), 300);
    });

    await test('发起人受每人每北京自然日 60 张限制（第 60 张成功，第 61 张 429）', async () => {
        const dinner = await createDinner(createBody('发起人每日60张', { visibility: 'private' }), quotaDailyLimit);
        await joinDinner(dinner, member);
        const now = new Date();
        const dayStart = new Date(now.getTime() - beijingClock(now).msOfDay).toISOString();
        sql.prepare('INSERT OR REPLACE INTO DinnerPhotoUploadDay (uploader_id, day_start, count) VALUES (?, ?, 59)')
            .run(quotaDailyLimit.id, dayStart);
        assertStatus(await postPhoto(dinner.id, quotaDailyLimit, png), 201, '第 60 张');
        assertCode(await postPhoto(dinner.id, quotaDailyLimit, png), 429, 'DINNER_PHOTO_DAILY_LIMIT', '第 61 张');
        assert.equal(photoCount(dinner.id), 1);
    });

    console.log('\n== 3. 开始前上传的照片只有发起人和管理员看得到 ==');

    const visPrivate = await createDinner(createBody('开始前可见性-私密', { visibility: 'private' }));
    await joinDinner(visPrivate, member);
    const visPublic = await createDinner(createBody('开始前可见性-公开'));
    await joinDinner(visPublic, member);
    const visPrivateDetail = (await detail(visPrivate.id, host)).data;
    const visPrivateShareKey = visPrivateDetail.share_key;
    const visPrivateAlbumKey = visPrivateDetail.album_key;
    const visFirst = await postPhoto(visPrivate.id, host, png);
    const visSecond = await postPhoto(visPrivate.id, host, jpeg);
    const visPublicPhoto = await postPhoto(visPublic.id, host, png);
    assertStatus(visFirst, 201);
    assertStatus(visSecond, 201);
    assertStatus(visPublicPhoto, 201);
    const expectedPrivatePhotos = [visSecond.data, visFirst.data];

    await test('开始前：发起人和 manage_comments 管理员在详情与相册看得到；其他成员/持密钥者/公众看到 0 张空列表', async () => {
        for (const [label, viewer] of [['发起人', host], ['内容管理员', moderator]]) {
            const detailView = await detail(visPrivate.id, viewer);
            assertStatus(detailView, 200, `${label}私密详情`);
            assert.equal(detailView.data.album.photo_count, 2, `${label}详情 photo_count`);
            assert.deepEqual(detailView.data.album.preview,
                expectedPrivatePhotos.map(({ id, url }) => ({ id, url })), `${label}详情 preview`);
            const albumView = await album(visPrivate.id, viewer);
            assertStatus(albumView, 200, `${label}私密相册`);
            assert.equal(albumView.data.total, 2, `${label}相册 total`);
            assert.deepEqual(albumView.data.photos.map(({ id, url }) => ({ id, url })),
                expectedPrivatePhotos.map(({ id, url }) => ({ id, url })), `${label}相册 photos`);
        }
        const memberDetail = await detail(visPrivate.id, member);
        assertStatus(memberDetail, 200, '成员详情');
        assert.equal(memberDetail.data.album.photo_count, 0);
        assert.deepEqual(memberDetail.data.album.preview, []);
        const memberAlbum = await album(visPrivate.id, member);
        assertStatus(memberAlbum, 200, '成员相册');
        assert.equal(memberAlbum.data.total, 0);
        assert.deepEqual(memberAlbum.data.photos, []);

        const shareDetail = await detail(visPrivate.id, other, visPrivateShareKey);
        assertStatus(shareDetail, 200, '分享密钥详情');
        assert.equal(shareDetail.data.album.photo_count, 0);
        assert.deepEqual(shareDetail.data.album.preview, []);
        const shareAlbum = await album(visPrivate.id, other, visPrivateShareKey);
        assertStatus(shareAlbum, 200, '分享密钥相册');
        assert.equal(shareAlbum.data.total, 0);
        assert.deepEqual(shareAlbum.data.photos, []);

        const albumKeyView = await album(visPrivate.id, other, visPrivateAlbumKey);
        assertStatus(albumKeyView, 200, '相册密钥相册');
        assert.equal(albumKeyView.data.can_view_dinner, false);
        assert.equal(albumKeyView.data.total, 0);
        assert.deepEqual(albumKeyView.data.photos, []);
        const albumKeyDetail = await detail(visPrivate.id, other, visPrivateAlbumKey);
        assertStatusWithChinese(albumKeyDetail, 404, '相册密钥不能看详情');

        const publicAnonymousDetail = await detail(visPublic.id);
        assertStatus(publicAnonymousDetail, 200, '公开未登录详情');
        assert.equal(publicAnonymousDetail.data.album.photo_count, 0);
        assert.deepEqual(publicAnonymousDetail.data.album.preview, []);
        const publicAnonymousAlbum = await album(visPublic.id);
        assertStatus(publicAnonymousAlbum, 200, '公开未登录相册');
        assert.equal(publicAnonymousAlbum.data.total, 0);
        assert.deepEqual(publicAnonymousAlbum.data.photos, []);

        const publicOtherDetail = await detail(visPublic.id, other);
        assert.equal(publicOtherDetail.data.album.photo_count, 0);
        const publicOtherAlbum = await album(visPublic.id, other);
        assert.equal(publicOtherAlbum.data.total, 0);
        assert.deepEqual(publicOtherAlbum.data.photos, []);

        // 开始前发起人自己上传的照片在详情和相册里完整可见
        const hostDetail = await detail(visPrivate.id, host);
        assert.equal(hostDetail.data.album.photo_count, 2);
        const hostAlbum = await album(visPrivate.id, host);
        assert.equal(hostAlbum.data.total, 2);
    });

    await test('开始时间一到：成员/分享密钥/相册密钥/公开访客都按原规则看到照片', async () => {
        startHoursAgo(visPrivate.id, 1);
        startHoursAgo(visPublic.id, 1);

        const memberDetail = await detail(visPrivate.id, member);
        assertStatus(memberDetail, 200);
        assert.equal(memberDetail.data.album.photo_count, 2);
        assert.deepEqual(memberDetail.data.album.preview.map(({ id }) => id), [visSecond.data.id, visFirst.data.id]);
        const memberAlbum = await album(visPrivate.id, member);
        assertStatus(memberAlbum, 200);
        assert.equal(memberAlbum.data.total, 2);
        assert.deepEqual(memberAlbum.data.photos.map(({ id }) => id), [visSecond.data.id, visFirst.data.id]);
        assert.ok(memberAlbum.data.photos.every(photo => photo.uploader?.id === host.id));

        const shareDetail = await detail(visPrivate.id, other, visPrivateShareKey);
        assertStatus(shareDetail, 200);
        assert.equal(shareDetail.data.album.photo_count, 2);
        const shareAlbum = await album(visPrivate.id, other, visPrivateShareKey);
        assertStatus(shareAlbum, 200);
        assert.equal(shareAlbum.data.total, 2);
        assert.deepEqual(shareAlbum.data.photos.map(({ id }) => id), [visSecond.data.id, visFirst.data.id]);

        const albumKeyView = await album(visPrivate.id, other, visPrivateAlbumKey);
        assertStatus(albumKeyView, 200);
        assert.equal(albumKeyView.data.total, 2);
        assert.ok(albumKeyView.data.photos.every(photo => !hasOwn(photo, 'uploader')));

        const moderatorAlbum = await album(visPrivate.id, moderator);
        assertStatus(moderatorAlbum, 200);
        assert.equal(moderatorAlbum.data.total, 2);

        const publicAnonymousDetail = await detail(visPublic.id);
        assertStatus(publicAnonymousDetail, 200);
        assert.equal(publicAnonymousDetail.data.album.photo_count, 1);
        assert.deepEqual(publicAnonymousDetail.data.album.preview, [{ id: visPublicPhoto.data.id, url: visPublicPhoto.data.url }]);
        const publicAnonymousAlbum = await album(visPublic.id);
        assertStatus(publicAnonymousAlbum, 200);
        assert.equal(publicAnonymousAlbum.data.total, 1);
        assert.equal(publicAnonymousAlbum.data.photos[0].id, visPublicPhoto.data.id);

        // 私密聚餐未登录且没有密钥仍然看不到相册
        assertCode(await album(visPrivate.id), 404, 'DINNER_ALBUM_NOT_FOUND', '私密未登录相册');
    });

    console.log('\n== 4. is_organizer ==');

    const orgPublic = await createDinner(createBody('is_organizer-公开'));
    await joinDinner(orgPublic, member);
    const orgPrivate = await createDinner(createBody('is_organizer-私密', { visibility: 'private' }));
    await joinDinner(orgPrivate, member);
    const orgPrivateDetail = (await detail(orgPrivate.id, host)).data;

    await test('GET 相册：发起人 true，成员/非成员/管理员/访客/未登录 false', async () => {
        for (const [label, viewer, key] of [
            ['发起人', host, undefined],
            ['成员', member, undefined],
            ['非成员', other, undefined],
            ['管理员', moderator, undefined],
            ['未登录', undefined, undefined],
            ['分享密钥', other, orgPrivateDetail.share_key],
            ['相册密钥', other, orgPrivateDetail.album_key]
        ]) {
            const publicView = await album(orgPublic.id, viewer, key === orgPrivateDetail.share_key ? undefined : key);
            assertStatus(publicView, 200, `${label}公开相册`);
            assert.equal(publicView.data.is_organizer, viewer === host, `${label}公开相册 is_organizer`);
            const privateView = await album(orgPrivate.id, viewer, key);
            if ((viewer === undefined || label === '非成员') && !key) {
                assertStatusWithChinese(privateView, 404, `${label}无密钥私密相册`);
                continue;
            }
            assertStatus(privateView, 200, `${label}私密相册`);
            assert.equal(privateView.data.is_organizer, viewer === host, `${label}私密相册 is_organizer`);
        }
    });

    console.log('\n== 5. 开始前删除照片与审计 ==');

    const delDinner = await createDinner(createBody('开始前删除', { visibility: 'private' }));
    await joinDinner(delDinner, member);

    await test('开始前：别人不能删，发起人删自己的、管理员删并记审计，返回相册带 is_organizer', async () => {
        const first = await postPhoto(delDinner.id, host, png);
        const second = await postPhoto(delDinner.id, host, jpeg);
        assertStatus(first, 201);
        assertStatus(second, 201);

        assertCode(await deletePhoto(delDinner.id, first.data.id, member), 403, 'DINNER_PHOTO_FORBIDDEN', '成员删发起人照片');
        assertCode(await deletePhoto(delDinner.id, first.data.id, other), 403, 'DINNER_PHOTO_FORBIDDEN', '非成员删照片');
        assert.equal(photoCount(delDinner.id), 2);

        const byHost = await deletePhoto(delDinner.id, first.data.id, host);
        assertStatus(byHost, 200, '发起人删除');
        assert.equal(byHost.data.is_organizer, true);
        assert.equal(byHost.data.can_upload, true);
        assert.equal(byHost.data.total, 1);
        assert.deepEqual(byHost.data.photos.map(({ id }) => id), [second.data.id]);
        assertGone(first.data.url);
        assert.equal(fileExists(second.data.url), true);
        assertCode(await deletePhoto(delDinner.id, first.data.id, host), 404, 'DINNER_PHOTO_NOT_FOUND', '重复删除');

        const byModerator = await deletePhoto(delDinner.id, second.data.id, moderator);
        assertStatus(byModerator, 200, '管理员删除');
        assert.equal(byModerator.data.is_organizer, false);
        assert.equal(byModerator.data.can_upload, false);
        assert.equal(byModerator.data.total, 0);
        assert.deepEqual(byModerator.data.photos, []);
        assertGone(second.data.url);
        const audit = sql.prepare("SELECT target_user_id, details FROM AdminAudit WHERE action = 'delete-dinner-photo' ORDER BY rowid DESC LIMIT 1").get();
        assert.equal(audit.target_user_id, host.id);
        assert.deepEqual(JSON.parse(audit.details), { dinner_id: delDinner.id, photo_id: second.data.id });
    });

    await test('DELETE 返回的相册：成员在窗口内删自己的照片 is_organizer false，发起人删自己的 true', async () => {
        const started = await createDinner(createBody('删除返回相册', { visibility: 'private' }));
        await joinDinner(started, member);
        startHoursAgo(started.id, 1);
        const hostPhoto = await postPhoto(started.id, host, png);
        const memberPhoto = await postPhoto(started.id, member, jpeg);
        assertStatus(hostPhoto, 201);
        assertStatus(memberPhoto, 201);
        const memberDelete = await deletePhoto(started.id, memberPhoto.data.id, member);
        assertStatus(memberDelete, 200);
        assert.equal(memberDelete.data.is_organizer, false);
        assert.equal(memberDelete.data.can_upload, true);
        assert.deepEqual(memberDelete.data.photos.map(({ id }) => id), [hostPhoto.data.id]);
        assertGone(memberPhoto.data.url);
        const hostDelete = await deletePhoto(started.id, hostPhoto.data.id, host);
        assertStatus(hostDelete, 200);
        assert.equal(hostDelete.data.is_organizer, true);
        assert.equal(hostDelete.data.total, 0);
        assertGone(hostPhoto.data.url);
    });

    console.log('\n== 6. 纪念卡与开始前的照片 ==');

    const cardDinner = await createDinner(createBody('开始前纪念卡', { visibility: 'private' }));
    await joinDinner(cardDinner, member);
    const cardPhotoA = await postPhoto(cardDinner.id, host, png);
    const cardPhotoB = await postPhoto(cardDinner.id, host, jpeg);
    assertStatus(cardPhotoA, 201);
    assertStatus(cardPhotoB, 201);

    await test('开始前上传的照片可作为纪念卡背景，发起人看背景 200、其他成员 404，开始后成员 200', async () => {
        const saved = await putCard(cardDinner.id, host, {
            style: 'frame', title: '开始前的纪念卡', description: '提前准备',
            background_photo_ids: [cardPhotoA.data.id, cardPhotoB.data.id]
        });
        assertStatus(saved, 200, '保存纪念卡');
        const card = saved.data.memorial_card;
        assert.deepEqual(card.background_photo_ids, [cardPhotoA.data.id, cardPhotoB.data.id]);
        assert.deepEqual(card.backgrounds.map(({ source }) => source), ['album', 'album']);
        assert.match(card.backgrounds[0].url, /\/dinners\/\d+\/card\/background\/0\?v=/);

        const hostView = await detail(cardDinner.id, host);
        assert.deepEqual(hostView.data.memorial_card.background_photo_ids, [cardPhotoA.data.id, cardPhotoB.data.id]);
        const memberBefore = await detail(cardDinner.id, member);
        assert.equal(hasOwn(memberBefore.data, 'memorial_card'), false, '开始前成员不应看到纪念卡');

        // 重复提交同一份设置是幂等的
        const repeated = await putCard(cardDinner.id, host, {
            style: 'frame', title: '开始前的纪念卡', description: '提前准备',
            background_photo_ids: [cardPhotoA.data.id, cardPhotoB.data.id]
        });
        assertStatus(repeated, 200, '重复保存纪念卡');
        assert.deepEqual(repeated.data.memorial_card.background_photo_ids, [cardPhotoA.data.id, cardPhotoB.data.id]);

        const foreign = await createDinner(createBody('别的聚餐'));
        const foreignPhoto = await postPhoto(foreign.id, host, png);
        assertStatus(foreignPhoto, 201);
        assertCode(await putCard(cardDinner.id, host, {
            style: 'fade', background_photo_ids: [foreignPhoto.data.id]
        }), 400, 'DINNER_CARD_INVALID', '其他聚餐的照片');
        assertCode(await putCard(cardDinner.id, member, { style: 'fade' }), 403, 'DINNER_CARD_FORBIDDEN', '成员改卡');

        for (const [label, viewer] of [['发起人', host]]) {
            const result = await call('GET', card.backgrounds[0].url, viewer);
            assertStatus(result, 200, `${label}背景`);
            assert.match(result.headers.get('content-type'), /image\/jpeg/);
            assert.ok((await sharp(result.data).metadata()).width <= 1080);
        }
        for (const [label, viewer] of [['成员', member], ['管理员', moderator], ['非成员', other], ['未登录', undefined]]) {
            const result = await call('GET', card.backgrounds[0].url, viewer);
            assertCode(result, 404, 'DINNER_CARD_BACKGROUND_NOT_FOUND', `${label}开始前背景`);
        }

        startHoursAgo(cardDinner.id, 1);
        const memberAfterView = await detail(cardDinner.id, member);
        assert.deepEqual(memberAfterView.data.memorial_card.background_photo_ids, [cardPhotoA.data.id, cardPhotoB.data.id]);
        for (const [label, viewer] of [['发起人', host], ['成员', member]]) {
            const result = await call('GET', card.backgrounds[0].url, viewer);
            assertStatus(result, 200, `${label}开始后背景`);
            assert.match(result.headers.get('content-type'), /image\/jpeg/);
        }
        const secondBackground = await call('GET', card.backgrounds[1].url, member);
        assertStatus(secondBackground, 200, '成员开始后第二张背景');
    });

    console.log('\n== 7. 地点下的聚餐：开始前不出现 ==');

    await test('关联地点、有别人加入但还没开始的聚餐，即使发起人传了照片也不出现在地点聚餐列表和 dinner_count', async () => {
        const dinner = await createDinner(createBody('地点下未开始聚餐', {
            visibility: 'public', place_name: '发起人验收餐厅', place_id: placeId
        }));
        await joinDinner(dinner, member);
        const photo = await postPhoto(dinner.id, host, png);
        assertStatus(photo, 201);

        for (const [label, viewer] of [['发起人', host], ['成员', member], ['非成员', other], ['未登录', undefined]]) {
            const list = await call('GET', `/places/${placeId}/dinners?limit=20`, viewer);
            assertStatus(list, 200, `${label}地点聚餐列表`);
            assert.equal(list.data.total, 0, `${label}地点聚餐 total`);
            assert.deepEqual(list.data.items, [], `${label}地点聚餐 items`);
            const placeDetail = await call('GET', `/places/${placeId}`, viewer);
            assertStatus(placeDetail, 200, `${label}地点详情`);
            assert.equal(placeDetail.data.dinner_count, 0, `${label}地点 dinner_count`);
        }

        startHoursAgo(dinner.id, 1);
        for (const [label, viewer] of [['发起人', host], ['成员', member], ['非成员', other], ['未登录', undefined]]) {
            const list = await call('GET', `/places/${placeId}/dinners?limit=20`, viewer);
            assertStatus(list, 200, `${label}开始后地点聚餐列表`);
            assert.equal(list.data.total, 1, `${label}开始后地点聚餐 total`);
            assert.equal(list.data.items.length, 1);
            assert.equal(list.data.items[0].id, dinner.id);
            assert.equal(list.data.items[0].photo_count, 1);
            assert.equal(list.data.items[0].cover_url, photo.data.url);
            const placeDetail = await call('GET', `/places/${placeId}`, viewer);
            assertStatus(placeDetail, 200, `${label}开始后地点详情`);
            assert.equal(placeDetail.data.dinner_count, 1, `${label}开始后地点 dinner_count`);
        }
    });

    try {
        console.log(`\n结果：通过 ${passed}，失败 ${failures.length}`);
        for (const { name, error } of failures) {
            console.log(`\nFAIL ${name}\n  ${String(error.message).split('\n').slice(0, 4).join('\n  ')}`);
        }
        if (failures.length) process.exitCode = 1;
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        db.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
    try { db.close(); } catch { /* ignore */ }
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* ignore */ }
});
