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

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dinner-album-'));
Object.assign(process.env, {
    DB_FILE: path.join(directory, 'test.sqlite'), UPLOADS_DIR: path.join(directory, 'uploads'),
    LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false', IMAGE_STORAGE: 'local', OSS_PREFIX: 'food',
    OSS_PUBLIC_BASE_URL: '', ANTI_SCRAPE_MODE: 'off', JWT_SECRET: 'synthetic-dinner-album-secret-32-characters'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
require('../helpers/localRatingSummaries').useLocalRatingSummaries();

const { db, init } = require('../../infrastructure/database');
const { beijingClock, DAY_MS } = require('../../infrastructure/beijingClock');
const { setSessionStoreForTesting, requireAuth } = require('../../modules/accounts/middleware/auth');
const { createSessionStore } = require('../../modules/accounts/services/sessions');
const { albumTiming } = require('../../modules/community/services/dinnerMemories');
const storage = require('../../modules/media/services/imageStorage');
const dinners = require('../../modules/community/routes/dinners');
const sql = db._raw;
const sessions = createSessionStore(new FakeRedis());
const now = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
const mount = id => `/dinners/${id}`;
const keyParam = key => `?key=${encodeURIComponent(key)}`;
const start = (id, hours = -1) => sql.prepare('UPDATE DinnerEvent SET start_time = ? WHERE id = ?').run(now(hours), id);
const storedBackgroundIds = id => JSON.parse(sql.prepare('SELECT background_photo_ids FROM DinnerCard WHERE dinner_id = ?').get(id).background_photo_ids);
const diskPath = url => path.join(storage.LOCAL_UPLOAD_DIR, storage.localUploadName(url));
const assertGone = url => assert.equal(fs.existsSync(diskPath(url)), false, url);

function checkMigration() {
    sql.exec(`
        CREATE TABLE DinnerEvent (
            id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT, place_name TEXT, start_time DATETIME,
            max_participants INTEGER, contact_info TEXT, creator_id TEXT NOT NULL, status TEXT DEFAULT 'open',
            visibility TEXT DEFAULT 'public', share_key TEXT, created_time DATETIME DEFAULT CURRENT_TIMESTAMP, updated_time DATETIME
        );
        INSERT INTO DinnerEvent (title, creator_id, visibility, share_key) VALUES ('旧私密聚餐', 'legacy', 'private', 'legacy-share');
        INSERT INTO DinnerEvent (title, creator_id) VALUES ('旧公开聚餐', 'legacy');
        CREATE TABLE DinnerCard (
            dinner_id INTEGER PRIMARY KEY REFERENCES DinnerEvent(id) ON DELETE CASCADE,
            style TEXT NOT NULL CHECK (style IN ('fade', 'frame')), title TEXT, description TEXT,
            background_url TEXT, updated_by TEXT REFERENCES User(id) ON DELETE SET NULL, updated_at TEXT
        );
        CREATE TABLE ImageUpload (
            object_key TEXT PRIMARY KEY NOT NULL, url TEXT NOT NULL, user_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('place', 'avatar')), source TEXT NOT NULL,
            request_id TEXT, bytes INTEGER, created_at_ms INTEGER
        );
        CREATE INDEX test_legacy_upload_kind ON ImageUpload(kind);
        INSERT INTO ImageUpload VALUES ('food/place.png', '/uploads/place.png', 'legacy', 'place', 'upload', 'old', 200, 12);
        CREATE TABLE OssImageFlag (
            id INTEGER PRIMARY KEY, object_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('place','avatar')),
            risk_level TEXT NOT NULL, labels TEXT NOT NULL, hit_count INTEGER NOT NULL DEFAULT 1,
            first_seen_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
            handled_by TEXT, handled_at_ms INTEGER, object_state TEXT NOT NULL DEFAULT 'in_place',
            cdn_state TEXT NOT NULL DEFAULT 'not_needed', cdn_task_id TEXT
        );
        INSERT INTO OssImageFlag (id, object_key, kind, risk_level, labels, first_seen_ms, last_seen_ms)
            VALUES (7, 'food/avatar.png', 'avatar', 'medium', '[]', 20, 21);
    `);
    init();
    assert.equal(sql.pragma('table_info(DinnerCard)').find(row => row.name === 'background_photo_ids')?.type, 'TEXT');
    const keys = () => sql.prepare('SELECT album_key FROM DinnerEvent ORDER BY id').all().map(row => row.album_key);
    const first = keys();
    // 相册密钥：12 位大写字母和数字（纪念卡二维码按字母数字模式编码）
    assert.match(first[0], /^[0-9A-Z]{12}$/);
    assert.equal(first[1], null);
    // 早期测试库里的旧格式密钥在启动时换成新格式，新格式的不动
    sql.prepare("UPDATE DinnerEvent SET album_key = 'old-base64url-key_abcdef' WHERE id = 1").run();
    init();
    assert.match(keys()[0], /^[0-9A-Z]{12}$/);
    first[0] = keys()[0];
    assert.throws(() => sql.prepare('UPDATE DinnerEvent SET album_key = ? WHERE id = 2').run(first[0]), /UNIQUE/);
    assert.equal(sql.prepare("SELECT request_id FROM ImageUpload WHERE object_key = 'food/place.png'").get().request_id, 'old');
    assert.equal(sql.prepare('SELECT last_seen_ms FROM OssImageFlag WHERE id = 7').get().last_seen_ms, 21);
    assert.equal(sql.pragma('index_list(ImageUpload)').some(row => row.name === 'test_legacy_upload_kind'), true);
    assert.equal(sql.pragma('index_list(OssImageFlag)').some(row => row.name === 'idx_oss_image_flag_status'), true);
    assert.equal(sql.pragma('index_list(DinnerEvent)').some(row => row.name === 'idx_dinnerevent_place'), true);
    init();
    assert.deepEqual(keys(), first);
    assert.equal(sql.pragma('table_info(DinnerCard)').filter(row => row.name === 'background_photo_ids').length, 1);
    for (const table of ['ImageUpload', 'OssImageFlag']) {
        assert.match(sql.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(table).sql, /'dinner'/);
        assert.throws(() => sql.prepare(`UPDATE ${table} SET kind = 'invalid'`).run(), /CHECK/);
    }
    assert.deepEqual(sql.pragma('foreign_key_check'), []);
    assert.equal(albumTiming({ start_time: '2025-01-01 00:00:00' }, Date.parse('2025-01-01T00:00:00Z')).album_open, true);
    assert.equal(albumTiming({ start_time: '2025-01-01 00:00:00' }, Date.parse('2025-01-08T00:00:00Z')).album_open, false);
}

async function makeUser(username, role = null) {
    const id = randomUUID();
    sql.prepare('INSERT INTO User (id, username, admin_level) VALUES (?, ?, ?)').run(id, username, role);
    const { sid } = await sessions.createSession(id);
    return { id, username, token: jwt.sign({ id, sid }, process.env.JWT_SECRET, { algorithm: 'HS256' }) };
}

function form(fields, file, field) {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    if (file) body.append(field, new Blob([file], { type: 'image/png' }), 'sample.png');
    return body;
}

function expectCode(result, status, code) {
    assert.equal(result.status, status, JSON.stringify(result.data));
    assert.equal(result.data.code, code);
    assert.match(result.data.error, /\p{Script=Han}/u);
}

async function main() {
    checkMigration();
    setSessionStoreForTesting(sessions);
    const host = await makeUser('发起人');
    const member = await makeUser('参加者');
    const guest = await makeUser('其他住民');
    const moderator = await makeUser('内容管理员', 'KOMACHI');
    const admin = await makeUser('站点管理员', 'YUYUKO');
    const png = await sharp({ create: { width: 1300, height: 60, channels: 3, background: '#a44' } }).png().toBuffer();
    const jpeg = await sharp(png).withExif({ IFD0: { Artist: 'test-removal' } }).jpeg().toBuffer();
    const webp = await sharp(png).webp().toBuffer();
    const gif = await sharp(png).gif().toBuffer();
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1);
    fs.mkdirSync(storage.LOCAL_UPLOAD_DIR, { recursive: true });
    fs.writeFileSync(path.join(storage.LOCAL_UPLOAD_DIR, 'place.png'), png);
    fs.writeFileSync(path.join(storage.LOCAL_UPLOAD_DIR, 'changed.png'), await sharp(png).resize({ width: 500 }).png().toBuffer());
    const insertPlace = sql.prepare('INSERT INTO Place (name, longitude, latitude, exterior_images, creator_id, moderation_status) VALUES (?, 120, 30, ?, ?, ?)');
    const place = Number(insertPlace.run('测试餐厅', '["/uploads/place.png"]', host.id, 'visible').lastInsertRowid);
    const hidden = Number(insertPlace.run('测试餐厅', '["/uploads/place.png"]', host.id, 'pending').lastInsertRowid);
    const foreign = Number(insertPlace.run('外链餐厅', '["https://external.test/a.png","/uploads/place.png"]', host.id, 'visible').lastInsertRowid);

    const app = express();
    app.use(cors(), express.json());
    app.use('/dinners', dinners);
    app.use('/api/dinners', dinners);
    app.use('/places', require('../../modules/places/routes/places'));
    app.use('/users', require('../../modules/accounts/routes/users'));
    app.use('/admin/users', requireAuth, require('../../modules/admin/routes/adminUsers'));
    app.use('/admin/general-users', requireAuth, require('../../modules/admin/routes/adminGeneralUsers'));
    app.use('/admin/image-moderation', require('../../modules/admin/routes/adminImageModeration'));
    const server = await new Promise(resolve => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const call = async (method, url, user, body) => {
        const headers = { Origin: 'https://frontend.test' };
        if (user) headers.Authorization = `Bearer ${user.token}`;
        if (body !== undefined && !(body instanceof FormData)) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers, body });
        const type = response.headers.get('content-type') ?? '';
        const data = type.includes('json') ? await response.json()
            : type.startsWith('image/jpeg') ? Buffer.from(await response.arrayBuffer()) : await response.text();
        return { data, status: response.status, headers: response.headers };
    };
    const create = async (settings = {}, owner = host) => {
        const result = await call('POST', '/dinners', owner, { title: '聚餐测试', start_time: now(2), ...settings });
        assert.equal(result.status, 201, JSON.stringify(result.data));
        return result.data;
    };
    const get = (id, user, key) => call('GET', mount(id) + (key === undefined ? '' : keyParam(key)), user);
    const album = (id, user, key) => call('GET', mount(id) + '/album' + (key === undefined ? '' : keyParam(key)), user);
    const patch = (id, body, user = host, endpoint = 'schedule') => call('PATCH', mount(id) + '/' + endpoint, user, body);
    const card = (id, user, fields = { style: 'fade' }) => call('PUT', mount(id) + '/card', user, fields);
    const photo = (id, user, file = png) => call('POST', mount(id) + '/photos', user, form({}, file, 'image'));
    const removePhoto = (id, photoId, user) => call('DELETE', mount(id) + '/photos/' + photoId, user);
    const join = async (dinner, user = member) => {
        const response = await call('PUT', mount(dinner.id) + '/participants/me', user,
            dinner.share_key ? { key: dinner.share_key } : {});
        assert.equal(response.status, 200, JSON.stringify(response.data));
    };
    const seed = sql.prepare('INSERT INTO DinnerPhoto (dinner_id, uploader_id, url, created_at) VALUES (?, ?, ?, ?)');

    async function checkAlbumAccess(dinner, photos, { started, open }) {
        const viewers = [
            [host, true, true], [moderator, true, false], [member, started, open],
            [guest, started, false, dinner.share_key], [undefined, started, false, dinner.share_key]
        ];
        if (dinner.album_key) viewers.push([undefined, started, false, dinner.album_key]);
        for (const [user, visible, canUpload, key] of viewers) {
            const expected = visible ? photos.map(({ id, url }) => ({ id, url })) : [];
            const view = await album(dinner.id, user, key);
            assert.equal(view.status, 200);
            assert.equal(view.data.dinner.has_started, started);
            assert.equal(view.data.dinner.album_open, open);
            assert.equal(view.data.is_organizer, user === host);
            assert.equal(view.data.can_upload, canUpload);
            assert.equal(view.data.total, expected.length);
            assert.deepEqual(view.data.photos.map(({ id, url }) => ({ id, url })), expected);
            if (key && key === dinner.album_key) continue;
            const detail = await get(dinner.id, user, key);
            assert.equal(detail.status, 200);
            assert.deepEqual(detail.data.album, {
                photo_count: expected.length, preview: expected.slice(0, 4), can_upload: canUpload
            });
        }
    }

    try {
        expectCode(await call('POST', '/dinners', host, { title: '过去', start_time: now(-1) }), 400, 'DINNER_START_TIME_INVALID');
        const undated = await create({ start_time: null, place_name: '测试餐厅', place_id: hidden });
        assert.equal(undated.place_id, null);
        assert.equal(undated.has_started, false);
        assert.equal(undated.album_closes_at, null);
        assert.equal(undated.memorial_card, undefined);
        expectCode(await card(undated.id, host), 409, 'DINNER_CARD_NOT_READY');
        await join(undated);
        const early = await photo(undated.id, host);
        assert.equal(early.status, 201);
        expectCode(await photo(undated.id, member), 409, 'DINNER_NOT_STARTED');
        expectCode(await photo(undated.id, guest), 403, 'DINNER_PHOTO_FORBIDDEN');
        await checkAlbumAccess(undated, [early.data], { started: false, open: false });
        sql.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(host.id);
        expectCode(await photo(undated.id, host), 403, 'AUTH_USER_BANNED');
        sql.prepare('UPDATE User SET is_banned = 0 WHERE id = ?').run(host.id);
        start(undated.id);
        await checkAlbumAccess(undated, [early.data], { started: true, open: true });

        const dinner = await create({ visibility: 'private', place_name: '  测试餐厅  ', place_id: place });
        const { id, album_key: albumKey, share_key: shareKey } = dinner;
        assert.equal(dinner.place_id, place);
        assert.equal(dinner.memorial_card.style, 'fade');
        assert.equal(dinner.memorial_card.customized, false);
        const [defaultBackground] = dinner.memorial_card.backgrounds;
        const placeBackground = defaultBackground.url;
        assert.equal(defaultBackground.source, 'place');
        assert.deepEqual(dinner.memorial_card.background_photo_ids, []);
        assert.equal(Object.hasOwn(dinner.memorial_card, 'background'), false);
        await join(dinner);
        assert.equal((await get(id, member)).data.memorial_card, undefined);
        assert.equal((await get(id, member)).data.album_key, albumKey);
        const list = await call('GET', '/dinners', member);
        assert.ok(list.data.some(row => row.id === id));
        assert.ok(list.data.every(row => row.album_key === undefined));
        assert.equal((await get(id, moderator)).data.album_key, undefined);
        assert.equal((await get(id, guest, shareKey)).data.memorial_card, undefined);
        assert.equal((await get(id, guest, shareKey)).data.album_key, undefined);
        for (const [method, endpoint] of [
            ['GET', ''], ['GET', '/share'], ['GET', '/og-image'], ['PUT', '/participants/me'],
            ['PUT', '/proposals/me'], ['POST', `/proposals/${member.id}/comments`]
        ]) {
            const response = await call(method, mount(id) + endpoint + keyParam(albumKey), guest);
            assert.equal(response.status, 404);
            assert.equal(JSON.stringify(response.data).includes(albumKey), false);
        }
        for (const endpoint of ['/share', '/og-image']) {
            const response = await call('GET', mount(id) + endpoint + keyParam(shareKey));
            assert.equal(response.status, 200);
            assert.equal(response.data.includes(albumKey), false);
        }
        expectCode(await album(id, undefined, 'wrong'), 404, 'DINNER_ALBUM_NOT_FOUND');
        expectCode(await album(`${id}e0`, host), 404, 'DINNER_ALBUM_NOT_FOUND');
        assert.equal((await album(id, undefined, albumKey)).data.total, 0);
        assert.equal((await album(id, moderator)).data.can_view_dinner, true);
        assert.equal((await album(id, host)).data.can_upload, true);
        assert.equal((await album(id, member)).data.can_upload, false);
        expectCode(await photo(id, member), 409, 'DINNER_NOT_STARTED');
        expectCode(await photo(id, moderator), 403, 'DINNER_PHOTO_FORBIDDEN');
        expectCode(await card(id, member), 403, 'DINNER_CARD_FORBIDDEN');
        assert.equal((await patch(id, { place_name: '测试餐厅' })).data.place_id, place);
        assert.equal((await patch(id, { accept_proposals: false })).data.place_id, place);
        assert.equal((await patch(id, { place_name: '改为手填' })).data.place_id, null);
        assert.equal((await patch(id, { place_name: '别的餐厅', place_id: place })).data.place_id, null);
        assert.equal((await patch(id, { place_name: '测试餐厅', place_id: place })).data.place_id, place);
        assert.equal((await patch(id, { place_id: null })).data.place_id, null);
        assert.equal((await patch(id, { place_name: '测试餐厅', place_id: place })).data.place_id, place);
        const backdrop = await call('GET', placeBackground, host);
        assert.equal(backdrop.status, 200);
        assert.equal(backdrop.headers.get('access-control-allow-origin'), '*');
        assert.match(backdrop.headers.get('content-type'), /image\/jpeg/);
        assert.equal((await sharp(backdrop.data).metadata()).width, 1080);
        expectCode(await call('GET', placeBackground), 404, 'DINNER_CARD_BACKGROUND_NOT_FOUND');
        expectCode(await call('GET', placeBackground, member), 404, 'DINNER_CARD_BACKGROUND_NOT_FOUND');
        sql.prepare('UPDATE Place SET exterior_images = ? WHERE id = ?').run('["/uploads/changed.png"]', place);
        assert.notEqual((await get(id, host)).data.memorial_card.backgrounds[0].url, placeBackground);
        const foreignDinner = await create({ place_name: '外链餐厅', place_id: foreign });
        assert.deepEqual(foreignDinner.memorial_card.backgrounds.map(({ source }) => source), ['place']);
        sql.prepare('DELETE FROM Place WHERE id = ?').run(foreign);
        const removedPlace = (await get(foreignDinner.id, host)).data;
        assert.equal(removedPlace.place_id, null);
        assert.deepEqual(removedPlace.memorial_card.backgrounds, []);
        sql.prepare("UPDATE Place SET moderation_status = 'pending' WHERE id = ?").run(place);
        assert.deepEqual((await get(id, host)).data.memorial_card.backgrounds, []);
        sql.prepare("UPDATE Place SET moderation_status = 'visible' WHERE id = ?").run(place);

        for (const fields of [{ style: 'bad' }, { style: 'fade', title: '😀'.repeat(61) },
            { style: 'frame', description: '文'.repeat(201) }, { style: 'fade', description: '<b>富文本</b>' }]) {
            expectCode(await card(id, host, fields), 400, 'DINNER_CARD_INVALID');
        }
        expectCode(await card(id, host, form({ style: 'fade' }, jpeg, 'background')), 400, 'DINNER_CARD_INVALID');
        const updated = await card(id, host, { style: 'frame', title: '😀'.repeat(60), description: '   文字\n\t 照片 ' });
        assert.equal(updated.status, 200, JSON.stringify(updated.data));
        assert.equal(updated.data.memorial_card.customized, true);
        assert.equal(updated.data.memorial_card.description, '文字 照片');
        const legacyUrl = '/uploads/legacy-card.png';
        sql.prepare('UPDATE DinnerCard SET background_url = ? WHERE dinner_id = ?').run(legacyUrl, id);
        const legacyCard = await card(id, host, { style: 'fade' });
        assert.equal(legacyCard.status, 200);
        assert.deepEqual(legacyCard.data.memorial_card.backgrounds, updated.data.memorial_card.backgrounds);
        assert.equal(sql.prepare('SELECT background_url FROM DinnerCard WHERE dinner_id = ?').pluck().get(id), legacyUrl);

        const before = await photo(id, host);
        assert.equal(before.status, 201);
        await checkAlbumAccess(dinner, [before.data], { started: false, open: false });
        for (const actor of [host, moderator]) {
            const extra = await photo(id, host);
            assert.equal(extra.status, 201);
            const removed = await removePhoto(id, extra.data.id, actor);
            assert.equal(removed.status, 200);
            assert.deepEqual(removed.data, (await album(id, actor)).data);
            assert.equal(removed.data.is_organizer, actor === host);
            assert.equal(removed.data.can_upload, actor === host);
            assert.deepEqual(removed.data.photos.map(p => p.id), [before.data.id]);
            assertGone(extra.data.url);
            const actions = sql.prepare("SELECT details FROM AdminAudit WHERE action = 'delete-dinner-photo' AND target_user_id = ?").all(host.id);
            assert.deepEqual(actions.map(row => JSON.parse(row.details)),
                actor === host ? [] : [{ dinner_id: id, photo_id: extra.data.id }]);
        }
        const earlyCard = await card(id, host, { style: 'fade', background_photo_ids: [before.data.id] });
        assert.equal(earlyCard.status, 200);
        assert.deepEqual(earlyCard.data.memorial_card.background_photo_ids, [before.data.id]);
        const earlyBackground = earlyCard.data.memorial_card.backgrounds[0].url;
        assert.equal((await call('GET', earlyBackground, host)).status, 200);
        for (const viewer of [member, moderator]) {
            expectCode(await call('GET', earlyBackground, viewer), 404, 'DINNER_CARD_BACKGROUND_NOT_FOUND');
        }

        const reset = await call('POST', mount(id) + '/album-key/reset', host);
        expectCode(await call('POST', mount(id) + '/album-key/reset', member), 403, 'DINNER_ALBUM_KEY_FORBIDDEN');
        expectCode(await album(id, undefined, albumKey), 404, 'DINNER_ALBUM_NOT_FOUND');
        assert.notEqual(reset.data.album_key, albumKey);
        expectCode(await call('POST', mount(undated.id) + '/album-key/reset', host), 409, 'DINNER_ALBUM_KEY_NOT_PRIVATE');
        const publishable = await create({ visibility: 'private' });
        assert.equal((await patch(publishable.id, { visibility: 'public' })).data.album_key, undefined);
        assert.equal(sql.prepare('SELECT album_key FROM DinnerEvent WHERE id = ?').get(publishable.id).album_key, null);
        assert.equal((await album(publishable.id, undefined, publishable.album_key)).status, 200);
        assert.equal((await album(publishable.id, undefined, 'wrong')).status, 200);

        start(id);
        await checkAlbumAccess(reset.data, [before.data], { started: true, open: true });
        assert.deepEqual((await get(id, member)).data.memorial_card, earlyCard.data.memorial_card);
        assert.equal((await call('GET', earlyBackground, member)).status, 200);
        assert.equal((await removePhoto(id, before.data.id, host)).status, 200);
        assert.equal((await call('GET', placeBackground, member)).status, 200);
        assert.equal((await get(id, member)).data.album_open, true);
        assert.ok((await get(id, member)).data.memorial_card);
        assert.equal((await get(id, moderator)).data.memorial_card, undefined);
        expectCode(await call('GET', placeBackground, moderator), 404, 'DINNER_CARD_BACKGROUND_NOT_FOUND');
        expectCode(await patch(id, { place_name: '测试餐厅', place_id: place }, member, 'place'), 403, 'DINNER_PLACE_FORBIDDEN');
        assert.equal((await patch(id, { place_name: '测试餐厅', place_id: place }, host, 'place')).data.place_id, place);
        expectCode(await photo(id, guest), 403, 'DINNER_PHOTO_FORBIDDEN');
        expectCode(await photo(id, member, gif), 400, 'DINNER_IMAGE_INVALID');
        expectCode(await photo(id, member, huge), 413, 'DINNER_IMAGE_TOO_LARGE');
        expectCode(await photo(id, member, null), 400, 'DINNER_IMAGE_INVALID');
        const originalSave = storage.saveImage;
        storage.saveImage = async () => { throw new Error('storage test failure'); };
        try {
            expectCode(await photo(id, member), 502, 'DINNER_IMAGE_SAVE_FAILED');
        } finally { storage.saveImage = originalSave; }
        const firstPhoto = await photo(id, member, jpeg);
        assert.equal(firstPhoto.status, 201, JSON.stringify(firstPhoto.data));
        assert.deepEqual(firstPhoto.data.uploader, { id: member.id, username: member.username });
        assert.equal(firstPhoto.data.can_delete, true);
        assert.match(firstPhoto.data.url, /^\/uploads\/dinners\//);
        assert.equal((await sharp(diskPath(firstPhoto.data.url)).metadata()).exif, undefined);
        const inWindow = await photo(id, host, webp);
        assert.equal(inWindow.status, 201);
        const otherPhoto = inWindow.data;
        const selectedIds = [firstPhoto.data.id, otherPhoto.id];
        const selectedCard = await card(id, host, { style: 'frame', background_photo_ids: selectedIds });
        assert.equal(selectedCard.status, 200, JSON.stringify(selectedCard.data));
        assert.deepEqual(storedBackgroundIds(id), selectedIds);
        const selected = selectedCard.data.memorial_card;
        assert.deepEqual(selected.background_photo_ids, selectedIds);
        assert.deepEqual(selected.backgrounds.map(({ source }) => source), ['album', 'album']);
        assert.deepEqual((await get(id, member)).data.memorial_card, selected);
        for (const [index, { url }] of selected.backgrounds.entries()) {
            assert.match(url, new RegExp(`^/dinners/${id}/card/background/${index}\\?v=[a-f0-9]+`));
            const response = await call('GET', url, member);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('cache-control'), 'private, no-store');
            assert.equal((await sharp(response.data).metadata()).format, 'jpeg');
        }
        const keptCard = await card(id, host, { style: 'frame' });
        assert.deepEqual(keptCard.data.memorial_card.backgrounds, selected.backgrounds);
        const cleared = await card(id, host, { style: 'frame', background_photo_ids: [] });
        assert.deepEqual(cleared.data.memorial_card.background_photo_ids, []);
        assert.equal(cleared.data.memorial_card.backgrounds[0].source, 'place');
        assert.ok(fs.existsSync(diskPath(firstPhoto.data.url)));
        assert.equal((await card(id, host, { style: 'frame', background_photo_ids: selectedIds })).status, 200);
        for (const suffix of ['', '?qq_aio_chat_type=2', '&from=share', '#preview']) {
            const byAlbum = await album(id, guest, reset.data.album_key + suffix);
            assert.equal(byAlbum.headers.get('cache-control'), 'private, no-store');
            assert.equal(byAlbum.data.can_view_dinner, false);
            assert.equal(byAlbum.data.can_upload, false);
            assert.equal(byAlbum.data.total, 2);
            assert.deepEqual(byAlbum.data.photos.map(p => p.id), [otherPhoto.id, firstPhoto.data.id]);
            assert.ok(byAlbum.data.photos.every(p => !p.uploader));
            const byShare = await album(id, undefined, shareKey + suffix);
            assert.equal(byShare.data.can_view_dinner, true);
            assert.equal(byShare.data.photos[0].uploader.id, host.id);
        }
        assert.equal((await call('GET', `/api/dinners/${id}/album${keyParam(reset.data.album_key)}`)).data.total, 2);
        // 有的扫码器会把整条链接转成小写：相册密钥不分大小写
        assert.match(reset.data.album_key, /^[0-9A-Z]{12}$/);
        const lowered = await album(id, guest, reset.data.album_key.toLowerCase());
        assert.equal(lowered.status, 200);
        assert.equal(lowered.data.can_view_dinner, false);
        assert.deepEqual((await get(id, member)).data.album, {
            photo_count: 2, preview: [otherPhoto, firstPhoto.data].map(({ id: photoId, url }) => ({ id: photoId, url })), can_upload: true
        });
        sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(member.id, host.id);
        assert.deepEqual((await album(id, member)).data.photos.map(p => p.id), [firstPhoto.data.id]);
        sql.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(member.id);
        assert.deepEqual((await album(id, undefined, shareKey)).data.photos.map(p => p.id), [otherPhoto.id]);
        const afterBan = (await get(id, host)).data.memorial_card;
        assert.deepEqual(afterBan.background_photo_ids, [otherPhoto.id]);
        assert.equal(afterBan.backgrounds.length, 1);
        assert.notEqual(afterBan.backgrounds[0].url, selected.backgrounds[0].url);
        expectCode(await card(id, host, { style: 'fade', background_photo_ids: selectedIds }), 400, 'DINNER_CARD_INVALID');
        assert.deepEqual(storedBackgroundIds(id), selectedIds);
        sql.prepare('UPDATE User SET is_banned = 0 WHERE id = ?').run(member.id);
        sql.prepare('DELETE FROM UserBlock WHERE user_id = ?').run(member.id);

        const publicDinner = await create({ place_name: '测试餐厅', place_id: place }, guest);
        const singleDinner = await create({ place_name: '测试餐厅', place_id: place });
        const futureDinner = await create({ place_name: '测试餐厅', place_id: place });
        await join(publicDinner);
        await join(futureDinner);
        const futurePhoto = await photo(futureDinner.id, host);
        assert.equal(futurePhoto.status, 201);
        await checkAlbumAccess(futureDinner, [futurePhoto.data], { started: false, open: false });
        start(publicDinner.id, -0.5);
        start(singleDinner.id);
        const cover = (await photo(publicDinner.id, member)).data;
        const lastCover = (await photo(publicDinner.id, guest)).data;
        sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(host.id, member.id);
        const placeUrl = `/places/${place}/dinners`;
        const page = await call('GET', placeUrl + '?limit=1', host);
        assert.equal(page.data.total, 2);
        assert.equal(page.data.items[0].id, publicDinner.id);
        assert.equal(page.data.items[0].cover_url, lastCover.url);
        assert.equal(page.data.items[0].photo_count, 1);
        const remaining = await call('GET', placeUrl + '?cursor=' + page.data.next, host);
        assert.deepEqual(remaining.data.items.map(row => row.id), [id]);
        assert.equal(remaining.data.next, null);
        assert.equal((await call('GET', `/places/${place}`, host)).data.dinner_count, 2);
        assert.equal((await call('GET', placeUrl)).data.total, 1);
        assert.equal((await call('GET', `/places/${place}`)).data.dinner_count, 1);
        sql.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(guest.id);
        assert.equal((await call('GET', placeUrl)).data.items[0].cover_url, cover.url);
        sql.prepare('UPDATE User SET is_banned = 0 WHERE id = ?').run(guest.id);
        sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(host.id, guest.id);
        assert.deepEqual((await call('GET', placeUrl, host)).data.items.map(row => row.id), [id]);
        sql.prepare('DELETE FROM UserBlock WHERE user_id = ?').run(host.id);
        expectCode(await call('GET', `/places/${hidden}/dinners`), 404, 'PLACE_NOT_FOUND');
        expectCode(await call('GET', `/places/${place}e0/dinners`), 404, 'PLACE_NOT_FOUND');
        expectCode(await call('GET', placeUrl + '?cursor=bad'), 400, 'DINNER_CURSOR_INVALID');
        expectCode(await removePhoto(id, cover.id, host), 404, 'DINNER_PHOTO_NOT_FOUND');
        expectCode(await removePhoto(id, 'invalid', host), 404, 'DINNER_PHOTO_NOT_FOUND');
        expectCode(await removePhoto(id, firstPhoto.data.id, guest), 403, 'DINNER_PHOTO_FORBIDDEN');

        start(id, -169);
        const late = await photo(id, host);
        assert.equal(late.status, 201);
        await checkAlbumAccess(reset.data, [late.data, otherPhoto, firstPhoto.data], { started: true, open: false });
        assert.equal((await removePhoto(id, late.data.id, host)).status, 200);
        expectCode(await photo(id, member), 409, 'DINNER_ALBUM_CLOSED');
        expectCode(await photo(id, guest), 403, 'DINNER_PHOTO_FORBIDDEN');
        assert.equal((await patch(id, { place_id: null }, host, 'place')).data.place_id, null);
        assert.equal((await patch(id, { place_name: '测试餐厅', place_id: place }, host, 'place')).data.place_id, place);
        assert.equal((await patch(id, { place_name: '测试餐厅' }, host, 'place')).data.place_id, place);
        assert.equal((await card(id, host, { style: 'frame' })).status, 200);
        const deleted = await removePhoto(id, firstPhoto.data.id, moderator);
        assert.equal(deleted.status, 200);
        assert.equal(deleted.data.total, 1);
        assertGone(firstPhoto.data.url);
        assert.deepEqual((await get(id, member)).data.memorial_card.background_photo_ids, [otherPhoto.id]);
        const audit = sql.prepare("SELECT target_user_id, details FROM AdminAudit WHERE action = 'delete-dinner-photo' AND target_user_id = ?").get(member.id);
        assert.equal(audit.target_user_id, member.id);
        assert.deepEqual(JSON.parse(audit.details), { dinner_id: id, photo_id: firstPhoto.data.id });
        assert.equal((await removePhoto(id, otherPhoto.id, host)).data.total, 0);
        assertGone(otherPhoto.url);
        const fallback = (await get(id, member)).data.memorial_card;
        assert.deepEqual(fallback.background_photo_ids, []);
        assert.deepEqual(fallback.backgrounds.map(({ source }) => source), ['place']);
        assert.deepEqual(storedBackgroundIds(id), selectedIds);
        assert.equal((await removePhoto(publicDinner.id, cover.id, guest)).status, 200, '发起人可删他人');
        assertGone(cover.url);
        assert.equal((await removePhoto(publicDinner.id, lastCover.id, guest)).status, 200, '上传者可删自己');
        assertGone(lastCover.url);

        // 用数据库铺满额度，真实并发上传必须先各写完一个文件再竞争最后的名额。
        const quotaHost = await makeUser('额度测试发起人');
        const quotaDinner = await create({}, quotaHost);
        const testDate = new Date();
        const dayStart = testDate.getTime() - beijingClock(testDate).msOfDay;
        const today = new Date(dayStart).toISOString();
        const yesterday = new Date(dayStart - DAY_MS).toISOString();
        const seedMany = (count, event, user, createdAt) => {
            for (let i = 0; i < count; i += 1) seed.run(event, user.id, `https://seed.test/${i}`, createdAt);
        };
        seedMany(30, quotaDinner.id, quotaHost, yesterday);
        expectCode(await photo(quotaDinner.id, quotaHost), 409, 'DINNER_PHOTO_LIMIT');
        sql.prepare('DELETE FROM DinnerPhoto WHERE dinner_id = ?').run(quotaDinner.id);
        seedMany(30, undated.id, quotaHost, today);
        seedMany(30, publishable.id, quotaHost, today);
        expectCode(await photo(quotaDinner.id, quotaHost), 429, 'DINNER_PHOTO_DAILY_LIMIT');
        sql.prepare('DELETE FROM DinnerPhoto WHERE uploader_id = ?').run(quotaHost.id);
        seedMany(299, quotaDinner.id, guest, yesterday);
        const existingFiles = fs.readdirSync(path.join(storage.LOCAL_UPLOAD_DIR, 'dinners')).length;
        let release;
        const entered = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('并发上传未同时到达存储')), 5000);
            release = () => { clearTimeout(timeout); resolve(); };
        });
        let writes = 0;
        storage.saveImage = async (...args) => {
            const url = await originalSave(...args);
            if (++writes === 2) release();
            await entered;
            return url;
        };
        let race;
        try { race = await Promise.all([photo(quotaDinner.id, quotaHost), photo(quotaDinner.id, quotaHost)]); }
        finally { storage.saveImage = originalSave; }
        assert.equal(writes, 2);
        assert.deepEqual(race.map(result => result.status).sort(), [201, 409]);
        expectCode(race.find(result => result.status === 409), 409, 'DINNER_ALBUM_FULL');
        assert.equal(fs.readdirSync(path.join(storage.LOCAL_UPLOAD_DIR, 'dinners')).length, existingFiles + 1);
        expectCode(await photo(quotaDinner.id, quotaHost), 409, 'DINNER_ALBUM_FULL');
        start(quotaDinner.id);
        assert.equal((await album(quotaDinner.id)).data.total, 300);
        const preview = (await get(quotaDinner.id)).data.album.preview;
        assert.equal(preview.length, 4);
        assert.equal(preview[0].id, race.find(result => result.status === 201).data.id);
        sql.prepare('INSERT OR REPLACE INTO DinnerPhotoUploadDay VALUES (?, ?, 60)').run(quotaHost.id, today);
        assert.equal((await removePhoto(quotaDinner.id, race.find(result => result.status === 201).data.id, quotaHost)).status, 200);
        expectCode(await photo(quotaDinner.id, quotaHost), 429, 'DINNER_PHOTO_DAILY_LIMIT');
        sql.prepare('DELETE FROM DinnerPhotoUploadDay WHERE uploader_id = ?').run(quotaHost.id);

        // 管理移除照片后，纪念卡读取时自动回退到地点门面照。
        const flagged = (await photo(publicDinner.id, member)).data;
        assert.equal((await card(publicDinner.id, guest, { style: 'fade', background_photo_ids: [flagged.id] })).status, 200);
        const flagId = sql.prepare(`INSERT INTO OssImageFlag (object_key, kind, risk_level, labels, first_seen_ms, last_seen_ms)
            VALUES (?, 'dinner', 'high', '[]', 30, 30)`).run(storage.objectKeyForUrl(flagged.url)).lastInsertRowid;
        const flags = await call('GET', '/admin/image-moderation?kind=dinner', admin);
        assert.deepEqual(flags.data.items[0].dinners.map(row => row.field), ['photo']);
        const moderated = await call('POST', `/admin/image-moderation/${flagId}/remove`, admin);
        assert.equal(moderated.status, 200, JSON.stringify(moderated.data));
        assert.deepEqual(moderated.data.dinners, []);
        assert.deepEqual(storedBackgroundIds(publicDinner.id), [flagged.id]);
        const moderatedCard = (await get(publicDinner.id, guest)).data.memorial_card;
        assert.deepEqual(moderatedCard.background_photo_ids, []);
        assert.deepEqual(moderatedCard.backgrounds.map(({ source }) => source), ['place']);
        assert.equal((await album(publicDinner.id)).data.total, 0);
        assertGone(flagged.url);
        assert.deepEqual(JSON.parse(sql.prepare("SELECT details FROM AdminAudit WHERE action = 'remove-flagged-image'").get().details).dinner_ids,
            [publicDinner.id]);

        // 三条注销入口收集待删除照片，组织者注销时保留聚餐和卡片。
        for (const [endpoint, actor] of [['/users/me', null], ['/admin/users/', admin], ['/admin/general-users/', moderator]]) {
            const departing = await makeUser(randomUUID());
            const owned = await create({ visibility: 'private', place_name: '测试餐厅', place_id: place }, departing);
            await join(owned);
            start(owned.id);
            const mine = (await photo(owned.id, departing)).data;
            const someoneElses = (await photo(owned.id, member)).data;
            const selected = await card(owned.id, departing, { style: 'frame', background_photo_ids: [mine.id, someoneElses.id] });
            assert.equal(selected.status, 200);
            const removed = await call('DELETE', actor ? endpoint + departing.id : endpoint, actor ?? departing);
            assert.equal(removed.status, 200, JSON.stringify(removed.data));
            assertGone(mine.url);
            assert.equal(sql.prepare('SELECT updated_by FROM DinnerCard WHERE dinner_id = ?').get(owned.id).updated_by, null);
            const surviving = await get(owned.id, member);
            assert.equal(surviving.status, 200);
            assert.equal(surviving.data.memorial_card.style, 'frame');
            assert.deepEqual(surviving.data.memorial_card.background_photo_ids, [someoneElses.id]);
            assert.equal(surviving.data.album.can_upload, true);
            assert.ok((await call('GET', placeUrl, member)).data.items.some(row => row.id === owned.id));
            assert.equal((await photo(owned.id, member)).status, 201);
            assert.ok(fs.existsSync(diskPath(someoneElses.url)));
            expectCode(await card(owned.id, member), 403, 'DINNER_CARD_FORBIDDEN');
            const allUrls = (await album(owned.id, member)).data.photos.map(row => row.url);
            assert.equal((await call('DELETE', mount(owned.id), moderator)).status, 200);
            for (const url of allUrls) assertGone(url);
            assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM DinnerCard WHERE dinner_id = ?').get(owned.id).n, 0);
            assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM DinnerPhoto WHERE dinner_id = ?').get(owned.id).n, 0);
        }
        assert.deepEqual(sql.pragma('foreign_key_check'), []);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

main().then(() => console.log('聚餐纪念卡、相册、地点关联、迁移、额度与对象清理测试通过'))
    .catch(error => { console.error(error); process.exitCode = 1; })
    .finally(() => {
        db.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
