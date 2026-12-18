// 聚餐纪念卡 + 聚餐相册 + 地点下的聚餐：独立验收测试。
// 只按任务给出的接口与验收标准设计用例，不复用 test_dinner_album.js 的实现细节。
// 覆盖：创建与地点关联、改时间/地点的地点规则、详情新字段与纪念卡可见性、
// 纪念卡编辑与背景、相册访问（公开/成员/管理员/分享密钥/相册密钥）、上传额度与并发、
// 删除照片与审计、相册密钥重置与公开化、地点下的聚餐列表、删除聚餐与注销账号的图片清理。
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

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dinner-album-acceptance-'));
Object.assign(process.env, {
    DB_FILE: path.join(directory, 'test.sqlite'),
    UPLOADS_DIR: path.join(directory, 'uploads'),
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false',
    IMAGE_STORAGE: 'local',
    OSS_PREFIX: 'food',
    OSS_PUBLIC_BASE_URL: '',
    ANTI_SCRAPE_MODE: 'off',
    JWT_SECRET: 'dinner-album-acceptance-synthetic-secret-32chars'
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

function assertChineseError(result, label = '') {
    assert.equal(typeof result.data?.error, 'string', `${label} 缺少 error 文案`);
    assert.match(result.data.error, /\p{Script=Han}/u, `${label} error 不是中文：${result.data.error}`);
}

function assertCode(result, status, code, label = '') {
    assertStatus(result, status, label);
    assert.equal(result.data?.code, code, `${label} 期望 code=${code}，实际 ${JSON.stringify(result.data)}`);
    assertChineseError(result, label);
}

function assertStatusWithChinese(result, status, label = '') {
    assertStatus(result, status, label);
    assertChineseError(result, label);
}

function assertNoKeyLeak(text, key, label = '') {
    assert.equal(String(text).includes(key), false, `${label} 泄露了 album_key`);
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
    const third = await makeUser('验收第三人');
    const moderator = await makeUser('验收内容管理员', 'KOMACHI');
    const admin = await makeUser('验收站长', 'YUYUKO');
    const dailyUser = await makeUser('验收每日额度');
    const racer = await makeUser('验收并发上传');
    const leaver = await makeUser('验收注销住民');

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
    const patchSchedule = (id, body, user = host) => call('PATCH', `/dinners/${id}/schedule`, user, body);
    const patchPlace = (id, body, user = host) => call('PATCH', `/dinners/${id}/place`, user, body);
    const putCard = (id, user, fields) => call('PUT', `/dinners/${id}/card`, user, fields);
    const postPhoto = (id, user, file, field = 'image') => call('POST', `/dinners/${id}/photos`, user, form({}, file, field));
    const deletePhoto = (id, photoId, user) => call('DELETE', `/dinners/${id}/photos/${photoId}`, user);
    const getBackground = (id, user, index = 0) => call('GET', `/dinners/${id}/card/background/${index}`, user);
    const startDinnerAt = (id, iso) => sql.prepare('UPDATE DinnerEvent SET start_time = ? WHERE id = ?').run(iso, id);
    const startHoursAgo = (id, hours) => startDinnerAt(id, new Date(Date.now() - hours * 3_600_000).toISOString());
    const seedPhoto = sql.prepare('INSERT INTO DinnerPhoto (dinner_id, uploader_id, url, created_at) VALUES (?, ?, ?, ?)');
    const photoCount = dinnerId => sql.prepare('SELECT COUNT(*) AS n FROM DinnerPhoto WHERE dinner_id = ?').get(dinnerId).n;
    const cardRow = dinnerId => sql.prepare('SELECT * FROM DinnerCard WHERE dinner_id = ?').get(dinnerId);
    const diskPath = url => {
        const name = storage.localUploadName(url);
        assert.ok(name, `不是本地图片地址：${url}`);
        return path.join(storage.LOCAL_UPLOAD_DIR, name);
    };
    const fileExists = url => fs.existsSync(diskPath(url));
    const assertGone = url => assert.equal(fileExists(url), false, `图片文件仍然存在：${url}`);

    // ---- 图片与地点数据 ----
    const png = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#8a3b3b' } }).png().toBuffer();
    const jpeg = await sharp(png).withExif({ IFD0: { Artist: 'acceptance-removal' } }).jpeg().toBuffer();
    const webp = await sharp(png).webp().toBuffer();
    const gif = await sharp(png).gif().toBuffer();
    const narrowJpeg = await sharp({ create: { width: 500, height: 700, channels: 3, background: '#3b5b8a' } }).jpeg().toBuffer();
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1);
    fs.mkdirSync(path.join(storage.LOCAL_UPLOAD_DIR, 'acceptance'), { recursive: true });
    const front = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#a33' } }).png().toBuffer();
    const second = await sharp({ create: { width: 500, height: 500, channels: 3, background: '#33a' } }).png().toBuffer();
    fs.writeFileSync(path.join(storage.LOCAL_UPLOAD_DIR, 'acceptance', 'front.png'), front);
    fs.writeFileSync(path.join(storage.LOCAL_UPLOAD_DIR, 'acceptance', 'second.png'), second);
    fs.mkdirSync(path.join(storage.LOCAL_UPLOAD_DIR, 'dinners'), { recursive: true });

    const insertPlace = sql.prepare(`INSERT INTO Place
        (name, longitude, latitude, exterior_images, creator_id, moderation_status) VALUES (?, ?, ?, ?, ?, ?)`);
    const placeId = Number(insertPlace.run('验收餐厅', 121.47, 31.23,
        '["/uploads/acceptance/front.png","/uploads/acceptance/second.png"]', host.id, 'visible').lastInsertRowid);
    const emptyPlaceId = Number(insertPlace.run('验收空照片餐厅', 121.48, 31.24, '[]', host.id, 'visible').lastInsertRowid);
    const hiddenPlaceId = Number(insertPlace.run('验收餐厅', 121.49, 31.25, '["/uploads/acceptance/front.png"]', host.id, 'pending').lastInsertRowid);
    // 地点创建者用第三人：屏蔽聚餐发起人时地点本身仍可见，只过滤聚餐列表。
    const place2Id = Number(insertPlace.run('验收聚餐餐厅', 121.5, 31.26, '[]', third.id, 'visible').lastInsertRowid);

    console.log('\n== 1. 创建聚餐与地点关联 ==');

    await test('创建：开始时间必须晚于现在，否则 400', async () => {
        const result = await createRaw({ title: '过去的聚餐', start_time: new Date(Date.now() - 60_000).toISOString() });
        assertCode(result, 400, 'DINNER_START_TIME_INVALID');
        const missing = await createRaw({ title: '没有时间' });
        assertStatus(missing, 201, '没有开始时间应可创建');
        assert.equal(missing.data.start_time, null);
        assert.equal(missing.data.has_started, false);
    });

    await test('创建：地点对所有人可见且名称一致才关联，否则静默不关联', async () => {
        const linked = await createDinner(createBody('关联地点', { place_name: '验收餐厅', place_id: placeId }));
        assert.equal(linked.place_id, placeId);
        const wrongName = await createDinner(createBody('名称不一致', { place_name: '验收餐厅二店', place_id: placeId }));
        assert.equal(wrongName.place_id, null);
        const hidden = await createDinner(createBody('隐藏地点', { place_name: '验收餐厅', place_id: hiddenPlaceId }));
        assert.equal(hidden.place_id, null);
        const nameOnly = await createDinner(createBody('只给 id', { place_name: '验收餐厅' }));
        assert.equal(nameOnly.place_id, null);
        const idOnly = await createDinner(createBody('只给地点 id', { place_id: placeId }));
        assert.equal(idOnly.place_id, null);
    });

    await test('创建：/api/dinners 与 /dinners 等价', async () => {
        const result = await call('POST', '/api/dinners', host,
            createBody('接口等价', { place_name: '验收餐厅', place_id: placeId }));
        assertStatus(result, 201);
        assert.equal(result.data.place_id, placeId);
        const fetched = await call('GET', `/api/dinners/${result.data.id}`, host);
        assertStatus(fetched, 200);
        assert.equal(fetched.data.id, result.data.id);
    });

    await test('创建：私密聚餐的成员详情有 album_key，公开聚餐没有', async () => {
        const privateDinner = await createDinner(createBody('私密相册', { visibility: 'private' }));
        assert.equal(typeof privateDinner.album_key, 'string');
        assert.ok(privateDinner.album_key.length > 0);
        await joinDinner(privateDinner, member);
        const memberDetail = await detail(privateDinner.id, member);
        assert.equal(memberDetail.data.album_key, privateDinner.album_key);
        const creatorDetail = await detail(privateDinner.id, host);
        assert.equal(creatorDetail.data.album_key, privateDinner.album_key);
        const publicDinner = await createDinner(createBody('公开相册'));
        assert.equal(hasOwn(publicDinner, 'album_key'), false);
        assert.equal(hasOwn((await detail(publicDinner.id, host)).data, 'album_key'), false);
    });

    console.log('\n== 2. 修改时间与地点（schedule） ==');

    const scheduleDinner = await createDinner(createBody('改期聚餐', {
        visibility: 'private', place_name: '验收餐厅', place_id: placeId
    }));
    await joinDinner(scheduleDinner, member);

    await test('schedule：不带 place_id 且地点名不变时保留关联', async () => {
        const noPlaceField = await patchSchedule(scheduleDinner.id, { accept_proposals: false });
        assertStatus(noPlaceField, 200);
        assert.equal(noPlaceField.data.place_id, placeId);
        const sameName = await patchSchedule(scheduleDinner.id, { place_name: '验收餐厅' });
        assertStatus(sameName, 200);
        assert.equal(sameName.data.place_id, placeId);
        const newTime = await patchSchedule(scheduleDinner.id, { start_time: future(5) });
        assertStatus(newTime, 200);
        assert.equal(newTime.data.place_id, placeId);
    });

    await test('schedule：改地点名不带 place_id → 清空', async () => {
        const result = await patchSchedule(scheduleDinner.id, { place_name: '换一家手填店' });
        assertStatus(result, 200);
        assert.equal(result.data.place_id, null);
        assert.equal(result.data.place_name, '换一家手填店');
    });

    await test('schedule：place_id: null → 清空；带不可见地点 → 不关联', async () => {
        const relink = await patchSchedule(scheduleDinner.id, { place_name: '验收餐厅', place_id: placeId });
        assertStatus(relink, 200);
        assert.equal(relink.data.place_id, placeId);
        const cleared = await patchSchedule(scheduleDinner.id, { place_id: null });
        assertStatus(cleared, 200);
        assert.equal(cleared.data.place_id, null);
        const relink2 = await patchSchedule(scheduleDinner.id, { place_name: '验收餐厅', place_id: placeId });
        assert.equal(relink2.data.place_id, placeId);
        const hidden = await patchSchedule(scheduleDinner.id, { place_name: '验收餐厅', place_id: hiddenPlaceId });
        assertStatus(hidden, 200);
        assert.equal(hidden.data.place_id, null);
    });

    await test('schedule：非发起人 403，开始后 409 且不能再改', async () => {
        await patchSchedule(scheduleDinner.id, { place_name: '验收餐厅', place_id: placeId });
        const byMember = await patchSchedule(scheduleDinner.id, { accept_proposals: true }, member);
        assertStatusWithChinese(byMember, 403);
        startHoursAgo(scheduleDinner.id, 1);
        const afterStart = await patchSchedule(scheduleDinner.id, { accept_proposals: false });
        assertStatusWithChinese(afterStart, 409);
        assert.ok(afterStart.data.code, '开始后修改应带 code');
        const placeAfterStart = await patchSchedule(scheduleDinner.id, { place_name: '开始后改名' });
        assertStatusWithChinese(placeAfterStart, 409);
    });

    console.log('\n== 3. 独立改地点接口 ==');

    const publicPlaceDinner = await createDinner(createBody('公开改地点'));
    const placeDinner = await createDinner(createBody('私密改地点', {
        visibility: 'private', place_name: '验收餐厅', place_id: placeId
    }));
    await joinDinner(placeDinner, member);

    await test('PATCH /place：仅发起人，其他人 403', async () => {
        const outsiderPublic = await patchPlace(publicPlaceDinner.id, { place_name: '路人改名' }, other);
        assertStatusWithChinese(outsiderPublic, 403);
        const memberPrivate = await patchPlace(placeDinner.id, { place_name: '成员改名' }, member);
        assertStatusWithChinese(memberPrivate, 403);
        const outsiderPrivate = await patchPlace(placeDinner.id, { place_name: '路人改名' }, other);
        assertStatusWithChinese(outsiderPrivate, 403);
    });

    await test('PATCH /place：地点名与 id 的保留/清空规则', async () => {
        const away = await patchPlace(placeDinner.id, { place_name: '手填地点' });
        assertStatus(away, 200);
        assert.equal(away.data.place_id, null);
        const linked = await patchPlace(placeDinner.id, { place_name: '验收餐厅', place_id: placeId });
        assertStatus(linked, 200);
        assert.equal(linked.data.place_id, placeId);
        const same = await patchPlace(placeDinner.id, { place_name: '验收餐厅' });
        assertStatus(same, 200);
        assert.equal(same.data.place_id, placeId);
        const cleared = await patchPlace(placeDinner.id, { place_id: null });
        assertStatus(cleared, 200);
        assert.equal(cleared.data.place_id, null);
        const relinked = await patchPlace(placeDinner.id, { place_name: '验收餐厅', place_id: placeId });
        assert.equal(relinked.data.place_id, placeId);
        const hidden = await patchPlace(placeDinner.id, { place_name: '验收餐厅', place_id: hiddenPlaceId });
        assertStatus(hidden, 200);
        assert.equal(hidden.data.place_id, null);
    });

    await test('PATCH /place：开始后、结束后仍可修改', async () => {
        await patchPlace(placeDinner.id, { place_name: '验收餐厅', place_id: placeId });
        startHoursAgo(placeDinner.id, 1);
        const afterStart = await patchPlace(placeDinner.id, { place_name: '开始后改地点' });
        assertStatus(afterStart, 200);
        assert.equal(afterStart.data.place_name, '开始后改地点');
        startHoursAgo(placeDinner.id, 24 * 10);
        const afterEnd = await patchPlace(placeDinner.id, { place_name: '验收餐厅', place_id: placeId });
        assertStatus(afterEnd, 200);
        assert.equal(afterEnd.data.place_id, placeId);
    });

    console.log('\n== 4. 详情新字段与纪念卡可见性 ==');

    const detailPrivate = await createDinner(createBody('详情私密', {
        visibility: 'private', place_name: '验收餐厅', place_id: placeId
    }));
    const detailStart = detailPrivate.start_time;
    await joinDinner(detailPrivate, member);
    const detailAlbumKey = detailPrivate.album_key;
    const detailShareKey = detailPrivate.share_key;

    await test('详情：时间、相册窗口、album 与 place_id', async () => {
        const result = await detail(detailPrivate.id, host);
        assertStatus(result, 200);
        const data = result.data;
        assert.equal(data.place_id, placeId);
        assert.equal(data.has_started, false);
        assert.equal(data.album_open, false);
        assert.equal(Date.parse(data.album_closes_at), Date.parse(detailStart) + 7 * DAY_MS);
        assert.deepEqual(data.album, { photo_count: 0, preview: [], can_upload: true });
        assert.equal(data.album_key, detailAlbumKey);
        assert.equal(hasOwn(data, 'album_closes_at'), true);
    });

    await test('详情：纪念卡只给发起人（有时间）与开始后的成员', async () => {
        const organizer = await detail(detailPrivate.id, host);
        assert.ok(organizer.data.memorial_card, '发起人定了时间就应看到纪念卡');
        assert.equal(organizer.data.memorial_card.style, 'fade');
        assert.equal(organizer.data.memorial_card.customized, false);
        assert.equal(organizer.data.memorial_card.backgrounds[0].source, 'place');
        assert.match(organizer.data.memorial_card.backgrounds[0].url, /\/dinners\/\d+\/card\/background\/0\?v=/);
        const memberBefore = await detail(detailPrivate.id, member);
        assertStatus(memberBefore, 200);
        assert.equal(memberBefore.data.album_key, detailAlbumKey);
        assert.equal(hasOwn(memberBefore.data, 'memorial_card'), false, '成员开始前不应看到纪念卡');
        const moderatorBefore = await detail(detailPrivate.id, moderator);
        assertStatus(moderatorBefore, 200);
        assert.equal(hasOwn(moderatorBefore.data, 'album_key'), false);
        assert.equal(hasOwn(moderatorBefore.data, 'memorial_card'), false);
        const adminBefore = await detail(detailPrivate.id, admin);
        assertStatus(adminBefore, 200);
        assert.equal(hasOwn(adminBefore.data, 'album_key'), false);
        assert.equal(hasOwn(adminBefore.data, 'memorial_card'), false);
        const shareVisitor = await detail(detailPrivate.id, other, detailShareKey);
        assertStatus(shareVisitor, 200);
        assert.equal(hasOwn(shareVisitor.data, 'album_key'), false);
        assert.equal(hasOwn(shareVisitor.data, 'memorial_card'), false);
        startHoursAgo(detailPrivate.id, 1);
        const memberAfter = await detail(detailPrivate.id, member);
        assert.ok(memberAfter.data.memorial_card, '成员开始后应看到纪念卡');
        assert.equal(memberAfter.data.has_started, true);
        assert.equal(memberAfter.data.album_open, true);
        assert.equal(memberAfter.data.album.can_upload, true);
        const shareAfter = await detail(detailPrivate.id, other, detailShareKey);
        assert.equal(hasOwn(shareAfter.data, 'memorial_card'), false);
        assert.equal(hasOwn((await detail(detailPrivate.id, admin)).data, 'memorial_card'), false);
    });

    await test('详情：列表、非成员详情、分享页、OG 图都不出现 album_key', async () => {
        const asHostList = await call('GET', '/dinners?include_ended=1', host);
        assertStatus(asHostList, 200);
        assertNoKeyLeak(JSON.stringify(asHostList.data), detailAlbumKey, '列表');
        const asMemberList = await call('GET', '/dinners?include_ended=1', member);
        assertNoKeyLeak(JSON.stringify(asMemberList.data), detailAlbumKey, '成员列表');
        const outsider = await detail(detailPrivate.id, other);
        assertStatusWithChinese(outsider, 404);
        assertNoKeyLeak(JSON.stringify(outsider.data), detailAlbumKey, '非成员详情');
        const share = await call('GET', `/dinners/${detailPrivate.id}/share${listKeyParam(detailShareKey)}`);
        assertStatus(share, 200);
        assertNoKeyLeak(share.data, detailAlbumKey, '分享页');
        const og = await call('GET', `/dinners/${detailPrivate.id}/og-image${listKeyParam(detailShareKey)}`);
        assertStatus(og, 200);
        assert.match(og.headers.get('content-type'), /image\/svg\+xml/);
        assertNoKeyLeak(og.data, detailAlbumKey, 'OG 图');
    });

    await test('详情：相册窗口 7 天后关闭，但纪念卡仍给成员', async () => {
        startHoursAgo(detailPrivate.id, 24 * 8);
        const result = await detail(detailPrivate.id, member);
        assertStatus(result, 200);
        assert.equal(result.data.has_started, true);
        assert.equal(result.data.album_open, false);
        assert.equal(result.data.album.can_upload, false);
        assert.ok(result.data.memorial_card);
        const currentStart = (await detail(detailPrivate.id, host)).data.start_time;
        assert.equal(Date.parse(result.data.album_closes_at), Date.parse(currentStart) + 7 * DAY_MS);
    });

    console.log('\n== 5. 纪念卡编辑 ==');

    const cardDinner = await createDinner({ title: '纪念卡聚餐', start_time: null,
        visibility: 'private', place_name: '验收餐厅', place_id: placeId });
    await joinDinner(cardDinner, member);

    await test('卡片：没有开始时间 409，非发起人 403', async () => {
        const notReady = await putCard(cardDinner.id, host, { style: 'fade' });
        assertCode(notReady, 409, 'DINNER_CARD_NOT_READY');
        const scheduled = await patchSchedule(cardDinner.id, { start_time: future(3) });
        assertStatus(scheduled, 200);
        const forbidden = await putCard(cardDinner.id, member, { style: 'fade' });
        assertCode(forbidden, 403, 'DINNER_CARD_FORBIDDEN');
        const outsider = await putCard(cardDinner.id, other, { style: 'fade' });
        assertCode(outsider, 403, 'DINNER_CARD_FORBIDDEN');
    });

    await test('卡片：拒绝 multipart、旧背景字段和不合法的字段', async () => {
        const multipart = form({ style: 'fade' }, png, 'background');
        assertCode(await putCard(cardDinner.id, host, multipart), 400, 'DINNER_CARD_INVALID');
        const ids = background_photo_ids => ({ style: 'fade', background_photo_ids });
        for (const fields of [
            { style: 'bad' },
            { style: 'fade', title: '😀'.repeat(61) },
            { style: 'frame', description: '文'.repeat(201) },
            { style: 'fade', description: '<b>富文本</b>' },
            { style: 'fade', clear_background: '1' },
            { style: 'fade', background: 'sample.png' },
            ids(null), ids('1'), ids([1, 2, 3, 4, 5]), ids([1, 1]), ids([0]), ids([-1]), ids([1.5]),
            ids(['1']), ids([Number.MAX_SAFE_INTEGER])
        ]) {
            assertCode(await putCard(cardDinner.id, host, fields), 400, 'DINNER_CARD_INVALID');
        }
        const foreign = await createDinner(createBody('另一场聚餐'));
        startHoursAgo(foreign.id, 1);
        const photo = await postPhoto(foreign.id, host, png);
        assertStatus(photo, 201);
        assertCode(await putCard(cardDinner.id, host, ids([photo.data.id])), 400, 'DINNER_CARD_INVALID');
        assert.equal(cardRow(cardDinner.id), undefined);
    });

    let selectedPhoto;
    await test('卡片：保存样式/标题/简介/背景，成员开始后看到同一份设置', async () => {
        assert.equal(hasOwn((await detail(cardDinner.id, member)).data, 'memorial_card'), false);
        startHoursAgo(cardDinner.id, 1);
        const photo = await postPhoto(cardDinner.id, member, jpeg);
        assertStatus(photo, 201);
        selectedPhoto = photo.data;
        const saved = await putCard(cardDinner.id, host, {
            style: 'frame', title: '😀'.repeat(60), description: '  第一行\n\t第二行  ',
            background_photo_ids: [selectedPhoto.id]
        });
        assertStatus(saved, 200);
        const card = saved.data.memorial_card;
        assert.equal(card.style, 'frame');
        assert.equal(card.title, '😀'.repeat(60));
        assert.equal(card.description, '第一行 第二行');
        assert.equal(card.customized, true);
        assert.deepEqual(card.background_photo_ids, [selectedPhoto.id]);
        assert.deepEqual(card.backgrounds.map(({ source }) => source), ['album']);
        assert.deepEqual(JSON.parse(cardRow(cardDinner.id).background_photo_ids), [selectedPhoto.id]);
        const memberView = await detail(cardDinner.id, member);
        assertStatus(memberView, 200);
        assert.deepEqual(memberView.data.memorial_card, card);
        const kept = await putCard(cardDinner.id, host, {
            style: 'fade', title: '😀'.repeat(60), description: '第一行 第二行'
        });
        assertStatus(kept, 200);
        assert.deepEqual(kept.data.memorial_card.backgrounds, card.backgrounds);
        assert.equal(kept.data.memorial_card.style, 'fade');
    });

    await test('卡片：空数组清掉背景选择并回退地点门面照', async () => {
        const cleared = await putCard(cardDinner.id, host, { style: 'frame', background_photo_ids: [] });
        assertStatus(cleared, 200);
        assert.deepEqual(cleared.data.memorial_card.background_photo_ids, []);
        assert.deepEqual(cleared.data.memorial_card.backgrounds.map(({ source }) => source), ['place', 'place']);
        assert.deepEqual(JSON.parse(cardRow(cardDinner.id).background_photo_ids), []);
        assert.equal(fileExists(selectedPhoto.url), true);
    });

    await test('卡片：没有可用背景时 backgrounds 为空数组', async () => {
        const bare = await createDinner({ title: '无背景', start_time: future(2) });
        const saved = await putCard(bare.id, host, { style: 'fade', title: '只有文字' });
        assertStatus(saved, 200);
        assert.deepEqual(saved.data.memorial_card.backgrounds, []);
        const cleared = await putCard(bare.id, host, { style: 'fade', background_photo_ids: [] });
        assertStatus(cleared, 200);
        assert.deepEqual(cleared.data.memorial_card.backgrounds, []);
    });

    console.log('\n== 6. 纪念卡背景图 ==');

    const bgDinner = await createDinner(createBody('背景聚餐', {
        visibility: 'private', place_name: '验收餐厅', place_id: placeId
    }));
    await joinDinner(bgDinner, member);
    const emptyBgDinner = await createDinner(createBody('空门面照', { place_name: '验收空照片餐厅', place_id: emptyPlaceId }));
    const noBgDinner = await createDinner(createBody('没有背景'));

    await test('背景：能看纪念卡的人拿到 JPEG，宽度不超过 1080', async () => {
        const result = await getBackground(bgDinner.id, host);
        assertStatus(result, 200);
        assert.match(result.headers.get('content-type'), /image\/jpeg/);
        const meta = await sharp(result.data).metadata();
        assert.ok(meta.width <= 1080, `宽度 ${meta.width} 超过 1080`);
        assert.equal(meta.width, 1080, '应使用关联地点的第一张门面照（1600 宽缩到 1080）');
        const secondResult = await getBackground(bgDinner.id, host, 1);
        assertStatus(secondResult, 200);
        assert.equal((await sharp(secondResult.data).metadata()).width, 500);
        for (const index of [2, -1, 'foo', '1.5']) {
            assertCode(await getBackground(bgDinner.id, host, index), 404, 'DINNER_CARD_BACKGROUND_NOT_FOUND');
        }
        assertStatus(await call('GET', `/dinners/${bgDinner.id}/card/background`, host), 404);
    });

    await test('背景：其他人（开始前成员、非成员管理员、游客）404', async () => {
        const beforeStart = await getBackground(bgDinner.id, member);
        assertStatusWithChinese(beforeStart, 404);
        const outsider = await getBackground(bgDinner.id, other);
        assertStatusWithChinese(outsider, 404);
        const moderatorResult = await getBackground(bgDinner.id, moderator);
        assertStatusWithChinese(moderatorResult, 404);
        const anonymous = await getBackground(bgDinner.id);
        assertStatusWithChinese(anonymous, 404);
        const noPlace = await getBackground(noBgDinner.id, host);
        assertStatusWithChinese(noPlace, 404);
        const emptyPlace = await getBackground(emptyBgDinner.id, host);
        assertStatusWithChinese(emptyPlace, 404);
    });

    await test('背景：四张相册照按选择顺序输出，删除和封禁后自动回退', async () => {
        startHoursAgo(bgDinner.id, 1);
        const shots = [];
        for (const [user, image] of [[member, png], [member, narrowJpeg], [member, webp], [host, front]]) {
            const response = await postPhoto(bgDinner.id, user, image);
            assertStatus(response, 201);
            shots.push(response.data);
        }
        const ids = [shots[1].id, shots[3].id, shots[0].id, shots[2].id];
        const saved = await putCard(bgDinner.id, host, { style: 'fade', background_photo_ids: ids });
        assertStatus(saved, 200);
        const card = saved.data.memorial_card;
        assert.deepEqual(card.background_photo_ids, ids);
        assert.deepEqual(card.backgrounds.map(({ source }) => source), Array(4).fill('album'));
        assert.deepEqual((await detail(bgDinner.id, member)).data.memorial_card, card);
        for (const [index, width] of [500, 1080, 900, 900].entries()) {
            const response = await call('GET', card.backgrounds[index].url, member);
            assertStatus(response, 200);
            assert.match(response.headers.get('content-type'), /image\/jpeg/);
            assert.equal((await sharp(response.data).metadata()).width, width);
        }
        assertStatus(await deletePhoto(bgDinner.id, shots[3].id, host), 200);
        const remaining = (await detail(bgDinner.id, member)).data.memorial_card;
        assert.deepEqual(remaining.background_photo_ids, [shots[1].id, shots[0].id, shots[2].id]);
        assert.notEqual(remaining.backgrounds[1].url, card.backgrounds[1].url);
        const setBan = sql.prepare('UPDATE User SET is_banned = ? WHERE id = ?');
        setBan.run(1, member.id);
        try {
            assertCode(await putCard(bgDinner.id, host, { style: 'fade', background_photo_ids: [shots[1].id] }),
                400, 'DINNER_CARD_INVALID');
            const fallback = (await detail(bgDinner.id, host)).data.memorial_card;
            assert.deepEqual(fallback.background_photo_ids, []);
            assert.deepEqual(fallback.backgrounds, bgDinner.memorial_card.backgrounds);
            assert.deepEqual(JSON.parse(cardRow(bgDinner.id).background_photo_ids), ids);
        } finally {
            setBan.run(0, member.id);
        }
    });

    await test('背景：跳过站外门面照，最多使用四张本站图片', async () => {
        const name = '多张门面照餐厅';
        const widths = [500, 600, 700, 800, 900];
        const stored = await Promise.all(widths.map(async width => {
            const image = await sharp(png).resize({ width }).png().toBuffer();
            return storage.saveImage(image, { ext: 'png', contentType: 'image/png' });
        }));
        const exteriorImages = ['https://example.test/external.png', ...stored];
        const place = Number(insertPlace.run(name, 121.47, 31.23, JSON.stringify(exteriorImages), host.id, 'visible').lastInsertRowid);
        const dinner = await createDinner(createBody('多张默认背景', { place_id: place, place_name: name }));
        const { background_photo_ids, backgrounds } = dinner.memorial_card;
        assert.deepEqual(background_photo_ids, []);
        assert.deepEqual(backgrounds.map(({ source }) => source), Array(4).fill('place'));
        for (const [index, { url }] of backgrounds.entries()) {
            const response = await call('GET', url, host);
            assertStatus(response, 200);
            assert.equal((await sharp(response.data).metadata()).width, widths[index]);
        }
        assertCode(await getBackground(dinner.id, host, 4), 404, 'DINNER_CARD_BACKGROUND_NOT_FOUND');
    });

    console.log('\n== 7. 相册访问 ==');

    const publicAlbum = await createDinner(createBody('公开相册聚餐'));
    await joinDinner(publicAlbum, member);
    startHoursAgo(publicAlbum.id, 2);
    const publicPhotoA = await postPhoto(publicAlbum.id, member, png);
    assertStatus(publicPhotoA, 201);
    const publicPhotoB = await postPhoto(publicAlbum.id, host, jpeg);
    assertStatus(publicPhotoB, 201);

    const privateAlbum = await createDinner(createBody('私密相册聚餐', { visibility: 'private' }));
    await joinDinner(privateAlbum, member);
    startHoursAgo(privateAlbum.id, 1);
    const privatePhoto = await postPhoto(privateAlbum.id, member, png);
    assertStatus(privatePhoto, 201);
    const privatePhotoHost = await postPhoto(privateAlbum.id, host, webp);
    assertStatus(privatePhotoHost, 201);
    const privateAlbumKey = (await detail(privateAlbum.id, host)).data.album_key;
    const privateShareKey = (await detail(privateAlbum.id, host)).data.share_key;

    await test('相册：公开聚餐不登录可看，错 key 也正常返回', async () => {
        const anonymous = await album(publicAlbum.id);
        assertStatus(anonymous, 200);
        assert.equal(anonymous.data.can_view_dinner, true);
        assert.equal(anonymous.data.total, 2);
        assert.equal(anonymous.data.photos.length, 2);
        const wrongKey = await album(publicAlbum.id, undefined, 'definitely-wrong-key');
        assertStatus(wrongKey, 200);
        assert.equal(wrongKey.data.total, 2);
        const badId = await album('not-a-number');
        assertCode(badId, 404, 'DINNER_ALBUM_NOT_FOUND');
    });

    await test('相册：私密聚餐成员/内容管理员/管理员/分享密钥可看', async () => {
        const memberView = await album(privateAlbum.id, member);
        assertStatus(memberView, 200);
        assert.equal(memberView.data.can_view_dinner, true);
        assert.ok(memberView.data.photos.every(photo => photo.uploader?.id));
        const moderatorView = await album(privateAlbum.id, moderator);
        assertStatus(moderatorView, 200);
        assert.equal(moderatorView.data.can_view_dinner, true);
        const adminView = await album(privateAlbum.id, admin);
        assertStatus(adminView, 200);
        assert.equal(adminView.data.can_view_dinner, true);
        const shareView = await album(privateAlbum.id, other, privateShareKey);
        assertStatus(shareView, 200);
        assert.equal(shareView.data.can_view_dinner, true);
        const guest = await album(privateAlbum.id);
        assertCode(guest, 404, 'DINNER_ALBUM_NOT_FOUND');
        const wrongKey = await album(privateAlbum.id, undefined, 'wrong-key');
        assertCode(wrongKey, 404, 'DINNER_ALBUM_NOT_FOUND');
        assertNoKeyLeak(JSON.stringify(memberView.data), privateAlbumKey, '成员相册');
        assertNoKeyLeak(JSON.stringify(guest.data), privateAlbumKey, '拒绝相册');
    });

    await test('相册：只凭 album_key 可看照片但没有 uploader 和详情身份', async () => {
        const byAlbumKey = await album(privateAlbum.id, other, privateAlbumKey);
        assertStatus(byAlbumKey, 200);
        assert.equal(byAlbumKey.data.can_view_dinner, false);
        assert.equal(byAlbumKey.data.can_upload, false);
        assert.equal(byAlbumKey.data.total, 2);
        for (const photo of byAlbumKey.data.photos) {
            assert.equal(hasOwn(photo, 'uploader'), false, 'album_key 访客不应看到上传者');
        }
    });

    await test('相册密钥：打不开详情、分享页、OG 图，也不能加入/提案/评论', async () => {
        const detailResult = await detail(privateAlbum.id, other, privateAlbumKey);
        assertStatusWithChinese(detailResult, 404);
        const share = await call('GET', `/dinners/${privateAlbum.id}/share${listKeyParam(privateAlbumKey)}`);
        assertStatusWithChinese(share, 404);
        const og = await call('GET', `/dinners/${privateAlbum.id}/og-image${listKeyParam(privateAlbumKey)}`);
        assertStatusWithChinese(og, 404);
        const join = await call('PUT', `/dinners/${privateAlbum.id}/participants/me${listKeyParam(privateAlbumKey)}`,
            other, { key: privateAlbumKey });
        assertStatusWithChinese(join, 404);
        const proposal = await call('PUT', `/dinners/${privateAlbum.id}/proposals/me${listKeyParam(privateAlbumKey)}`,
            other, { places: ['提案地点'], times: [] });
        assertStatusWithChinese(proposal, 404);
        const comment = await call('POST',
            `/dinners/${privateAlbum.id}/proposals/${encodeURIComponent(String(member.id))}/comments${listKeyParam(privateAlbumKey)}`,
            other, { content: '相册密钥不该能评论' });
        assertStatusWithChinese(comment, 404);
        for (const result of [detailResult, share, og, join, proposal, comment]) {
            assertNoKeyLeak(JSON.stringify(result.data), privateAlbumKey, 'album_key 越权');
        }
    });

    await test('相册：封禁与屏蔽住民上传的照片不返回', async () => {
        const otherView = await album(publicAlbum.id, other);
        assert.equal(otherView.data.total, 2);
        sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(other.id, member.id);
        const blockedView = await album(publicAlbum.id, other);
        assertStatus(blockedView, 200);
        assert.equal(blockedView.data.total, 1);
        assert.equal(blockedView.data.photos[0].id, publicPhotoB.data.id);
        sql.prepare('DELETE FROM UserBlock WHERE user_id = ? AND blocked_id = ?').run(other.id, member.id);
        sql.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(member.id);
        const bannedView = await album(publicAlbum.id);
        assertStatus(bannedView, 200);
        assert.equal(bannedView.data.total, 1);
        assert.equal(bannedView.data.photos[0].id, publicPhotoB.data.id);
        sql.prepare('UPDATE User SET is_banned = 0 WHERE id = ?').run(member.id);
        assert.equal((await album(publicAlbum.id)).data.total, 2);
    });

    console.log('\n== 8. 上传照片 ==');

    const photoFuture = await createDinner(createBody('未开始相册', { visibility: 'private' }));
    await joinDinner(photoFuture, member);
    const photoDinner = await createDinner(createBody('上传相册', { visibility: 'private' }));
    await joinDinner(photoDinner, member);
    startHoursAgo(photoDinner.id, 1);
    const closedDinner = await createDinner(createBody('关闭相册', { visibility: 'private' }));
    await joinDinner(closedDinner, member);
    startHoursAgo(closedDinner.id, 24 * 8);

    await test('上传：发起人在开始前和七天后都可上传，其他成员仍受时间限制', async () => {
        for (const dinner of [photoFuture, closedDinner]) {
            assertStatus(await postPhoto(dinner.id, host, png), 201);
            const organizer = await album(dinner.id, host);
            assert.equal(organizer.data.is_organizer, true);
            assert.equal(organizer.data.can_upload, true);
            assert.equal(organizer.data.dinner.album_open, false);
            assert.equal(organizer.data.total, 1);
            const participant = await album(dinner.id, member);
            assert.equal(participant.data.is_organizer, false);
            assert.equal(participant.data.can_upload, false);
            assert.equal(participant.data.total, dinner === photoFuture ? 0 : 1);
        }
    });

    await test('上传：非成员 403、普通成员未开始或窗口外 409', async () => {
        const notMember = await postPhoto(publicAlbum.id, other, png);
        assertCode(notMember, 403, 'DINNER_PHOTO_FORBIDDEN');
        const notStarted = await postPhoto(photoFuture.id, member, png);
        assertCode(notStarted, 409, 'DINNER_NOT_STARTED');
        const closed = await postPhoto(closedDinner.id, member, png);
        assertCode(closed, 409, 'DINNER_ALBUM_CLOSED');
    });

    await test('上传：成功 201，返回照片与 uploader/can_delete，详情相册同步', async () => {
        const created = await postPhoto(photoDinner.id, member, jpeg);
        assertStatus(created, 201);
        assert.match(created.data.url, /^\/uploads\/dinners\//);
        assert.equal(created.data.can_delete, true);
        assert.deepEqual(created.data.uploader, { id: member.id, username: member.username });
        assert.equal(fileExists(created.data.url), true);
        const albumView = await album(photoDinner.id, member);
        assertStatus(albumView, 200);
        assert.equal(albumView.data.total, 1);
        assert.equal(albumView.data.photos[0].id, created.data.id);
        const detailView = await detail(photoDinner.id, member);
        assert.equal(detailView.data.album.photo_count, 1);
        assert.deepEqual(detailView.data.album.preview, [{ id: created.data.id, url: created.data.url }]);
    });

    await test('上传：GIF 与缺图 400，超大 413', async () => {
        assertCode(await postPhoto(photoDinner.id, member, gif), 400, 'DINNER_IMAGE_INVALID');
        const missing = await call('POST', `/dinners/${photoDinner.id}/photos`, member, form({}, null));
        assertCode(missing, 400, 'DINNER_IMAGE_INVALID');
        assertCode(await postPhoto(photoDinner.id, member, huge), 413, 'DINNER_IMAGE_TOO_LARGE');
    });

    await test('上传：每人每场 30 张上限', async () => {
        const limitDinner = await createDinner(createBody('单人额度', { visibility: 'private' }));
        await joinDinner(limitDinner, member);
        startHoursAgo(limitDinner.id, 1);
        const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();
        for (let index = 0; index < 30; index += 1) {
            seedPhoto.run(limitDinner.id, member.id, `https://seed.test/limit-${index}.png`, yesterday);
        }
        assertCode(await postPhoto(limitDinner.id, member, png), 409, 'DINNER_PHOTO_LIMIT');
        assert.equal(photoCount(limitDinner.id), 30);
    });

    await test('上传：每场 300 张上限', async () => {
        const fullDinner = await createDinner(createBody('整场额度', { visibility: 'private' }));
        await joinDinner(fullDinner, member);
        startHoursAgo(fullDinner.id, 1);
        const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();
        for (let index = 0; index < 300; index += 1) {
            seedPhoto.run(fullDinner.id, other.id, `https://seed.test/full-${index}.png`, yesterday);
        }
        assertCode(await postPhoto(fullDinner.id, member, png), 409, 'DINNER_ALBUM_FULL');
        assert.equal((await album(fullDinner.id, member)).data.total, 300);
    });

    await test('上传：每人每北京自然日 60 张 429', async () => {
        const dailyDinner = await createDinner(createBody('每日额度', { visibility: 'private' }));
        await joinDinner(dailyDinner, dailyUser);
        startHoursAgo(dailyDinner.id, 1);
        const now = new Date();
        const dayStart = new Date(now.getTime() - beijingClock(now).msOfDay).toISOString();
        sql.prepare('INSERT OR REPLACE INTO DinnerPhotoUploadDay (uploader_id, day_start, count) VALUES (?, ?, 60)')
            .run(dailyUser.id, dayStart);
        assertCode(await postPhoto(dailyDinner.id, dailyUser, png), 429, 'DINNER_PHOTO_DAILY_LIMIT');
    });

    await test('上传：并发抢最后一个名额只成功一张，失败方不留下文件', async () => {
        const raceDinner = await createDinner(createBody('并发额度', { visibility: 'private' }));
        await joinDinner(raceDinner, racer);
        startHoursAgo(raceDinner.id, 1);
        const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();
        for (let index = 0; index < 299; index += 1) {
            seedPhoto.run(raceDinner.id, other.id, `https://seed.test/race-${index}.png`, yesterday);
        }
        const before = fs.readdirSync(path.join(storage.LOCAL_UPLOAD_DIR, 'dinners')).length;
        const originalSave = storage.saveImage;
        let arrived = 0;
        let release;
        const both = new Promise(resolve => { release = resolve; });
        const timeout = setTimeout(release, 5000);
        storage.saveImage = async (...args) => {
            const url = await originalSave(...args);
            arrived += 1;
            if (arrived === 2) release();
            await both;
            return url;
        };
        let results;
        try {
            results = await Promise.all([postPhoto(raceDinner.id, racer, png), postPhoto(raceDinner.id, racer, png)]);
        } finally {
            clearTimeout(timeout);
            storage.saveImage = originalSave;
        }
        assert.equal(arrived, 2, '两次上传应都到达存储阶段');
        const statuses = results.map(result => result.status).sort();
        assert.deepEqual(statuses, [201, 409], `实际 ${JSON.stringify(results.map(result => [result.status, result.data?.code]))}`);
        const failed = results.find(result => result.status === 409);
        assertCode(failed, 409, 'DINNER_ALBUM_FULL');
        assert.equal(photoCount(raceDinner.id), 300);
        const after = fs.readdirSync(path.join(storage.LOCAL_UPLOAD_DIR, 'dinners')).length;
        assert.equal(after, before + 1, '失败的上传应删除已写入的文件');
    });

    console.log('\n== 9. 删除照片 ==');

    const lateDinner = await createDinner(createBody('窗口外删除', { visibility: 'private' }));
    await joinDinner(lateDinner, member);
    startHoursAgo(lateDinner.id, 1);
    const latePhotoA = await postPhoto(lateDinner.id, member, png);
    const latePhotoB = await postPhoto(lateDinner.id, member, jpeg);
    assertStatus(latePhotoA, 201);
    assertStatus(latePhotoB, 201);
    startHoursAgo(lateDinner.id, 24 * 8);

    await test('删除：其他人 403，照片和文件都还在', async () => {
        const result = await deletePhoto(lateDinner.id, latePhotoA.data.id, other);
        assertStatusWithChinese(result, 403);
        assert.equal(photoCount(lateDinner.id), 2);
        assert.equal(fileExists(latePhotoA.data.url), true);
    });

    await test('删除：上传者窗口外可删自己的，文件消失', async () => {
        const result = await deletePhoto(lateDinner.id, latePhotoA.data.id, member);
        assertStatus(result, 200);
        assert.equal(result.data.total, 1);
        assert.equal(photoCount(lateDinner.id), 1);
        assertGone(latePhotoA.data.url);
    });

    await test('删除：发起人窗口外可删别人的，文件消失', async () => {
        const result = await deletePhoto(lateDinner.id, latePhotoB.data.id, host);
        assertStatus(result, 200);
        assert.equal(result.data.total, 0);
        assertGone(latePhotoB.data.url);
        assertCode(await deletePhoto(lateDinner.id, latePhotoB.data.id, host), 404, 'DINNER_PHOTO_NOT_FOUND');
    });

    await test('删除：manage_comments 管理员可删并记审计', async () => {
        const modDinner = await createDinner(createBody('管理员删除'));
        await joinDinner(modDinner, member);
        startHoursAgo(modDinner.id, 1);
        const photo = await postPhoto(modDinner.id, member, png);
        assertStatus(photo, 201);
        const result = await deletePhoto(modDinner.id, photo.data.id, moderator);
        assertStatus(result, 200);
        assertGone(photo.data.url);
        const audit = sql.prepare("SELECT target_user_id, details FROM AdminAudit WHERE action = 'delete-dinner-photo' ORDER BY rowid DESC LIMIT 1").get();
        assert.equal(audit.target_user_id, member.id);
        assert.deepEqual(JSON.parse(audit.details), { dinner_id: modDinner.id, photo_id: photo.data.id });
    });

    await test('删除：照片 ID 不属于这场聚餐或无效时 404', async () => {
        const foreign = await postPhoto(photoDinner.id, member, png);
        assertStatus(foreign, 201);
        assertCode(await deletePhoto(publicAlbum.id, foreign.data.id, host), 404, 'DINNER_PHOTO_NOT_FOUND');
        assertCode(await deletePhoto(publicAlbum.id, 'not-a-number', host), 404, 'DINNER_PHOTO_NOT_FOUND');
        const moderated = await deletePhoto(publicAlbum.id, publicPhotoA.data.id, moderator);
        assertStatus(moderated, 200);
        assert.equal(photoCount(publicAlbum.id), 1);
    });

    console.log('\n== 10. 相册密钥重置 ==');

    const keyDinner = await createDinner(createBody('重置密钥', { visibility: 'private' }));
    await joinDinner(keyDinner, member);
    const keyBefore = keyDinner.album_key;
    const keyShare = keyDinner.share_key;

    await test('密钥：仅发起人且仅私密聚餐，公开聚餐 409', async () => {
        const byMember = await call('POST', `/dinners/${keyDinner.id}/album-key/reset`, member);
        assertStatusWithChinese(byMember, 403);
        const publicResult = await call('POST', `/dinners/${publicAlbum.id}/album-key/reset`, host);
        assertStatusWithChinese(publicResult, 409);
    });

    await test('密钥：重置后旧 key 失效，新 key 可打开相册', async () => {
        const reset = await call('POST', `/dinners/${keyDinner.id}/album-key/reset`, host);
        assertStatus(reset, 200);
        assert.notEqual(reset.data.album_key, keyBefore);
        const dbKey = sql.prepare('SELECT album_key FROM DinnerEvent WHERE id = ?').get(keyDinner.id).album_key;
        assert.equal(dbKey, reset.data.album_key);
        assertCode(await album(keyDinner.id, undefined, keyBefore), 404, 'DINNER_ALBUM_NOT_FOUND');
        const fresh = await album(keyDinner.id, undefined, reset.data.album_key);
        assertStatus(fresh, 200);
        assert.equal(fresh.data.can_view_dinner, false);
        const asShare = await album(keyDinner.id, undefined, keyShare);
        assertStatus(asShare, 200);
        assert.equal(asShare.data.can_view_dinner, true);
    });

    await test('密钥：私密改公开后 album_key 清空，旧二维码链接仍能打开', async () => {
        const publish = await patchSchedule(keyDinner.id, { visibility: 'public' });
        assertStatus(publish, 200);
        assert.equal(publish.data.visibility, 'public');
        assert.equal(hasOwn(publish.data, 'album_key'), false);
        assert.equal(sql.prepare('SELECT album_key FROM DinnerEvent WHERE id = ?').get(keyDinner.id).album_key, null);
        const oldLink = await album(keyDinner.id, undefined, keyBefore);
        assertStatus(oldLink, 200);
        const wrong = await album(keyDinner.id, undefined, 'still-wrong');
        assertStatus(wrong, 200);
        const publicDetail = await detail(keyDinner.id, host);
        assert.equal(hasOwn(publicDetail.data, 'album_key'), false);
    });

    console.log('\n== 11. 地点下的聚餐 ==');

    await test('地点聚餐：只列已开始、成员至少 2、关联该地点的公开或自己的私密，按新到旧', async () => {
        const p1 = await createDinner(createBody('地点聚餐一', { place_name: '验收聚餐餐厅', place_id: place2Id }));
        const p2 = await createDinner(createBody('地点聚餐二', { place_name: '验收聚餐餐厅', place_id: place2Id }));
        const p3 = await createDinner(createBody('地点聚餐三', { place_name: '验收聚餐餐厅', place_id: place2Id }));
        await joinDinner(p1, member);
        await joinDinner(p2, member);
        await joinDinner(p3, member);
        startHoursAgo(p1.id, 1);
        startHoursAgo(p2.id, 2);
        startHoursAgo(p3.id, 3);

        const pFuture = await createDinner(createBody('未开始的地点聚餐', { place_name: '验收聚餐餐厅', place_id: place2Id }));
        await joinDinner(pFuture, member);
        const pSolo = await createDinner(createBody('只有发起人的聚餐', { place_name: '验收聚餐餐厅', place_id: place2Id }));
        startHoursAgo(pSolo.id, 1);
        const pUnlinked = await createDinner(createBody('没有关联地点'));
        await joinDinner(pUnlinked, member);
        startHoursAgo(pUnlinked.id, 1);

        const pPrivate = await createDinner(createBody('成员私密聚餐', {
            visibility: 'private', place_name: '验收聚餐餐厅', place_id: place2Id
        }), member);
        await joinDinner(pPrivate, host);
        startHoursAgo(pPrivate.id, 0.5);
        const pForeignPrivate = await createDinner(createBody('别人的私密聚餐', {
            visibility: 'private', place_name: '验收聚餐餐厅', place_id: place2Id
        }), third);
        await joinDinner(pForeignPrivate, other);
        startHoursAgo(pForeignPrivate.id, 0.5);

        const url = `/places/${place2Id}/dinners`;
        const page = await call('GET', `${url}?limit=2`, host);
        assertStatus(page, 200);
        assert.equal(page.data.total, 4, `实际 ${JSON.stringify(page.data.items)}`);
        assert.equal(page.data.items.length, 2);
        assert.deepEqual(page.data.items.map(item => item.id), [pPrivate.id, p1.id]);
        assert.ok(page.data.next);
        for (const item of page.data.items) {
            assert.deepEqual(Object.keys(item).sort(), ['cover_url', 'id', 'photo_count', 'start_time', 'title', 'visibility'].sort());
        }
        assert.equal(page.data.items[0].visibility, 'private');
        assert.equal(page.data.items[1].visibility, 'public');
        const secondPage = await call('GET', `${url}?limit=2&cursor=${page.data.next}`, host);
        assertStatus(secondPage, 200);
        assert.deepEqual(secondPage.data.items.map(item => item.id), [p2.id, p3.id]);
        assert.equal(secondPage.data.next, null);
        assert.equal(page.data.total, 4);

        const asOther = await call('GET', `${url}?limit=20`, other);
        assertStatus(asOther, 200);
        assert.deepEqual(asOther.data.items.map(item => item.id), [pForeignPrivate.id, p1.id, p2.id, p3.id]);
        assert.equal(asOther.data.total, 4);

        const placeDetailHost = await call('GET', `/places/${place2Id}`, host);
        assertStatus(placeDetailHost, 200);
        assert.equal(placeDetailHost.data.dinner_count, 4);
        const placeDetailOther = await call('GET', `/places/${place2Id}`, other);
        assert.equal(placeDetailOther.data.dinner_count, 4);
    });

    await test('地点聚餐：照片数/封面用最新照片，屏蔽发起人后消失', async () => {
        const firstPublic = sql.prepare("SELECT id FROM DinnerEvent WHERE title = '地点聚餐一'").get().id;
        const foreignPrivateId = sql.prepare("SELECT id FROM DinnerEvent WHERE title = '别人的私密聚餐'").get().id;
        const photo = await postPhoto(firstPublic, member, png);
        assertStatus(photo, 201);
        const latest = await postPhoto(firstPublic, host, png);
        assertStatus(latest, 201);
        const page = await call('GET', `/places/${place2Id}/dinners?limit=20`, host);
        const item = page.data.items.find(row => row.id === firstPublic);
        assert.equal(item.photo_count, 2);
        assert.equal(item.cover_url, latest.data.url);
        sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(other.id, host.id);
        const blocked = await call('GET', `/places/${place2Id}/dinners?limit=20`, other);
        assertStatus(blocked, 200);
        assert.deepEqual(blocked.data.items.map(row => row.id), [foreignPrivateId]);
        const blockedPlace = await call('GET', `/places/${place2Id}`, other);
        assertStatus(blockedPlace, 200, '屏蔽发起人后的地点详情');
        assert.equal(blockedPlace.data.dinner_count, 1);
        sql.prepare('DELETE FROM UserBlock WHERE user_id = ? AND blocked_id = ?').run(other.id, host.id);
    });

    await test('地点聚餐：地点不可见/ID 无效/游标无效的错误', async () => {
        const hidden = await call('GET', `/places/${hiddenPlaceId}/dinners`);
        assertCode(hidden, 404, 'PLACE_NOT_FOUND');
        const invalid = await call('GET', '/places/not-an-id/dinners');
        assertCode(invalid, 404, 'PLACE_NOT_FOUND');
        const badCursor = await call('GET', `/places/${place2Id}/dinners?cursor=bad-cursor`, host);
        assertCode(badCursor, 400, 'DINNER_CURSOR_INVALID');
    });

    console.log('\n== 12. 数据清理 ==');

    await test('删聚餐：卡片、照片行与图片文件都删除', async () => {
        const doomed = await createDinner(createBody('要删除的聚餐', {
            visibility: 'private', place_name: '验收餐厅', place_id: placeId
        }));
        await joinDinner(doomed, member);
        startHoursAgo(doomed.id, 1);
        const photo = await postPhoto(doomed.id, member, png);
        assertStatus(photo, 201);
        const card = await putCard(doomed.id, host, { style: 'frame', background_photo_ids: [photo.data.id] });
        assertStatus(card, 200);
        const backgroundUrl = card.data.memorial_card.backgrounds[0].url;
        const deleted = await call('DELETE', `/dinners/${doomed.id}`, host);
        assertStatus(deleted, 200);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM DinnerCard WHERE dinner_id = ?').get(doomed.id).n, 0);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM DinnerPhoto WHERE dinner_id = ?').get(doomed.id).n, 0);
        assertGone(photo.data.url);
        assertCode(await detail(doomed.id, host), 404, 'DINNER_NOT_FOUND');
        assertCode(await call('GET', backgroundUrl, host), 404, 'DINNER_CARD_BACKGROUND_NOT_FOUND');
    });

    await test('注销账号：该账号上传的照片行和文件都删除', async () => {
        const owned = await createDinner(createBody('注销者的聚餐', { visibility: 'private' }), leaver);
        await joinDinner(owned, member);
        startHoursAgo(owned.id, 1);
        const ownPhoto = await postPhoto(owned.id, leaver, png);
        assertStatus(ownPhoto, 201);
        const othersPhoto = await postPhoto(owned.id, member, png);
        assertStatus(othersPhoto, 201);
        const removed = await call('DELETE', '/users/me', leaver);
        assertStatus(removed, 200);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM DinnerPhoto WHERE uploader_id = ?').get(leaver.id).n, 0);
        assertGone(ownPhoto.data.url);
        assert.equal(fileExists(othersPhoto.data.url), true);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM DinnerPhoto WHERE dinner_id = ?').get(owned.id).n, 1);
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
