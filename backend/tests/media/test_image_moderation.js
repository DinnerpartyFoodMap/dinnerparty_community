'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const express = require('express');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');

const localTest = process.argv[2] === '--local-upload';
const temp = localTest ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'foodmap-image-moderation-'));
const token = 'synthetic-callback-token-for-tests-123';
const imageBase = 'https://images.example.test';
const servers = [];

async function listen(server) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
}

async function fakeCloud() {
    const objects = new Map();
    const purges = [];
    const copied = [];
    const deleted = [];
    const reads = [];
    const listings = [];
    const copyFailures = new Set();
    let purgeFails = false;
    let ignoreParamsCode = null;
    const endpoint = await listen(http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const key = decodeURIComponent(url.pathname.slice(1));
        if (url.searchParams.get('list-type') === '2') {
            listings.push(Object.fromEntries(url.searchParams));
            const next = url.searchParams.has('continuation-token');
            return res.writeHead(200, { 'content-type': 'application/xml' }).end(
                `<ListBucketResult><IsTruncated>${!next}</IsTruncated><Contents><Key>${next ? 'other/excluded.png' : 'food/unreferenced.png'}</Key><Size>42</Size></Contents>${next ? '' : '<NextContinuationToken>page-two</NextContinuationToken>'}</ListBucketResult>`
            );
        }
        if (url.searchParams.get('Action') === 'PurgeCaches') {
            purges.push(Object.fromEntries(url.searchParams));
            if (ignoreParamsCode && url.searchParams.get('Type') === 'ignoreparams') {
                return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ Code: ignoreParamsCode }));
            }
            return res.writeHead(purgeFails ? 503 : 200, { 'content-type': 'application/json' })
                .end(JSON.stringify(purgeFails ? { Code: 'Unavailable' } : { TaskId: 'esi-1' }));
        }
        const missing = () => res.writeHead(404, { 'content-type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
        const copy = req.headers['x-oss-copy-source'];
        if (req.method === 'PUT' && copy) {
            const source = decodeURIComponent(copy.replace(/^\/shared-bucket\//, ''));
            if (copyFailures.has(source)) return res.writeHead(500, { 'content-type': 'application/xml' }).end('<Error><Code>InternalError</Code></Error>');
            if (!objects.has(source)) return missing();
            copied.push({ source, target: key, acl: req.headers['x-oss-object-acl'] });
            objects.set(key, { ...objects.get(source), acl: req.headers['x-oss-object-acl'] });
            return res.writeHead(200, { 'content-type': 'application/xml' }).end('<CopyObjectResult><ETag>ok</ETag></CopyObjectResult>');
        }
        if (req.method === 'PUT') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            objects.set(key, { buffer: Buffer.concat(chunks), type: req.headers['content-type'] });
            return res.writeHead(200, { etag: 'ok' }).end();
        }
        if (req.method === 'DELETE') { deleted.push(key); objects.delete(key); return res.writeHead(204).end(); }
        if (!objects.has(key)) return missing();
        const { buffer, type } = objects.get(key);
        if (req.method === 'GET') reads.push({ key, process: url.searchParams.get('x-oss-process') });
        return res.writeHead(200, { 'content-type': type, 'content-length': buffer.length }).end(req.method === 'HEAD' ? undefined : buffer);
    }));
    return { endpoint, objects, purges, copied, deleted, reads, listings, copyFailures, failPurge(value) { purgeFails = value; },
        refuseIgnoreParams(code) { ignoreParamsCode = code; } };
}

function setEnv(cloud) {
    Object.assign(process.env, {
        DB_FILE: path.join(temp, 'image.sqlite'), LOG_DIR: path.join(temp, 'logs'), LOG_TO_FILE: 'true', LOG_TO_CONSOLE: 'false',
        LOG_LEVEL: 'info', LOG_NOISY_PATH_PREFIXES: '/_AMapService,/uploads,/diagnostics/client-auth',
        JWT_SECRET: 'synthetic-test-key-at-least-32-characters', SILICONFLOW_API_KEY: '', DEEPSEEK_API_KEY: '',
        PLACE_MODERATION_ENABLED: 'false', IMAGE_STORAGE: 'oss', OSS_PREFIX: 'food', OSS_QUARANTINE_PREFIX: 'food-removed',
        OSS_REGION: 'oss-cn-hangzhou', OSS_BUCKET: 'shared-bucket', OSS_ENDPOINT: cloud.endpoint, OSS_PUBLIC_BASE_URL: imageBase,
        OSS_ACCESS_KEY_ID: 'fake-id', OSS_ACCESS_KEY_SECRET: 'fake-secret', ESA_ENDPOINT: cloud.endpoint, ESA_SITE_ID: '123465',
        ESA_ACCESS_KEY_ID: '', ESA_ACCESS_KEY_SECRET: '', OSS_MODERATION_CALLBACK_TOKEN: token, OSS_MODERATION_ACCOUNT_UID: 'uid',
        OSS_MODERATION_SEED: 'seed', OSS_MODERATION_CHECKSUM: 'sha256'
    });
    require.cache[require.resolve('../../infrastructure/redis')] = {
        exports: { isReady: () => false, smembers: async () => [], del: async () => 0 }
    };
}

function scan(key, id, risk = 'medium', data = {}) {
    return { Code: 200, RequestId: id, Data: { OssObjectName: key, OssBucketName: 'shared-bucket',
        Results: [{ Service: 'baseline', RiskLevel: risk, Result: [{ Confidence: 45, Label: 'label-a' }] }], ...data } };
}

async function main() {
    const cloud = await fakeCloud();
    setEnv(cloud);
    require('../helpers/localRatingSummaries').useLocalRatingSummaries();
    const { db, init } = require('../../infrastructure/database');
    init();
    const sql = db._raw;
    const storage = require('../../modules/media/services/imageStorage');
    const { requestLogger, errorHandler } = require('../../http/middleware/requestLogger');
    const { requireAuth } = require('../../modules/accounts/middleware/auth');
    const app = express();
    app.use(requestLogger);
    app.use('/internal/oss-moderation', require('../../modules/media/routes/ossModerationCallback'));
    app.use(express.json());
    app.use('/admin/image-moderation', require('../../modules/admin/routes/adminImageModeration'));
    app.use('/upload', requireAuth, require('../../modules/media/routes/upload'));
    app.use('/users', require('../../modules/accounts/routes/users'));
    app.use('/place-requests', require('../../modules/places/routes/placeRequests'));
    app.use('/places', require('../../modules/places/routes/places'));
    app.use('/dinners', require('../../modules/community/routes/dinners'));
    app.use(errorHandler);
    const base = await listen(http.createServer(app));
    const ids = {};
    const auth = {};
    for (const [name, role] of [['komachi', 'KOMACHI'], ['resident', null], ['editor', null], ['departed', null]]) {
        ids[name] = randomUUID();
        sql.prepare('INSERT INTO User (id, username, admin_level) VALUES (?, ?, ?)').run(ids[name], name, role);
        auth[name] = `Bearer ${jwt.sign({ id: ids[name] }, process.env.JWT_SECRET)}`;
    }
    const request = (route, { who = 'komachi', method = 'GET', body, headers } = {}) => fetch(base + route, {
        method, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
        headers: { ...(who ? { Authorization: auth[who] } : {}), ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...headers }
    });
    const callback = (payload, { pathToken = token, wrong = false } = {}) => {
        const content = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
        const signed = `uidseed${content}`;
        const checksum = wrong ? '0'.repeat(64) : (process.env.OSS_MODERATION_CHECKSUM === 'sha256'
            ? createHash('sha256') : createHmac('sha256', 'seed')).update(signed).digest('hex');
        return fetch(`${base}/internal/oss-moderation/${pathToken}`, { method: 'POST', body: new URLSearchParams({ content, checksum }) });
    };
    const adminPath = '/admin/image-moderation';
    const act = (flag, action) => request(`${adminPath}/${flag.id}/${action}`, { method: 'POST' });
    const flagFor = (key) => sql.prepare('SELECT * FROM OssImageFlag WHERE object_key = ?').get(key);
    const uploader = (key) => sql.prepare('SELECT * FROM ImageUpload WHERE object_key = ?').get(key);
    const count = (table) => sql.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
    const place = (id) => sql.prepare('SELECT * FROM Place WHERE id = ?').get(id);
    const insertPlace = sql.prepare(`INSERT INTO Place (name, latitude, longitude, creator_id, updated_by, exterior_images, menu_images, moderation_status)
        VALUES (?, 30, 120, ?, ?, ?, ?, ?)`);
    const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#57aa42' } }).png().toBuffer();
    const upload = async (avatar = false, who = 'resident') => {
        const form = new FormData();
        form.append(avatar ? 'avatar' : 'image', new Blob([png], { type: 'image/png' }), 'photo.png');
        const response = await request(avatar ? '/users/me/avatar' : '/upload', {
            who, method: avatar ? 'PUT' : 'POST', body: form, headers: { 'X-Request-ID': 'upload-fixture' }
        });
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        return avatar ? body.user.avatar_url : body.url;
    };

    const imageUrl = await upload();
    const key = storage.objectKeyForUrl(imageUrl);
    assert.deepEqual(Object.values(uploader(key)).slice(0, 7), [key, imageUrl, ids.resident, 'place', 'upload', 'upload-fixture', png.length]);
    sql.exec("CREATE TRIGGER reject_upload BEFORE INSERT ON ImageUpload BEGIN SELECT RAISE(ABORT, 'test upload insert failure'); END");
    assert.equal(uploader(storage.objectKeyForUrl(await upload())), undefined);
    sql.exec('DROP TRIGGER reject_upload');
    const avatarUrl = await upload(true);
    const avatarKey = storage.objectKeyForUrl(avatarUrl);
    assert.equal(uploader(avatarKey).kind, 'avatar');
    assert.equal(uploader(avatarKey).user_id, ids.resident);
    assert.equal(uploader(avatarKey).request_id, 'upload-fixture');

    const medium = scan(key, 'initial');
    assert.equal((await callback(medium, { wrong: true })).status, 403);
    assert.equal((await callback(medium, { pathToken: 'invalid' })).status, 404);
    delete process.env.OSS_MODERATION_SEED;
    assert.equal((await callback(medium)).status, 503);
    process.env.OSS_MODERATION_SEED = 'seed';
    assert.equal(count('OssModerationEvent'), 0);
    assert.equal((await callback('invalid-json')).status, 400);
    assert.equal((await callback(scan('other/no.jpg', 'off-prefix'))).status, 200);
    assert.equal((await callback(scan(key, 'off-bucket', 'medium', { OssBucketName: 'wrong' }))).status, 200);
    assert.equal(count('OssModerationEvent'), 0);
    assert.equal((await callback({ ...scan(key, 'scan-failed'), Code: 519 })).status, 200);
    assert.equal((await callback(scan(key, 'scan-clear', 'none'))).status, 200);
    assert.equal(count('OssImageFlag'), 0);
    sql.exec("CREATE TRIGGER fail_flag BEFORE INSERT ON OssImageFlag BEGIN SELECT RAISE(ABORT, 'test callback transaction rollback'); END");
    assert.equal((await callback(medium)).status, 500);
    assert.equal(count('OssModerationEvent'), 2);
    sql.exec('DROP TRIGGER fail_flag');
    assert.deepEqual((await Promise.all([callback(medium), callback(medium), callback(medium)])).map((response) => response.status), [200, 200, 200]);
    assert.equal(count('OssModerationEvent'), 3);
    assert.equal(flagFor(key).hit_count, 1);
    const flag = flagFor(key);
    assert.equal((await act(flag, 'dismiss')).status, 200);
    assert.equal((await act(flag, 'reopen')).status, 200);
    assert.equal((await act(flag, 'reopen')).status, 409);
    await act(flag, 'dismiss');
    assert.equal((await callback(scan(key, null, 'low'))).status, 200);
    assert.equal((await callback(scan(key, null, 'low'))).status, 200);
    assert.equal(flagFor(key).status, 'dismissed');
    process.env.OSS_MODERATION_CHECKSUM = 'hmac-sha256';
    const high = scan(key, 'escalated', 'high');
    high.Data.Results[0].Result.push({ Confidence: 90, Label: 'label-a' }, { Confidence: 84, Label: 'label-b' });
    high.Data.Results.push({ Service: 'other', RiskLevel: 'medium', Result: [{ Confidence: 33, Label: 'label-a' }] });
    assert.equal((await callback(high)).status, 200);
    assert.equal(flagFor(key).status, 'open');
    assert.equal(flagFor(key).hit_count, 3);
    assert.equal(flagFor(key).risk_level, 'high');
    assert.deepEqual(JSON.parse(flagFor(key).labels).map((label) => label.confidence), [90, 84, 33]);
    assert.equal((await callback(scan(avatarKey, 'avatar-scan', 'low'))).status, 200);

    const oldUrl = `https://dinnerparty.cc:2053/uploads/${key.split('/').pop()}?legacy=1`;
    const legacyPath = `/uploads/${key.split('/').pop()}`;
    const otherUrl = `${imageBase}/food/other.png`;
    const placeId = Number(insertPlace.run('Hidden place', ids.resident, ids.editor,
        JSON.stringify([legacyPath, otherUrl, imageUrl]), JSON.stringify([imageUrl, oldUrl, otherUrl]), 'pending_review').lastInsertRowid);
    const published = Number(insertPlace.run('Published place', ids.resident, ids.editor, null, null, 'visible').lastInsertRowid);
    const pending = sql.prepare('INSERT INTO PlaceRequest(place_id, requester_id, proposed) VALUES (?, ?, ?)').run(published, ids.editor,
        JSON.stringify({ menu_images: [legacyPath, otherUrl, imageUrl], exterior_images: [oldUrl] })).lastInsertRowid;
    const putMenuTerm = sql.prepare("INSERT INTO PlaceSearchTerm(place_id, term, source) VALUES (?, 'menu fixture', 'menu')");
    putMenuTerm.run(placeId);
    const noAdmin = await request(adminPath, { who: 'resident' });
    assert.equal(noAdmin.status, 403);
    assert.equal(noAdmin.headers.get('cache-control'), 'no-store');
    const listed = await (await request(`${adminPath}?pageSize=1`)).json();
    assert.deepEqual(listed.counts, { open: 2, removed: 0, dismissed: 0 });
    assert.equal(listed.total, 2);
    assert.equal(listed.items[0].uploader.strength, 'confirmed');
    assert.deepEqual(listed.items[0].places, [{ id: placeId, name: 'Hidden place', fields: ['exterior_images', 'menu_images'] }]);
    assert.equal((await (await request('/users/me')).json()).user.image_moderation_open_count, 2);
    assert.equal((await (await request('/users/me', { who: 'resident' })).json()).user.image_moderation_open_count, undefined);
    const avatarFlags = await (await request(`${adminPath}?kind=avatar&risk=low`)).json();
    assert.deepEqual(avatarFlags.items[0].avatar_of, { user_id: ids.resident, username: 'resident' });
    const thumbnail = await request(`${adminPath}/${flag.id}/image`);
    assert.equal(thumbnail.headers.get('content-type'), 'image/png');
    assert.equal(thumbnail.headers.get('cache-control'), 'private, no-store');
    assert.equal(thumbnail.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(cloud.reads.at(-1), { key, process: 'image/resize,w_480' });
    sql.prepare("UPDATE OssImageFlag SET object_key = 'other/secret.png' WHERE id = ?").run(flag.id);
    assert.equal((await request(`${adminPath}/${flag.id}/image`)).status, 404);
    sql.prepare('UPDATE OssImageFlag SET object_key = ? WHERE id = ?').run(key, flag.id);

    sql.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON AdminAudit WHEN NEW.action = 'remove-flagged-image' BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
    assert.equal((await act(flag, 'remove')).status, 500);
    assert.equal(flagFor(key).status, 'open');
    assert.equal(cloud.copied.length, 0);
    sql.exec('DROP TRIGGER fail_audit');
    cloud.copyFailures.add(key);
    cloud.failPurge(true);
    let removed = await (await act(flag, 'remove')).json();
    assert.equal(removed.status, 'removed');
    assert.equal(removed.object_state, 'move_failed');
    assert.equal(removed.cdn_state, 'failed');
    assert.deepEqual(JSON.parse(place(placeId).exterior_images), [otherUrl]);
    assert.deepEqual(JSON.parse(place(placeId).menu_images), [otherUrl]);
    assert.equal(place(placeId).updated_by, ids.editor);
    assert.deepEqual(JSON.parse(sql.prepare('SELECT proposed FROM PlaceRequest WHERE id = ?').pluck().get(pending)), { menu_images: [otherUrl], exterior_images: [] });
    assert.equal(sql.prepare('SELECT executor_id FROM PlaceRevision WHERE place_id = ? AND path = ?').pluck().get(placeId, 'moderation_remove'), ids.komachi);
    assert.equal(count('PlaceRevision'), 1);
    assert.equal(count('Comment'), 0);
    assert.equal(count('PlaceSearchTerm'), 1);
    assert.equal(sql.prepare("SELECT target_user_id FROM AdminAudit WHERE action = 'remove-flagged-image'").pluck().get(), ids.resident);
    cloud.copyFailures.delete(key);
    cloud.failPurge(false);
    removed = await (await act(flag, 'remove')).json();
    assert.equal(removed.object_state, 'quarantined');
    assert.equal(removed.cdn_state, 'purged');
    assert.equal(removed.cdn_task_id, 'esi-1');
    const target = key.replace('food/', 'food-removed/');
    assert.deepEqual(cloud.copied[0], { source: key, target, acl: 'private' });
    assert.equal(cloud.objects.has(key), false);
    assert.equal(cloud.purges.at(-1).Type, 'ignoreparams');
    assert.deepEqual(JSON.parse(cloud.purges.at(-1).Content), { IgnoreParams: [imageUrl] });
    const { Signature, ...signed } = cloud.purges.at(-1);
    assert.equal(Signature, require('../../infrastructure/aliyunSms').signRpcRequest('POST', signed, 'fake-secret'));
    await act(flag, 'remove');
    assert.equal(cloud.purges.length, 2);
    assert.equal(count('PlaceRevision'), 1);
    assert.equal(sql.prepare("SELECT COUNT(*) FROM AdminAudit WHERE action = 'remove-flagged-image'").pluck().get(), 1);
    assert.equal((await request(`${adminPath}/${flag.id}/image`)).headers.get('content-type'), 'image/png');
    assert.equal(cloud.reads.at(-1).key, target);
    assert.equal((await act(flag, 'dismiss')).status, 409);
    assert.equal((await act(flag, 'reopen')).status, 409);
    await callback(scan(key, 'after-remove', 'high'));
    assert.equal(flagFor(key).status, 'removed');

    const update = await request(`/places/${published}`, { method: 'PUT', body: { menu_images: [imageUrl, oldUrl, otherUrl], no_experience: true } });
    assert.equal(update.status, 200, await update.text());
    assert.deepEqual(JSON.parse(place(published).menu_images), [otherUrl]);
    const proposal = await request('/place-requests', { who: 'editor', method: 'POST', body: { place_id: published,
        proposed: { exterior_images: [imageUrl] }, no_experience: true } });
    assert.equal(proposal.status, 201);
    const proposedId = (await proposal.json()).id;
    assert.deepEqual(JSON.parse(sql.prepare('SELECT proposed FROM PlaceRequest WHERE id = ?').pluck().get(proposedId)), { exterior_images: [] });
    sql.prepare('UPDATE PlaceRequest SET proposed = ? WHERE id = ?').run(JSON.stringify({ exterior_images: [imageUrl, legacyPath, otherUrl] }), proposedId);
    const approve = await request(`/place-requests/${proposedId}/review`, { method: 'POST', body: { action: 'approve' } });
    assert.equal(approve.status, 200, await approve.text());
    assert.deepEqual(JSON.parse(place(published).exterior_images), [otherUrl]);
    const create = await request('/places', { method: 'POST', body: {
        name: 'New place', description: '这是用来测试图片移除后的新店说明', latitude: 31, longitude: 120, exterior_images: [imageUrl, otherUrl]
    } });
    assert.equal(create.status, 200, await create.text());
    assert.deepEqual(JSON.parse(sql.prepare("SELECT exterior_images FROM Place WHERE name = 'New place'").pluck().get()), [otherUrl]);

    const nextAvatar = await upload(true);
    assert.equal(cloud.objects.has(avatarKey), false);
    assert.equal(flagFor(avatarKey).object_state, 'quarantined');
    const nextKey = storage.objectKeyForUrl(nextAvatar);
    await callback(scan(nextKey, 'next-avatar-scan'));
    cloud.objects.set(nextKey.replace('food/', 'food-removed/'), { ...cloud.objects.get(nextKey), acl: 'private' });
    cloud.objects.delete(nextKey);
    delete process.env.ESA_SITE_ID;
    const avatarRemoved = await (await act(flagFor(nextKey), 'remove')).json();
    assert.equal(avatarRemoved.object_state, 'quarantined');
    assert.equal(avatarRemoved.cdn_state, 'not_configured');
    assert.equal(sql.prepare('SELECT avatar_url FROM User WHERE id = ?').pluck().get(ids.resident), null);
    await callback(scan('food/missing.png', 'missing-scan'));
    assert.equal((await (await act(flagFor('food/missing.png'), 'remove')).json()).object_state, 'missing');
    assert.equal((await request(`${adminPath}/${flagFor('food/missing.png').id}/image`)).status, 404);

    const oldKey = 'food/historical-clue.png';
    insertPlace.run('Clue from creator', ids.editor, ids.editor, JSON.stringify([storage.publicUrlForKey(oldKey)]), null, 'visible');
    await callback(scan(oldKey, 'historical-clue', 'low'));
    const liveClue = (await (await request(`${adminPath}?kind=place&risk=low`)).json()).items[0].uploader;
    assert.equal(liveClue.strength, 'clue');
    assert.equal(liveClue.source, 'creator_guess');
    assert.equal(liveClue.user_id, ids.editor);
    assert.equal(uploader(oldKey), undefined);

    await testBackfill({ sql, ids, storage, insertPlace, uploader, cloud });
    const purged = await (await request(`${adminPath}?status=removed&kind=place`)).json();
    assert.equal(purged.items[0].object_key, 'food/missing.png');
    assert.equal(purged.items[1].object_key, key);
    const departedKey = storage.objectKeyForUrl(await upload(true, 'departed'));
    await callback(scan(departedKey, 'departed-avatar', 'high'));
    const deleted = await request('/users/me', { method: 'DELETE', who: 'departed' });
    assert.equal(deleted.status, 200, await deleted.text());
    assert.equal(flagFor(departedKey).object_state, 'quarantined');
    assert.equal(cloud.objects.has(departedKey), false);
    const afterDelete = await (await request(`${adminPath}?status=open&kind=avatar&risk=high`)).json();
    assert.equal(afterDelete.items[0].uploader.user_id, ids.departed);
    assert.equal(afterDelete.items[0].uploader.deleted, true);
    assert.equal(afterDelete.items[0].uploader.username, null);

    process.env.ESA_SITE_ID = '123465';
    cloud.refuseIgnoreParams('QuotaExceeded');
    const dinner = Number(sql.prepare('INSERT INTO DinnerEvent (title, creator_id, start_time) VALUES (?, ?, ?)')
        .run('OSS 相册', ids.resident, new Date(Date.now() - 3_600_000).toISOString()).lastInsertRowid);
    const dinnerPath = `/dinners/${dinner}`;
    async function uploadDinnerPhoto() {
        const body = new FormData();
        body.append('image', new Blob([png], { type: 'image/png' }), 'dinner.png');
        const response = await request(`${dinnerPath}/photos`, { method: 'POST', who: 'resident', body });
        const photo = await response.json();
        assert.equal(response.status, 201, JSON.stringify(photo));
        return photo;
    }
    const dinnerPhoto = await uploadDinnerPhoto();
    const dinnerKey = storage.objectKeyForUrl(dinnerPhoto.url);
    assert.match(dinnerKey, /^food\/dinners\//);
    assert.equal(uploader(dinnerKey).kind, 'dinner');
    assert.equal((await request(`${dinnerPath}/photos/${dinnerPhoto.id}`, { method: 'DELETE', who: 'resident' })).status, 200);
    assert.equal(cloud.objects.has(dinnerKey), false);
    assert.equal(cloud.deleted.at(-1), dinnerKey);
    assert.deepEqual(JSON.parse(cloud.purges.at(-1).Content).Files,
        [dinnerPhoto.url, ...require('../../modules/media/services/imageCdnVariants').cdnVariantUrls(dinnerPhoto.url)]);
    const beforeForeignDelete = cloud.deleted.length;
    await storage.removeManagedImage('https://elsewhere.example.test/food/not-managed.png');
    await storage.removeManagedImage(`${imageBase}/food/../elsewhere.png`);
    assert.equal(cloud.deleted.length, beforeForeignDelete);

    const selectedPhoto = await uploadDinnerPhoto();
    const savedCard = await request(`${dinnerPath}/card`, {
        method: 'PUT', who: 'resident', body: { style: 'frame', background_photo_ids: [selectedPhoto.id] }
    });
    assert.equal(savedCard.status, 200);
    const backgroundPath = (await savedCard.json()).memorial_card.backgrounds[0].url;
    const backgroundResponse = await request(backgroundPath, { who: 'resident' });
    assert.equal(backgroundResponse.status, 200);
    assert.equal((await sharp(Buffer.from(await backgroundResponse.arrayBuffer())).metadata()).format, 'jpeg');
    const backgroundKey = storage.objectKeyForUrl(selectedPhoto.url);
    assert.equal(cloud.reads.at(-1).key, backgroundKey);

    const report = await uploadDinnerPhoto();
    const reportKey = storage.objectKeyForUrl(report.url);
    assert.equal((await callback(scan(reportKey, 'dinner-photo-report', 'high'))).status, 200);
    assert.equal(flagFor(reportKey).kind, 'dinner');
    const beforeCopies = cloud.copied.length;
    const dinnerRemoved = await (await act(flagFor(reportKey), 'remove')).json();
    assert.equal(dinnerRemoved.status, 'removed');
    assert.equal(dinnerRemoved.object_state, 'missing');
    assert.equal(cloud.objects.has(reportKey), false);
    assert.equal(cloud.deleted.at(-1), reportKey);
    assert.equal(cloud.copied.length, beforeCopies);
    assert.equal(sql.prepare('SELECT COUNT(*) FROM DinnerPhoto WHERE id = ?').pluck().get(report.id), 0);
    const withFailedPurge = await uploadDinnerPhoto();
    cloud.failPurge(true);
    assert.equal((await request(dinnerPath, { method: 'DELETE', who: 'resident' })).status, 200);
    assert.equal(cloud.objects.has(storage.objectKeyForUrl(withFailedPurge.url)), false);
    assert.equal(cloud.objects.has(backgroundKey), false);
    cloud.failPurge(false);

    for (let attempt = 0; attempt < 25; attempt += 1) {
        const response = await callback(medium, { pathToken: 'invalid' });
        if (response.status === 429) break;
        assert.equal(response.status, 404);
        assert.ok(attempt < 24, 'too many invalid requests must be throttled');
    }
    const logs = path.join(temp, 'logs');
    const jsonLogs = fs.readdirSync(logs).flatMap((name) => fs.readFileSync(path.join(logs, name), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse));
    assert.equal(jsonLogs.filter((row) => row.event === 'media.moderation.callback_rejected').length, 1);
    assert.equal(jsonLogs.some((row) => JSON.stringify(row).includes(token)), false);
    assert.ok(jsonLogs.some((row) => row.event === 'media.upload.saved' && row.objectKey === key && row.userId === ids.resident));
    assert.ok(jsonLogs.some((row) => row.event === 'media.upload.record_failed' && row.level === 'error' && row.objectKey.startsWith('food/')));
    assert.ok(jsonLogs.some((row) => row.event === 'media.removed_image_dropped' && row.objectKey === key));

    const local = execFileSync(process.execPath, [__filename, '--local-upload', ids.resident], {
        env: { ...process.env, IMAGE_STORAGE: 'local', UPLOADS_DIR: path.join(temp, 'uploads') }
    });
    assert.match(JSON.parse(local).object_key, /^local\//);
    assert.equal(JSON.parse(local).request_id, 'local-request');
    await testEsaFallback(cloud);
    testVariantSync();
    console.log('Image moderation tests passed (local OSS and ESA substitutes).');
}

// 站点没有忽略参数刷新的额度（QuotaExceeded）时，改按 URL 刷新原图和缩略图地址；其他错误不改道
async function testEsaFallback(cloud) {
    const esa = require('../../infrastructure/aliyunEsa');
    const { cdnVariantUrls } = require('../../modules/media/services/imageCdnVariants');
    // main() 前面关掉过 ESA 配置，这里显式给出
    const config = esa.readConfig({ ...process.env, ESA_SITE_ID: '123465', ESA_ENDPOINT: cloud.endpoint, ESA_ACCESS_KEY_ID: 'fake-id', ESA_ACCESS_KEY_SECRET: 'fake-secret' });
    assert.equal(config.configured, true);
    const url = `${imageBase}/food/fallback.jpg`;
    const variants = cdnVariantUrls(url);
    for (const code of ['QuotaExceeded', 'InvalidType']) {
        const before = cloud.purges.length;
        cloud.refuseIgnoreParams(code);
        const result = await esa.purgeImage(url, { variants, config });
        assert.deepEqual(result, { taskId: 'esi-1', type: 'file' });
        const [first, second] = cloud.purges.slice(before);
        assert.equal(cloud.purges.length, before + 2);
        assert.equal(first.Type, 'ignoreparams');
        assert.equal(second.Type, 'file');
        assert.equal(second.Force, undefined);
        const files = JSON.parse(second.Content).Files;
        assert.deepEqual(files, [url, ...variants]);
        assert.ok(files.includes(`${url}?x-oss-process=image/auto-orient,1/resize,w_160/quality,q_80/format,webp`));
        assert.ok(files.some((file) => file.includes('resize,m_fill,w_300,h_300')));
    }
    cloud.refuseIgnoreParams(null);
    const before = cloud.purges.length;
    assert.deepEqual(await esa.purgeImage(url, { variants, config }), { taskId: 'esi-1', type: 'ignoreparams' });
    assert.equal(cloud.purges.length, before + 1);
    cloud.failPurge(true);
    await assert.rejects(esa.purgeImage(url, { variants, config }), (error) => error.code === 'Unavailable');
    assert.equal(cloud.purges.length, before + 2);
    cloud.failPurge(false);
}

// 刷新清单里的缩略图要和前端实际请求的地址一致：处理参数的写法和用到的宽度
function testVariantSync() {
    const { THUMBNAIL_WIDTHS, thumbnailProcess } = require('../../modules/media/services/imageCdnVariants');
    const src = path.join(__dirname, '..', '..', '..', 'frontend', 'src');
    const runtime = fs.readFileSync(path.join(src, 'platform', 'runtimeConfig.js'), 'utf8');
    assert.ok(runtime.includes('?x-oss-process=image/auto-orient,1/resize,w_${w}/quality,q_80/format,webp'), 'buildImageThumbnailUrl 的处理参数变了');
    assert.equal(thumbnailProcess(160), 'x-oss-process=image/auto-orient,1/resize,w_160/quality,q_80/format,webp');
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === 'i18n' ? [] : walk(file);
        return /\.(jsx?|mjs)$/.test(entry.name) ? [file] : [];
    });
    const widths = new Set();
    for (const file of walk(src)) {
        const text = fs.readFileSync(file, 'utf8');
        const constants = Object.fromEntries([...text.matchAll(/const\s+([A-Z_]+)\s*=\s*(\d+)\s*;/g)].map((m) => [m[1], Number(m[2])]));
        for (const [, arg] of text.matchAll(/imageThumbnailUrl\([^,()]+,\s*([A-Za-z_]\w*|\d+)\s*\)/g)) {
            if (/^\d+$/.test(arg)) widths.add(Number(arg));
            else if (constants[arg] != null) widths.add(constants[arg]);
        }
    }
    assert.ok(widths.size >= 4, `只找到 ${widths.size} 个缩略图宽度，检查正则`);
    for (const width of widths) assert.ok(THUMBNAIL_WIDTHS.includes(width), `前端用了 ${width}px 缩略图，imageCdnVariants.THUMBNAIL_WIDTHS 里没有`);
}

async function testLocalUpload(userId) {
    const { db } = require('../../infrastructure/database');
    const app = express();
    app.use('/upload', (req, res, next) => {
        req.user = { id: userId };
        req.requestId = 'local-request';
        next();
    }, require('../../modules/media/routes/upload'));
    const base = await listen(http.createServer(app));
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffff00' } }).png().toBuffer();
    const form = new FormData();
    form.append('image', new Blob([png], { type: 'image/png' }), 'x.png');
    const response = await fetch(`${base}/upload`, { method: 'POST', body: form });
    assert.equal(response.status, 200);
    const { url } = await response.json();
    process.stdout.write(JSON.stringify(db._raw.prepare('SELECT * FROM ImageUpload WHERE url = ?').get(url)));
}

async function testBackfill({ sql, ids, storage, insertPlace, uploader, cloud }) {
    const { backfill } = require('../../scripts/images/backfill_image_uploaders');
    const at = Date.parse('2026-11-29T10:00:00.123Z');
    const name = (ms) => `food/${ms}-123.png`;
    const unique = name(at);
    const ambiguous = name(at + 1000);
    const recorded = name(at + 2000);
    const fromRevision = 'food/revision.png';
    const fromRequest = 'food/request.png';
    const fromAvatar = 'food/avatars/current.webp';
    const url = storage.publicUrlForKey;
    const urls = [unique, ambiguous, recorded, fromRevision].map(url);
    const placeId = insertPlace.run('Historical place', ids.resident, ids.editor, JSON.stringify(urls), null, 'visible').lastInsertRowid;
    sql.prepare('UPDATE User SET avatar_url = ? WHERE id = ?').run(url(fromAvatar), ids.editor);
    sql.prepare('INSERT INTO PlaceRequest(place_id, requester_id, proposed) VALUES (?, ?, ?)').run(placeId, ids.editor, JSON.stringify({ menu_images: [url(fromRequest)] }));
    const revision = sql.prepare(`INSERT INTO PlaceRevision(id, place_id, author_id, path, before_state, after_state, changed_fields, recorded_at_ms, available_at_ms)
        VALUES (?, ?, ?, 'owner_edit', ?, ?, ?, ?, ?)`);
    const state = JSON.stringify({ exterior_images: JSON.stringify([url(fromRevision)]) });
    revision.run('revision-original', placeId, ids.resident, null, state, '["exterior_images"]', at, at);
    revision.run('revision-text', placeId, ids.editor, state, state, '["description"]', at + 1, at + 1);
    const insertUpload = sql.prepare('INSERT INTO ImageUpload(object_key, url, user_id, kind, source) VALUES (?, ?, ?, ?, ?)');
    insertUpload.run(recorded, url(recorded), ids.resident, 'place', 'upload');
    insertUpload.run(unique, url(unique), ids.resident, 'place', 'creator_guess');
    const directory = path.join(temp, 'historical');
    fs.mkdirSync(directory);
    const log = (offset, userId) => JSON.stringify({ event: 'http.request.completed', method: 'POST', path: '/upload', status: 200,
        timestamp: new Date(at + offset).toISOString(), durationMs: 80, userId, requestId: 'log-fixture' });
    fs.writeFileSync(path.join(directory, 'app-2026-11-29.1.log'), [log(10, ids.editor), log(1009, ids.editor), log(1015, ids.resident), log(2008, ids.editor)].join('\n'));
    const dry = await backfill(sql, { logs: directory });
    assert.equal(dry.written, 0);
    assert.equal(dry.ambiguous, 1);
    const listed = await backfill(sql, { logs: directory, listOss: true });
    assert.equal(listed.candidates, dry.candidates + 1);
    assert.equal(listed.unknown, dry.unknown + 1);
    assert.deepEqual(cloud.listings.map((query) => [query.prefix, query['continuation-token']]), [['food/', undefined], ['food/', 'page-two']]);
    assert.equal(uploader(unique).source, 'creator_guess');
    const applied = await backfill(sql, { apply: true, logs: directory });
    assert.equal(applied.written, dry.suggestedWrites);
    assert.equal(uploader(unique).source, 'log_match');
    assert.equal(uploader(unique).request_id, 'log-fixture');
    assert.equal(uploader(ambiguous).source, 'creator_guess');
    assert.equal(uploader(recorded).user_id, ids.resident);
    assert.equal(uploader(fromAvatar).source, 'avatar_current');
    assert.equal(uploader(fromRequest).source, 'request');
    assert.equal(uploader(fromRevision).source, 'revision');
    assert.equal(uploader(fromRevision).user_id, ids.resident);
    assert.equal((await backfill(sql, { apply: true, logs: directory })).written, 0);
}

(localTest ? testLocalUpload(process.argv[3]) : main()).catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    const database = require.cache[require.resolve('../../infrastructure/database')]?.exports;
    if (database?.db._raw.open) database.db._raw.close();
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
});
