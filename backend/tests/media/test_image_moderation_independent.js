'use strict';

/**
 * 独立验收测试：OSS 图片违规检测回调、上传者记录、管理员处置。
 *
 * 只依据 backend/modules/media/doc/README.md#违规检测与上传者 与任务里的验收标准编写，
 * 与 test_image_moderation.js 相互独立。OSS、ESA 都是 127.0.0.1 上的本机替身，数据库和日志
 * 都在临时目录里，不访问真实的阿里云。
 *
 * 运行：node backend/tests/media/test_image_moderation_independent.js
 * 本地模式子进程由主进程用 --local-upload 启动。
 */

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

const LOCAL_MODE = process.argv[2] === '--local-upload';
const temp = LOCAL_MODE ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'foodmap-image-moderation-independent-'));

const CALLBACK_TOKEN = 'independent-callback-token-1234567890';
const BUCKET = 'independent-bucket';
const PREFIX = 'food';
const QUARANTINE_PREFIX = 'food-removed';
const ACCOUNT_UID = '1234567890';
const CALLBACK_SEED = 'independent-seed';
const IMAGE_BASE = 'https://img.independent.test';
const JWT_SECRET = 'independent-test-jwt-secret-at-least-32-chars';

const servers = [];
const outcomes = [];

async function listen(server) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
}

// ---------------------------------------------------------------------------
// 本机 OSS / ESA 替身
// ---------------------------------------------------------------------------
async function startCloud() {
    const objects = new Map();
    const log = {
        copies: [], purges: [], reads: [], lists: [],
        copyFailures: new Set(), purgeFailures: false, copyAttempts: 0, purgeAttempts: 0
    };
    const xmlError = (res, status, code) => res.writeHead(status, { 'content-type': 'application/xml' })
        .end(`<Error><Code>${code}</Code></Error>`);
    const server = http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url, 'http://127.0.0.1');
            let key = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
            if (key.startsWith(`${BUCKET}/`)) key = key.slice(BUCKET.length + 1);

            if (url.searchParams.get('list-type') === '2') {
                log.lists.push(Object.fromEntries(url.searchParams));
                return res.writeHead(200, { 'content-type': 'application/xml' }).end(
                    '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
            }

            if (url.searchParams.get('Action') === 'PurgeCaches') {
                log.purgeAttempts += 1;
                log.purges.push(Object.fromEntries(url.searchParams));
                return res.writeHead(log.purgeFailures ? 503 : 200, { 'content-type': 'application/json' })
                    .end(JSON.stringify(log.purgeFailures ? { Code: 'ServiceUnavailable' } : { TaskId: 'independent-task-1' }));
            }

            const copySource = req.headers['x-oss-copy-source'];
            if (req.method === 'PUT' && copySource) {
                let source = decodeURIComponent(String(copySource).replace(/^\/+/, ''));
                if (source.startsWith(`${BUCKET}/`)) source = source.slice(BUCKET.length + 1);
                log.copyAttempts += 1;
                if (log.copyFailures.has(source)) return xmlError(res, 500, 'InternalError');
                if (!objects.has(source)) return xmlError(res, 404, 'NoSuchKey');
                const acl = req.headers['x-oss-object-acl'] || null;
                objects.set(key, { ...objects.get(source), acl });
                log.copies.push({ source, target: key, acl });
                return res.writeHead(200, { 'content-type': 'application/xml' })
                    .end('<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>');
            }

            if (req.method === 'PUT') {
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                objects.set(key, { buffer: Buffer.concat(chunks), type: req.headers['content-type'] || 'application/octet-stream', acl: null });
                return res.writeHead(200, { etag: '"put"' }).end();
            }
            if (req.method === 'DELETE') {
                objects.delete(key);
                return res.writeHead(204).end();
            }

            const object = objects.get(key);
            if (!object) return xmlError(res, 404, 'NoSuchKey');
            if (req.method === 'GET') log.reads.push({ key, process: url.searchParams.get('x-oss-process') });
            return res.writeHead(200, { 'content-type': object.type, 'content-length': object.buffer.length })
                .end(req.method === 'HEAD' ? undefined : object.buffer);
        } catch (error) {
            return res.writeHead(500, { 'content-type': 'application/xml' }).end(`<Error><Code>InternalError</Code><Message>${String(error.message)}</Message></Error>`);
        }
    });
    const endpoint = await listen(server);
    return { endpoint, objects, log };
}

function configureEnvironment(cloud) {
    Object.assign(process.env, {
        DB_FILE: path.join(temp, 'image-moderation.sqlite'),
        LOG_DIR: path.join(temp, 'logs'),
        LOG_TO_FILE: 'true',
        LOG_TO_CONSOLE: 'false',
        LOG_LEVEL: 'info',
        LOG_NOISY_PATH_PREFIXES: '/_AMapService,/uploads,/diagnostics/client-auth',
        JWT_SECRET,
        SILICONFLOW_API_KEY: '',
        DEEPSEEK_API_KEY: '',
        PLACE_MODERATION_ENABLED: 'false',
        IMAGE_STORAGE: 'oss',
        OSS_REGION: 'oss-cn-hangzhou',
        OSS_BUCKET: BUCKET,
        OSS_PREFIX: PREFIX,
        OSS_QUARANTINE_PREFIX: QUARANTINE_PREFIX,
        OSS_ENDPOINT: cloud.endpoint,
        OSS_PUBLIC_BASE_URL: IMAGE_BASE,
        OSS_ACCESS_KEY_ID: 'fake-access-key-id',
        OSS_ACCESS_KEY_SECRET: 'fake-access-key-secret',
        ESA_ENDPOINT: cloud.endpoint,
        ESA_SITE_ID: '123465',
        ESA_ACCESS_KEY_ID: '',
        ESA_ACCESS_KEY_SECRET: '',
        OSS_MODERATION_CALLBACK_TOKEN: CALLBACK_TOKEN,
        OSS_MODERATION_ACCOUNT_UID: ACCOUNT_UID,
        OSS_MODERATION_SEED: CALLBACK_SEED,
        OSS_MODERATION_CHECKSUM: 'sha256'
    });
    // Redis 不可用时 requireAuth 只验 JWT，正是测试要的降级路径。
    const redisPath = require.resolve('../../infrastructure/redis');
    require.cache[redisPath] = {
        id: redisPath, filename: redisPath, loaded: true,
        exports: { isReady: () => false, smembers: async () => [], del: async () => 0, srem: async () => 0 }
    };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function readJson(value) {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
}

async function test(name, fn) {
    try {
        await fn();
        outcomes.push({ name, ok: true });
        console.log(`PASS ${name}`);
    } catch (error) {
        outcomes.push({ name, ok: false, error });
        console.log(`FAIL ${name}\n${error && error.stack ? error.stack : error}`);
    }
}

function countRows(sql, table) {
    return sql.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
}

// ---------------------------------------------------------------------------
// 主测试
// ---------------------------------------------------------------------------
async function main() {
    const cloud = await startCloud();
    configureEnvironment(cloud);
    require('../helpers/localRatingSummaries').useLocalRatingSummaries();

    const { db, init } = require('../../infrastructure/database');
    init();
    const sql = db._raw;
    const storage = require('../../modules/media/services/imageStorage');
    const { requestLogger, errorHandler } = require('../../http/middleware/requestLogger');
    const { requireAuth } = require('../../modules/accounts/middleware/auth');
    const { signRpcRequest } = require('../../infrastructure/aliyunSms');

    const app = express();
    app.set('trust proxy', true);
    app.use(requestLogger);
    app.use('/internal/oss-moderation', require('../../modules/media/routes/ossModerationCallback'));
    app.use(express.json());
    app.use('/admin/image-moderation', require('../../modules/admin/routes/adminImageModeration'));
    app.use('/upload', requireAuth, require('../../modules/media/routes/upload'));
    app.use('/users', require('../../modules/accounts/routes/users'));
    app.use('/place-requests', require('../../modules/places/routes/placeRequests'));
    app.use('/places', require('../../modules/places/routes/places'));
    app.use(errorHandler);
    const base = await listen(http.createServer(app));

    const ids = {};
    const auth = {};
    const insertUser = sql.prepare('INSERT INTO User (id, username, admin_level) VALUES (?, ?, ?)');
    for (const [name, level] of [
        ['ind-yuyuko', 'YUYUKO'], ['ind-youmu', 'YOUMU'], ['ind-komachi', 'KOMACHI'],
        ['ind-resident', null], ['ind-resident2', null], ['ind-resident3', null],
        ['ind-departed', null], ['ind-avatar1', null], ['ind-avatar2', null], ['ind-avatar3', null]
    ]) {
        ids[name.replace('ind-', '')] = randomUUID();
        insertUser.run(ids[name.replace('ind-', '')], name, level);
    }
    for (const [name, id] of Object.entries(ids)) auth[name] = `Bearer ${jwt.sign({ id }, JWT_SECRET)}`;

    const urlFor = (key) => storage.publicUrlForKey(key);
    const keyFor = (url) => storage.objectKeyForUrl(url);
    const putObject = (key, buffer, type = 'image/png') => cloud.objects.set(key, { buffer, type, acl: null });

    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#33aa55' } }).png().toBuffer();
    const jpeg = await sharp({ create: { width: 5, height: 4, channels: 3, background: '#aa5533' } }).jpeg().toBuffer();
    const otherKey = `${PREFIX}/ind-other.png`;
    const otherUrl = urlFor(otherKey);
    putObject(otherKey, png);

    const request = async (route, { who, method = 'GET', body, headers = {} } = {}) => {
        const merged = { ...(who ? { Authorization: auth[who] } : {}), ...headers };
        let payload = body;
        if (body !== undefined && !(body instanceof FormData)) {
            merged['Content-Type'] = 'application/json';
            payload = JSON.stringify(body);
        }
        return fetch(base + route, { method, headers: merged, body: payload });
    };
    const responseJson = async (response) => {
        const text = await response.text();
        try { return JSON.parse(text); } catch { return text; }
    };

    let requestSeq = 0;
    const nextRequestId = () => `ind-request-${++requestSeq}`;
    let ipSeq = 0;
    // 每个用例换一个来源 IP：回调的失败次数按 IP 计数，不能互相污染。
    const nextIp = () => `198.51.100.${++ipSeq}`;

    const sign = (content, algorithm = process.env.OSS_MODERATION_CHECKSUM || 'sha256') => {
        const message = ACCOUNT_UID + CALLBACK_SEED + content;
        return (algorithm === 'hmac-sha256' ? createHmac('sha256', CALLBACK_SEED) : createHash('sha256'))
            .update(message).digest('hex');
    };

    const scan = (key, { requestId = nextRequestId(), risk = 'medium', code = 200, bucket = BUCKET, results, Data = {} } = {}) => {
        const payload = {
            Code: code,
            Data: {
                OssObjectName: key,
                OssBucketName: bucket,
                Results: results === undefined
                    ? (risk === 'none' ? [] : [{ Service: 'oss_baselineCheck', RiskLevel: risk, Result: [{ Confidence: 60, Label: 'ind_generic' }] }])
                    : results,
                ...Data
            }
        };
        if (requestId !== null) payload.RequestId = requestId;
        return payload;
    };

    const callback = (payload, { pathToken = CALLBACK_TOKEN, checksum, algorithm, ip = nextIp(), jsonBody = false } = {}) => {
        const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
        const finalChecksum = checksum === undefined ? sign(content, algorithm) : checksum;
        const headers = { 'X-Forwarded-For': ip };
        let body;
        if (jsonBody) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify({ content, checksum: finalChecksum });
        } else {
            body = new URLSearchParams({ content, checksum: finalChecksum });
        }
        return fetch(`${base}/internal/oss-moderation/${encodeURIComponent(pathToken)}`, { method: 'POST', headers, body });
    };

    const flagFor = (key) => sql.prepare('SELECT * FROM OssImageFlag WHERE object_key = ?').get(key);
    const eventCount = (requestId) => requestId == null
        ? countRows(sql, 'OssModerationEvent')
        : sql.prepare('SELECT COUNT(*) FROM OssModerationEvent WHERE dedupe_key = ?').pluck().get(requestId);
    const uploadRow = (key) => sql.prepare('SELECT * FROM ImageUpload WHERE object_key = ?').get(key);

    const uploadImage = async ({ who = 'resident', requestId = nextRequestId(), avatar = false, buffer = png, filename = 'sample.png' } = {}) => {
        const form = new FormData();
        form.append(avatar ? 'avatar' : 'image', new Blob([buffer], { type: 'image/png' }), filename);
        const response = await request(avatar ? '/users/me/avatar' : '/upload', {
            who, method: avatar ? 'PUT' : 'POST', body: form, headers: { 'X-Request-ID': requestId }
        });
        const body = await responseJson(response);
        assert.equal(response.status, 200, `upload failed: ${JSON.stringify(body)}`);
        return { response, body, url: avatar ? body.user?.avatar_url : body.url, requestId };
    };

    const insertPlace = ({ name, creator, exterior = null, menu = null, status = 'visible', createdTime = null, lat = 30, lng = 120 }) => Number(sql.prepare(`INSERT INTO Place
        (name, description, latitude, longitude, category, creator_id, updated_by, exterior_images, menu_images, moderation_status, created_time, updated_time)
        VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP)`)
        .run(name, '独立测试地点描述至少十五个字', lat, lng, creator, creator, exterior, menu, status, createdTime).lastInsertRowid);

    const removePlaceRow = (name) => {
        for (const row of sql.prepare('SELECT id FROM Place WHERE name = ?').all(name)) {
            sql.prepare('DELETE FROM PlaceRevision WHERE place_id = ?').run(row.id);
            sql.prepare('DELETE FROM PlaceRequest WHERE place_id = ?').run(row.id);
            sql.prepare('DELETE FROM Place WHERE id = ?').run(row.id);
        }
    };
    const adminPath = '/admin/image-moderation';

    const state = {};

    // =======================================================================
    // 上传记录
    // =======================================================================
    await test('UPLOAD-01 place upload writes ImageUpload and media.upload.saved', async () => {
        const upload = await uploadImage({ who: 'resident', requestId: 'ind-upload-place-01' });
        const key = keyFor(upload.url);
        assert.match(key, /^food\/\d{13}-\d+\.png$/);
        const row = uploadRow(key);
        assert.ok(row, 'ImageUpload row missing');
        assert.equal(row.object_key, key);
        assert.equal(row.url, upload.url);
        assert.equal(row.user_id, ids.resident);
        assert.equal(row.kind, 'place');
        assert.equal(row.source, 'upload');
        assert.equal(row.request_id, 'ind-upload-place-01');
        assert.ok(row.bytes > 0);
        state.placeKey = key;
        state.placeUrl = upload.url;
    });

    await test('UPLOAD-02 record failure still returns the URL', async () => {
        sql.exec("CREATE TRIGGER ind_reject_upload BEFORE INSERT ON ImageUpload BEGIN SELECT RAISE(ABORT, 'independent upload insert failure'); END");
        let upload;
        try {
            upload = await uploadImage({ who: 'resident', requestId: 'ind-upload-failing-02' });
        } finally {
            sql.exec('DROP TRIGGER IF EXISTS ind_reject_upload');
        }
        const key = keyFor(upload.url);
        assert.match(key, /^food\//);
        assert.equal(uploadRow(key), undefined);
        state.failedRecordKey = key;
    });

    await test('UPLOAD-03 avatar upload records kind avatar', async () => {
        const upload = await uploadImage({ who: 'resident', requestId: 'ind-upload-avatar-03', avatar: true });
        const key = keyFor(upload.url);
        assert.match(key, /^food\/avatars\/[0-9a-f-]{36}\.webp$/);
        const row = uploadRow(key);
        assert.ok(row);
        assert.equal(row.kind, 'avatar');
        assert.equal(row.user_id, ids.resident);
        assert.equal(row.source, 'upload');
        assert.equal(row.request_id, 'ind-upload-avatar-03');
        state.avatarKey = key;
        state.avatarUrl = upload.url;
    });

    await test('UPLOAD-04 unauthenticated upload is rejected without a record', async () => {
        const before = countRows(sql, 'ImageUpload');
        const form = new FormData();
        form.append('image', new Blob([png], { type: 'image/png' }), 'anon.png');
        const response = await fetch(`${base}/upload`, { method: 'POST', body: form });
        assert.equal(response.status, 401);
        assert.equal(countRows(sql, 'ImageUpload'), before);
    });

    // =======================================================================
    // 回调：配置、鉴权、错误
    // =======================================================================
    const envSnapshot = {
        token: process.env.OSS_MODERATION_CALLBACK_TOKEN,
        uid: process.env.OSS_MODERATION_ACCOUNT_UID,
        seed: process.env.OSS_MODERATION_SEED,
        algorithm: process.env.OSS_MODERATION_CHECKSUM,
        bucket: process.env.OSS_BUCKET
    };
    const restoreEnv = () => {
        process.env.OSS_MODERATION_CALLBACK_TOKEN = envSnapshot.token;
        process.env.OSS_MODERATION_ACCOUNT_UID = envSnapshot.uid;
        process.env.OSS_MODERATION_SEED = envSnapshot.seed;
        process.env.OSS_MODERATION_CHECKSUM = envSnapshot.algorithm;
        process.env.OSS_BUCKET = envSnapshot.bucket;
    };

    await test('CALLBACK-01 missing or invalid configuration answers 503', async () => {
        const before = countRows(sql, 'OssModerationEvent');
        const variants = [
            () => { delete process.env.OSS_MODERATION_CALLBACK_TOKEN; },
            () => { process.env.OSS_MODERATION_CALLBACK_TOKEN = 'x'.repeat(31); },
            () => { delete process.env.OSS_MODERATION_ACCOUNT_UID; },
            () => { delete process.env.OSS_MODERATION_SEED; },
            () => { process.env.OSS_MODERATION_CHECKSUM = 'md5'; },
            () => { delete process.env.OSS_BUCKET; }
        ];
        try {
            for (const mutate of variants) {
                restoreEnv();
                mutate();
                const response = await callback(scan(`${PREFIX}/ind-config-${nextRequestId()}.png`));
                assert.equal(response.status, 503);
            }
        } finally {
            restoreEnv();
        }
        assert.equal(countRows(sql, 'OssModerationEvent'), before);
    });

    await test('CALLBACK-02 wrong path token answers 404 and stores nothing', async () => {
        const payload = scan(`${PREFIX}/ind-token.png`, { requestId: 'ind-token-request' });
        const response = await callback(payload, { pathToken: 'not-the-token' });
        assert.equal(response.status, 404);
        assert.equal(eventCount('ind-token-request'), 0);
    });

    await test('CALLBACK-03 wrong checksum answers 403 and stores nothing', async () => {
        const payload = scan(`${PREFIX}/ind-checksum.png`, { requestId: 'ind-checksum-request' });
        assert.equal((await callback(payload, { checksum: '0'.repeat(64) })).status, 403);
        assert.equal((await callback(payload, { checksum: 'not-a-checksum' })).status, 403);
        assert.equal(eventCount('ind-checksum-request'), 0);
        assert.equal(flagFor(`${PREFIX}/ind-checksum.png`), undefined);
    });

    await test('CALLBACK-04 hmac-sha256 and uppercase hex checksums are accepted', async () => {
        process.env.OSS_MODERATION_CHECKSUM = 'hmac-sha256';
        try {
            const payload = scan(`${PREFIX}/ind-hmac.png`, { requestId: 'ind-hmac-request' });
            const response = await callback(payload, { algorithm: 'hmac-sha256' });
            assert.equal(response.status, 200);
            assert.equal(eventCount('ind-hmac-request'), 1);
        } finally {
            process.env.OSS_MODERATION_CHECKSUM = 'sha256';
        }
        const payload = scan(`${PREFIX}/ind-upper.png`, { requestId: 'ind-upper-request' });
        const content = JSON.stringify(payload);
        const response = await callback(payload, { checksum: sign(content).toUpperCase() });
        assert.equal(response.status, 200);
        assert.equal(eventCount('ind-upper-request'), 1);
    });

    await test('CALLBACK-05 non-JSON content answers 400', async () => {
        const response = await callback('{this is not json');
        assert.equal(response.status, 400);
        assert.equal((await callback('')).status, 400);
    });

    await test('CALLBACK-06 non-form body is rejected', async () => {
        const payload = scan(`${PREFIX}/ind-json-body.png`, { requestId: 'ind-json-body-request' });
        const response = await callback(payload, { jsonBody: true });
        assert.equal(response.status, 403);
        assert.equal(eventCount('ind-json-body-request'), 0);
    });

    await test('CALLBACK-07 wrong bucket or out-of-prefix object answers 200 and stores nothing', async () => {
        const before = countRows(sql, 'OssModerationEvent');
        const wrongBucket = scan(`${PREFIX}/ind-wrong-bucket.png`, { requestId: 'ind-wrong-bucket-request', bucket: 'some-other-bucket' });
        assert.equal((await callback(wrongBucket)).status, 200);
        const outside = scan('other/ind-outside.png', { requestId: 'ind-outside-request' });
        assert.equal((await callback(outside)).status, 200);
        const traversal = scan(`${PREFIX}/../ind-traversal.png`, { requestId: 'ind-traversal-request' });
        assert.equal((await callback(traversal)).status, 200);
        const missingName = { Code: 200, RequestId: 'ind-missing-name-request', Data: { OssBucketName: BUCKET } };
        assert.equal((await callback(missingName)).status, 200);
        assert.equal(countRows(sql, 'OssModerationEvent'), before);
    });

    await test('CALLBACK-08 Code !== 200 stores the event only', async () => {
        const key = `${PREFIX}/ind-scan-failed.png`;
        const response = await callback(scan(key, { requestId: 'ind-scan-failed-request', code: 519, risk: 'high' }));
        assert.equal(response.status, 200);
        const row = sql.prepare('SELECT * FROM OssModerationEvent WHERE dedupe_key = ?').get('ind-scan-failed-request');
        assert.ok(row);
        assert.equal(row.code, 519);
        assert.equal(row.object_key, key);
        assert.equal(flagFor(key), undefined);
    });

    await test('CALLBACK-09 clear scan stores the event but no flag', async () => {
        const key = `${PREFIX}/ind-clear.png`;
        const response = await callback(scan(key, { requestId: 'ind-clear-request', risk: 'none' }));
        assert.equal(response.status, 200);
        assert.equal(eventCount('ind-clear-request'), 1);
        assert.equal(flagFor(key), undefined);
    });

    await test('CALLBACK-10 normal callback stores event and flag', async () => {
        const key = `${PREFIX}/ind-normal.png`;
        const payload = scan(key, {
            requestId: 'ind-normal-request', risk: 'medium',
            results: [{ Service: 'oss_baselineCheck', RiskLevel: 'medium', Result: [
                { Confidence: 95.89, Label: 'sexual_partialNudity' }, { Confidence: 41, Label: 'ind_second' }
            ] }]
        });
        const content = JSON.stringify(payload);
        assert.equal((await callback(payload)).status, 200);
        const event = sql.prepare('SELECT * FROM OssModerationEvent WHERE dedupe_key = ?').get('ind-normal-request');
        assert.ok(event);
        assert.equal(event.object_key, key);
        assert.equal(event.bucket, BUCKET);
        assert.equal(event.code, 200);
        assert.equal(event.risk_level, 'medium');
        assert.equal(event.raw_content, content);
        const flag = flagFor(key);
        assert.ok(flag);
        assert.equal(flag.kind, 'place');
        assert.equal(flag.risk_level, 'medium');
        assert.equal(flag.status, 'open');
        assert.equal(flag.hit_count, 1);
        assert.equal(flag.object_state, 'in_place');
        assert.deepEqual(JSON.parse(flag.labels).map((label) => label.label), ['sexual_partialNudity', 'ind_second']);
        state.normalFlag = flag;
    });

    await test('CALLBACK-11 same RequestId, sequential and concurrent, is stored once', async () => {
        const key = `${PREFIX}/ind-duplicate.png`;
        const payload = scan(key, { requestId: 'ind-duplicate-request' });
        const statuses = [
            (await callback(payload)).status,
            (await callback(payload)).status,
            ...(await Promise.all(Array.from({ length: 5 }, () => callback(payload)))).map((response) => response.status)
        ];
        assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200]);
        assert.equal(eventCount('ind-duplicate-request'), 1);
        assert.equal(sql.prepare('SELECT COUNT(*) FROM OssImageFlag WHERE object_key = ?').pluck().get(key), 1);
        assert.equal(flagFor(key).hit_count, 1);
    });

    await test('CALLBACK-12 identical content without RequestId is deduplicated', async () => {
        const key = `${PREFIX}/ind-no-request-id.png`;
        const payload = scan(key, { requestId: null });
        assert.equal((await callback(payload)).status, 200);
        assert.equal((await callback(payload)).status, 200);
        const total = sql.prepare('SELECT COUNT(*) FROM OssModerationEvent WHERE object_key = ?').pluck().get(key);
        assert.equal(total, 1);
        assert.equal(flagFor(key).hit_count, 1);
    });

    await test('CALLBACK-13 flag write failure rolls back the event and answers 500', async () => {
        const key = `${PREFIX}/ind-rollback.png`;
        const payload = scan(key, { requestId: 'ind-rollback-request' });
        sql.exec("CREATE TRIGGER ind_fail_flag BEFORE INSERT ON OssImageFlag BEGIN SELECT RAISE(ABORT, 'independent flag insert failure'); END");
        let status;
        try {
            status = (await callback(payload)).status;
        } finally {
            sql.exec('DROP TRIGGER IF EXISTS ind_fail_flag');
        }
        assert.equal(status, 500);
        assert.equal(eventCount('ind-rollback-request'), 0);
        assert.equal(flagFor(key), undefined);
        assert.equal((await callback(payload)).status, 200);
        assert.equal(eventCount('ind-rollback-request'), 1);
        assert.ok(flagFor(key));
    });

    await test('CALLBACK-14 repeated failures from one IP are throttled with 429', async () => {
        const ip = '192.0.2.240';
        const payload = scan(`${PREFIX}/ind-throttle.png`, { requestId: 'ind-throttle-request' });
        for (let attempt = 1; attempt <= 20; attempt += 1) {
            assert.equal((await callback(payload, { checksum: 'f'.repeat(64), ip })).status, 403, `failure ${attempt}`);
        }
        const limited = await callback(payload, { checksum: 'f'.repeat(64), ip });
        assert.equal(limited.status, 429);
        assert.match(limited.headers.get('retry-after') || '', /^\d+$/);
        // 计数窗口内即使校验正确也会被拒绝
        assert.equal((await callback(payload, { ip })).status, 429);
        // 其他 IP 不受影响
        assert.equal((await callback(payload, { ip: '192.0.2.241' })).status, 200);
        assert.equal(eventCount('ind-throttle-request'), 1);
    });

    await test('CALLBACK-15 repeat detection keeps one flag, highest risk, merged labels, hit count', async () => {
        const key = `${PREFIX}/ind-merge.png`;
        assert.equal((await callback(scan(key, {
            requestId: 'ind-merge-1', risk: 'low',
            results: [{ Service: 'svc-a', RiskLevel: 'low', Result: [{ Confidence: 30, Label: 'label-one' }] }]
        }))).status, 200);
        assert.equal((await callback(scan(key, {
            requestId: 'ind-merge-2', risk: 'medium',
            results: [
                { Service: 'svc-a', RiskLevel: 'medium', Result: [{ Confidence: 70, Label: 'label-one' }] },
                { Service: 'svc-b', RiskLevel: 'medium', Result: [{ Confidence: 50, Label: 'label-two' }] }
            ]
        }))).status, 200);
        assert.equal((await callback(scan(key, {
            requestId: 'ind-merge-3', risk: 'high',
            results: [
                { Service: 'svc-b', RiskLevel: 'high', Result: [{ Confidence: 40, Label: 'label-two' }] },
                { Service: 'svc-c', RiskLevel: 'high', Result: [{ Confidence: 88, Label: 'label-three' }] }
            ]
        }))).status, 200);
        assert.equal((await callback(scan(key, { requestId: 'ind-merge-clear', risk: 'none' }))).status, 200);

        const rows = sql.prepare('SELECT * FROM OssImageFlag WHERE object_key = ?').all(key);
        assert.equal(rows.length, 1);
        const flag = rows[0];
        assert.equal(flag.risk_level, 'high');
        assert.equal(flag.hit_count, 3);
        assert.equal(flag.status, 'open');
        const labels = JSON.parse(flag.labels);
        const byLabel = new Map(labels.map((label) => [label.label, label]));
        assert.equal(byLabel.get('label-one').confidence, 70);
        assert.equal(byLabel.get('label-two').confidence, 50);
        assert.equal(byLabel.get('label-three').confidence, 88);
        assert.equal(labels.length, 3);
    });

    await test('CALLBACK-16 dismissed reopens only on higher risk; removed stays removed', async () => {
        const key = `${PREFIX}/ind-reopen.png`;
        await callback(scan(key, { requestId: 'ind-reopen-1', risk: 'medium' }));
        const flag = flagFor(key);
        assert.equal((await request(`${adminPath}/${flag.id}/dismiss`, { who: 'komachi', method: 'POST' })).status, 200);
        await callback(scan(key, { requestId: 'ind-reopen-2', risk: 'medium' }));
        assert.equal(flagFor(key).status, 'dismissed');
        assert.equal(flagFor(key).hit_count, 2);
        await callback(scan(key, { requestId: 'ind-reopen-3', risk: 'high' }));
        assert.equal(flagFor(key).status, 'open');
        assert.equal(flagFor(key).risk_level, 'high');
        assert.equal(flagFor(key).handled_by, null);
        assert.equal(flagFor(key).handled_at_ms, null);
        assert.equal(flagFor(key).hit_count, 3);

        const removedKey = `${PREFIX}/ind-removed-repeat.png`;
        await callback(scan(removedKey, { requestId: 'ind-removed-repeat-1', risk: 'high' }));
        sql.prepare("UPDATE OssImageFlag SET status = 'removed', handled_at_ms = ? WHERE object_key = ?").run(Date.now(), removedKey);
        await callback(scan(removedKey, { requestId: 'ind-removed-repeat-2', risk: 'high' }));
        assert.equal(flagFor(removedKey).status, 'removed');
        assert.equal(flagFor(removedKey).risk_level, 'high');
    });

    // =======================================================================
    // 管理接口：权限、列表、筛选、上传者
    // =======================================================================
    await test('ADMIN-01 permission matrix', async () => {
        assert.equal((await request(adminPath)).status, 401);
        assert.equal((await request(adminPath, { who: 'resident' })).status, 403);
        for (const who of ['yuyuko', 'youmu', 'komachi']) {
            const response = await request(`${adminPath}?status=open`, { who });
            assert.equal(response.status, 200, `${who} should be allowed`);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            const body = await responseJson(response);
            assert.ok(Array.isArray(body.items));
        }
    });

    await test('ADMIN-02 list envelope, counts, filters, pagination and configured flags', async () => {
        await callback(scan(`${PREFIX}/ind-list-high.png`, { requestId: 'ind-list-high', risk: 'high' }));
        const response = await request(`${adminPath}?status=open&kind=all&risk=all`, { who: 'komachi' });
        assert.equal(response.status, 200);
        const body = await responseJson(response);
        assert.deepEqual(Object.keys(body).sort(), ['configured', 'counts', 'items', 'page', 'pageSize', 'total']);
        assert.deepEqual(body.configured, { callback: true, cdnPurge: true });
        const dbCounts = Object.fromEntries(sql.prepare("SELECT status, COUNT(*) AS count FROM OssImageFlag GROUP BY status").all()
            .map((row) => [row.status, row.count]));
        assert.deepEqual(body.counts, { open: dbCounts.open || 0, removed: dbCounts.removed || 0, dismissed: dbCounts.dismissed || 0 });
        assert.equal(body.page, 1);
        assert.equal(body.pageSize, 20);
        assert.equal(body.total, dbCounts.open || 0);
        assert.equal(body.items.length, Math.min(20, body.total));

        const capped = await (await request(`${adminPath}?pageSize=500`, { who: 'komachi' })).json();
        assert.equal(capped.pageSize, 100);

        const first = await (await request(`${adminPath}?pageSize=2&page=1`, { who: 'komachi' })).json();
        const second = await (await request(`${adminPath}?pageSize=2&page=2`, { who: 'komachi' })).json();
        assert.equal(first.items.length, 2);
        assert.equal(second.items.length, 2);
        assert.notEqual(first.items[0].id, second.items[0].id);
    });

    await test('ADMIN-03 illegal filters answer 400', async () => {
        for (const query of ['status=bogus', 'kind=video', 'risk=critical']) {
            const response = await request(`${adminPath}?${query}`, { who: 'komachi' });
            assert.equal(response.status, 400, query);
            const body = await responseJson(response);
            assert.ok(body.error);
        }
    });

    await test('ADMIN-04 filters and open ordering (risk high to low, latest first)', async () => {
        const now = Date.now();
        const make = async (name, risk, lastSeen) => {
            const key = `${PREFIX}/ind-order-${name}.png`;
            assert.equal((await callback(scan(key, { requestId: `ind-order-${name}`, risk }))).status, 200);
            sql.prepare('UPDATE OssImageFlag SET first_seen_ms = ?, last_seen_ms = ? WHERE object_key = ?').run(lastSeen - 1000, lastSeen, key);
            return flagFor(key).id;
        };
        const highOlder = await make('high-old', 'high', now - 4000);
        const highNewer = await make('high-new', 'high', now - 3000);
        const medium = await make('medium', 'medium', now - 2000);
        const low = await make('low', 'low', now - 1000);

        const body = await (await request(`${adminPath}?status=open&risk=all&kind=place&pageSize=100`, { who: 'komachi' })).json();
        const index = new Map(body.items.map((item, position) => [item.id, position]));
        assert.ok(index.has(highOlder) && index.has(highNewer) && index.has(medium) && index.has(low));
        assert.ok(index.get(highNewer) < index.get(highOlder), 'newer high-risk first');
        assert.ok(index.get(highOlder) < index.get(medium));
        assert.ok(index.get(medium) < index.get(low));

        const risks = body.items.map((item) => item.risk_level);
        const rank = { high: 3, medium: 2, low: 1 };
        for (let i = 1; i < risks.length; i += 1) assert.ok(rank[risks[i - 1]] >= rank[risks[i]], 'risk order');
        const seen = body.items.map((item) => Date.parse(item.last_seen_at));
        for (let i = 1; i < body.items.length; i += 1) {
            if (body.items[i - 1].risk_level === body.items[i].risk_level) assert.ok(seen[i - 1] >= seen[i], 'last seen order');
        }

        const mediumOnly = await (await request(`${adminPath}?status=open&risk=medium`, { who: 'komachi' })).json();
        assert.ok(mediumOnly.items.length > 0);
        assert.ok(mediumOnly.items.every((item) => item.risk_level === 'medium'));
        const avatarOnly = await (await request(`${adminPath}?status=open&kind=avatar`, { who: 'komachi' })).json();
        assert.ok(avatarOnly.items.every((item) => item.kind === 'avatar'));
        const dismissed = await (await request(`${adminPath}?status=dismissed`, { who: 'komachi' })).json();
        assert.ok(dismissed.items.every((item) => item.status === 'dismissed'));
    });

    await test('ADMIN-05 uploader: confirmed, clue and deleted residents', async () => {
        // confirmed：UPLOAD-01 的实时上传记录
        assert.equal((await callback(scan(state.placeKey, { requestId: 'ind-uploader-confirmed', risk: 'medium' }))).status, 200);
        const confirmedList = await (await request(`${adminPath}?status=open&risk=medium&kind=place&pageSize=100`, { who: 'komachi' })).json();
        const confirmedItem = confirmedList.items.find((item) => item.object_key === state.placeKey);
        assert.ok(confirmedItem);
        assert.deepEqual({
            user_id: confirmedItem.uploader.user_id, username: confirmedItem.uploader.username,
            deleted: confirmedItem.uploader.deleted, source: confirmedItem.uploader.source,
            strength: confirmedItem.uploader.strength, request_id: confirmedItem.uploader.request_id
        }, {
            user_id: ids.resident, username: 'ind-resident', deleted: false,
            source: 'upload', strength: 'confirmed', request_id: 'ind-upload-place-01'
        });

        // clue：没有上传记录，只能从地点创建者推断
        const clueKey = `${PREFIX}/ind-clue.png`;
        putObject(clueKey, png);
        const cluePlace = insertPlace({ name: '独立测试线索地点', creator: ids.resident2, exterior: JSON.stringify([urlFor(clueKey)]) });
        assert.equal((await callback(scan(clueKey, { requestId: 'ind-uploader-clue', risk: 'low' }))).status, 200);
        const clueList = await (await request(`${adminPath}?status=open&risk=low&kind=place&pageSize=100`, { who: 'komachi' })).json();
        const clueItem = clueList.items.find((item) => item.object_key === clueKey);
        assert.ok(clueItem);
        assert.equal(clueItem.uploader.strength, 'clue');
        assert.equal(clueItem.uploader.source, 'creator_guess');
        assert.equal(clueItem.uploader.user_id, ids.resident2);
        assert.equal(clueItem.uploader.request_id, null);
        assert.deepEqual(clueItem.places, [{ id: cluePlace, name: '独立测试线索地点', fields: ['exterior_images'] }]);

        // deleted：上传后注销
        const departedUpload = await uploadImage({ who: 'departed', requestId: 'ind-upload-departed' });
        const departedKey = keyFor(departedUpload.url);
        assert.equal((await request('/users/me', { who: 'departed', method: 'DELETE' })).status, 200);
        assert.equal((await callback(scan(departedKey, { requestId: 'ind-uploader-deleted', risk: 'high' }))).status, 200);
        const deletedList = await (await request(`${adminPath}?status=open&risk=high&kind=place&pageSize=100`, { who: 'komachi' })).json();
        const deletedItem = deletedList.items.find((item) => item.object_key === departedKey);
        assert.ok(deletedItem);
        assert.equal(deletedItem.uploader.user_id, ids.departed);
        assert.equal(deletedItem.uploader.deleted, true);
        assert.equal(deletedItem.uploader.username, null);
    });

    await test('ADMIN-06 legacy /uploads reference and avatar_of', async () => {
        const key = `${PREFIX}/ind-legacy.png`;
        putObject(key, png);
        const legacyPath = `/uploads/${key.slice(PREFIX.length + 1)}`;
        const placeId = insertPlace({
            name: '独立测试旧地址地点', creator: ids.resident3,
            exterior: JSON.stringify([legacyPath]), menu: JSON.stringify([urlFor(key)])
        });
        // 当前头像
        sql.prepare('UPDATE User SET avatar_url = ? WHERE id = ?').run(urlFor(key), ids.avatar3);
        assert.equal((await callback(scan(key, { requestId: 'ind-legacy-scan', risk: 'medium' }))).status, 200);
        const body = await (await request(`${adminPath}?status=open&risk=medium&kind=place&pageSize=100`, { who: 'komachi' })).json();
        const item = body.items.find((entry) => entry.object_key === key);
        assert.ok(item);
        assert.deepEqual(item.places, [{ id: placeId, name: '独立测试旧地址地点', fields: ['exterior_images', 'menu_images'] }]);
        assert.deepEqual(item.avatar_of, { user_id: ids.avatar3, username: 'ind-avatar3' });
        // 没有实时上传记录，地点创建者只是线索
        assert.equal(item.uploader.strength, 'clue');
        assert.equal(item.uploader.source, 'creator_guess');
        assert.equal(item.uploader.user_id, ids.resident3);
    });

    await test('ADMIN-07 thumbnail type, headers, OSS resize and 404', async () => {
        putObject(state.normalFlag.object_key, png);
        const pngResponse = await request(`${adminPath}/${state.normalFlag.id}/image`, { who: 'komachi' });
        assert.equal(pngResponse.status, 200);
        assert.equal(pngResponse.headers.get('content-type'), 'image/png');
        assert.equal(pngResponse.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(pngResponse.headers.get('cache-control'), 'private, no-store');
        assert.ok((await pngResponse.arrayBuffer()).byteLength > 0);

        const jpegKey = `${PREFIX}/ind-jpeg.png`;
        putObject(jpegKey, jpeg, 'image/jpeg');
        assert.equal((await callback(scan(jpegKey, { requestId: 'ind-jpeg-scan', risk: 'low' }))).status, 200);
        const jpegResponse = await request(`${adminPath}/${flagFor(jpegKey).id}/image`, { who: 'komachi' });
        assert.equal(jpegResponse.status, 200);
        assert.equal(jpegResponse.headers.get('content-type'), 'image/jpeg');
        assert.deepEqual(cloud.log.reads.at(-1), { key: jpegKey, process: 'image/resize,w_480' });

        const missingKey = `${PREFIX}/ind-missing-object.png`;
        assert.equal((await callback(scan(missingKey, { requestId: 'ind-missing-object-scan', risk: 'low' }))).status, 200);
        assert.equal((await request(`${adminPath}/${flagFor(missingKey).id}/image`, { who: 'komachi' })).status, 404);
        assert.equal((await request(`${adminPath}/999999/image`, { who: 'komachi' })).status, 404);

        sql.prepare("UPDATE OssImageFlag SET object_key = 'other/ind-secret.png' WHERE id = ?").run(state.normalFlag.id);
        assert.equal((await request(`${adminPath}/${state.normalFlag.id}/image`, { who: 'komachi' })).status, 404);
        sql.prepare('UPDATE OssImageFlag SET object_key = ? WHERE id = ?').run(state.normalFlag.object_key, state.normalFlag.id);
    });

    await test('ADMIN-08 dismiss/reopen state machine', async () => {
        const key = `${PREFIX}/ind-state.png`;
        putObject(key, png);
        assert.equal((await callback(scan(key, { requestId: 'ind-state-scan', risk: 'medium' }))).status, 200);
        const flag = flagFor(key);
        const dismiss = await request(`${adminPath}/${flag.id}/dismiss`, { who: 'komachi', method: 'POST' });
        assert.equal(dismiss.status, 200);
        const dismissed = await responseJson(dismiss);
        assert.equal(dismissed.status, 'dismissed');
        assert.equal(dismissed.handled_by.id, ids.komachi);
        assert.ok(dismissed.handled_at);
        assert.equal((await request(`${adminPath}/${flag.id}/dismiss`, { who: 'komachi', method: 'POST' })).status, 409);
        const reopen = await request(`${adminPath}/${flag.id}/reopen`, { who: 'komachi', method: 'POST' });
        assert.equal(reopen.status, 200);
        const reopened = await responseJson(reopen);
        assert.equal(reopened.status, 'open');
        assert.equal(reopened.handled_by, null);
        assert.equal((await request(`${adminPath}/${flag.id}/reopen`, { who: 'komachi', method: 'POST' })).status, 409);
        assert.equal((await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' })).status, 200);
        assert.equal((await request(`${adminPath}/${flag.id}/dismiss`, { who: 'komachi', method: 'POST' })).status, 409);
        assert.equal((await request(`${adminPath}/${flag.id}/reopen`, { who: 'komachi', method: 'POST' })).status, 409);
        assert.equal(sql.prepare("SELECT COUNT(*) FROM AdminAudit WHERE action IN ('dismiss-flagged-image', 'reopen-flagged-image')").pluck().get() >= 2, true);
    });

    // =======================================================================
    // 移除：业务引用、隔离、CDN、审计、幂等、失败重试
    // =======================================================================
    await test('ADMIN-09 remove strips all references, writes revision/audit, quarantines and purges', async () => {
        const victim = await uploadImage({ who: 'resident', requestId: 'ind-upload-victim' });
        const victimKey = keyFor(victim.url);
        state.victimKey = victimKey;
        state.victimUrl = victim.url;
        putObject(victimKey, png); // 上传已经写入，这行只是保证替身存在

        const placeA = insertPlace({
            name: '独立测试移除甲', creator: ids.resident,
            exterior: JSON.stringify([victim.url, otherUrl, victim.url]),
            menu: JSON.stringify([otherUrl, victim.url, otherUrl])
        });
        const legacyVictim = `/uploads/${victimKey.slice(PREFIX.length + 1)}`;
        const legacyPlace = insertPlace({
            name: '独立测试移除乙', creator: ids.resident2,
            exterior: JSON.stringify([legacyVictim])
        });
        const requestId = Number(sql.prepare(`INSERT INTO PlaceRequest (place_id, requester_id, proposed, edit_base_state, status)
            VALUES (?, ?, ?, ?, 'pending')`).run(legacyPlace, ids.resident3,
            JSON.stringify({ exterior_images: [victim.url, otherUrl], menu_images: [victim.url] }),
            JSON.stringify({ exterior_images: JSON.stringify([legacyVictim]), menu_images: null })).lastInsertRowid);
        sql.prepare('UPDATE User SET avatar_url = ? WHERE id = ?').run(victim.url, ids.avatar1);

        assert.equal((await callback(scan(victimKey, { requestId: 'ind-remove-victim', risk: 'high' }))).status, 200);
        const flag = flagFor(victimKey);
        const commentsBefore = countRows(sql, 'Comment');
        const revisionsBefore = countRows(sql, 'PlaceRevision');
        const copiesBefore = cloud.log.copies.length;
        const purgesBefore = cloud.log.purges.length;

        const response = await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' });
        assert.equal(response.status, 200);
        const removed = await responseJson(response);
        assert.equal(removed.status, 'removed');
        assert.equal(removed.object_state, 'quarantined');
        assert.equal(removed.cdn_state, 'purged');
        assert.equal(removed.cdn_task_id, 'independent-task-1');

        assert.deepEqual(JSON.parse(sql.prepare('SELECT exterior_images FROM Place WHERE id = ?').pluck().get(placeA)), [otherUrl]);
        // 被移除图片的重复项全部删掉；其他图（包括本来的重复）和顺序保持不变
        assert.deepEqual(JSON.parse(sql.prepare('SELECT menu_images FROM Place WHERE id = ?').pluck().get(placeA)), [otherUrl, otherUrl]);
        assert.deepEqual(JSON.parse(sql.prepare('SELECT exterior_images FROM Place WHERE id = ?').pluck().get(legacyPlace)), []);
        assert.deepEqual(JSON.parse(sql.prepare('SELECT proposed FROM PlaceRequest WHERE id = ?').pluck().get(requestId)), {
            exterior_images: [otherUrl], menu_images: []
        });
        assert.deepEqual(JSON.parse(sql.prepare('SELECT edit_base_state FROM PlaceRequest WHERE id = ?').pluck().get(requestId)), {
            exterior_images: '[]', menu_images: null
        });
        assert.equal(sql.prepare('SELECT avatar_url FROM User WHERE id = ?').pluck().get(ids.avatar1), null);

        const revisions = sql.prepare("SELECT * FROM PlaceRevision WHERE path = 'moderation_remove' AND place_id IN (?, ?)").all(placeA, legacyPlace);
        assert.equal(revisions.length, 2);
        for (const revision of revisions) {
            assert.equal(revision.executor_id, ids.komachi);
            assert.equal(revision.author_id, null);
        }
        const placeARevision = revisions.find((revision) => revision.place_id === placeA);
        assert.deepEqual(JSON.parse(placeARevision.changed_fields).sort(), ['exterior_images', 'menu_images']);
        assert.deepEqual(JSON.parse(placeARevision.before_state).exterior_images, JSON.stringify([victim.url, otherUrl, victim.url]));
        assert.deepEqual(JSON.parse(placeARevision.after_state).exterior_images, JSON.stringify([otherUrl]));
        assert.equal(countRows(sql, 'Comment'), commentsBefore);
        assert.equal(countRows(sql, 'PlaceRevision'), revisionsBefore + 2);

        const audit = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'remove-flagged-image' AND target_user_id = ? AND json_extract(details, '$.object_key') = ?")
            .get(ids.resident, victimKey);
        assert.ok(audit);
        const details = JSON.parse(audit.details);
        assert.equal(details.object_key, victimKey);
        assert.equal(details.risk_level, 'high');
        assert.deepEqual(details.place_ids.sort((a, b) => a - b), [placeA, legacyPlace].sort((a, b) => a - b));

        assert.equal(cloud.log.copies.length, copiesBefore + 1);
        const copy = cloud.log.copies.at(-1);
        assert.deepEqual({ source: copy.source, target: copy.target, acl: copy.acl }, {
            source: victimKey, target: `${QUARANTINE_PREFIX}/${victimKey.slice(PREFIX.length + 1)}`, acl: 'private'
        });
        assert.equal(cloud.objects.has(victimKey), false);
        assert.ok(cloud.objects.has(copy.target));
        assert.equal(cloud.log.purges.length, purgesBefore + 1);
        const purge = cloud.log.purges.at(-1);
        assert.equal(purge.Action, 'PurgeCaches');
        assert.equal(purge.Type, 'ignoreParams');
        assert.deepEqual(JSON.parse(purge.Content), { IgnoreParams: [victim.url] });
        const { Signature, ...signed } = purge;
        assert.equal(Signature, signRpcRequest('POST', signed, 'fake-access-key-secret'));

        // 第二次 remove：不重复写库和审计，也不再刷新已刷过的 CDN
        assert.equal((await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' })).status, 200);
        assert.equal(sql.prepare("SELECT COUNT(*) FROM PlaceRevision WHERE path = 'moderation_remove' AND place_id IN (?, ?)").pluck().get(placeA, legacyPlace), 2);
        assert.equal(sql.prepare("SELECT COUNT(*) FROM AdminAudit WHERE action = 'remove-flagged-image' AND json_extract(details, '$.object_key') = ?").pluck().get(victimKey), 1);
        assert.equal(cloud.log.purges.length, purgesBefore + 1);

        const imageResponse = await request(`${adminPath}/${flag.id}/image`, { who: 'komachi' });
        assert.equal(imageResponse.status, 200);
        assert.equal(imageResponse.headers.get('content-type'), 'image/png');
        assert.equal(cloud.log.reads.at(-1).key, copy.target);
    });

    await test('ADMIN-10 move failure reports move_failed, then retry quarantines', async () => {
        const key = `${PREFIX}/ind-move-failure.png`;
        putObject(key, png);
        const placeId = insertPlace({ name: '独立测试移动失败', creator: ids.resident, exterior: JSON.stringify([urlFor(key)]) });
        assert.equal((await callback(scan(key, { requestId: 'ind-move-failure-scan', risk: 'medium' }))).status, 200);
        const flag = flagFor(key);
        const revisionsBefore = sql.prepare("SELECT COUNT(*) FROM PlaceRevision WHERE path = 'moderation_remove' AND place_id = ?").pluck().get(placeId);
        cloud.log.copyFailures.add(key);
        try {
            const response = await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' });
            assert.equal(response.status, 200);
            const body = await responseJson(response);
            assert.equal(body.object_state, 'move_failed');
            assert.equal(cloud.objects.has(key), true);
            assert.equal(flagFor(key).status, 'removed');
            assert.equal((await request(`${adminPath}/${flag.id}/image`, { who: 'komachi' })).status, 200);
            assert.equal(cloud.log.reads.at(-1).key, key);
        } finally {
            cloud.log.copyFailures.delete(key);
        }
        const retry = await responseJson(await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' }));
        assert.equal(retry.object_state, 'quarantined');
        assert.equal(cloud.objects.has(key), false);
        assert.ok(cloud.objects.has(`${QUARANTINE_PREFIX}/${key.slice(PREFIX.length + 1)}`));
        assert.equal(sql.prepare("SELECT COUNT(*) FROM PlaceRevision WHERE path = 'moderation_remove' AND place_id = ?").pluck().get(placeId), revisionsBefore + 1);
        assert.equal(sql.prepare("SELECT COUNT(*) FROM AdminAudit WHERE action = 'remove-flagged-image' AND json_extract(details, '$.object_key') = ?").pluck().get(key), 1);
    });

    await test('ADMIN-11 ESA not configured leaves cdn_state not_configured', async () => {
        const key = `${PREFIX}/ind-no-esa.png`;
        putObject(key, png);
        insertPlace({ name: '独立测试无 ESA', creator: ids.resident, menu: JSON.stringify([urlFor(key)]) });
        assert.equal((await callback(scan(key, { requestId: 'ind-no-esa-scan', risk: 'medium' }))).status, 200);
        const purgesBefore = cloud.log.purgeAttempts;
        const siteId = process.env.ESA_SITE_ID;
        delete process.env.ESA_SITE_ID;
        try {
            const body = await responseJson(await request(`${adminPath}/${flagFor(key).id}/remove`, { who: 'komachi', method: 'POST' }));
            assert.equal(body.status, 'removed');
            assert.equal(body.object_state, 'quarantined');
            assert.equal(body.cdn_state, 'not_configured');
            assert.equal(body.cdn_task_id, null);
        } finally {
            process.env.ESA_SITE_ID = siteId;
        }
        assert.equal(cloud.log.purgeAttempts, purgesBefore);
    });

    await test('ADMIN-12 ESA purge failure reports failed, retry purges', async () => {
        const key = `${PREFIX}/ind-cdn-failure.png`;
        putObject(key, png);
        insertPlace({ name: '独立测试 CDN 失败', creator: ids.resident, exterior: JSON.stringify([urlFor(key)]) });
        assert.equal((await callback(scan(key, { requestId: 'ind-cdn-failure-scan', risk: 'medium' }))).status, 200);
        const flag = flagFor(key);
        cloud.log.purgeFailures = true;
        try {
            const body = await responseJson(await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' }));
            assert.equal(body.cdn_state, 'failed');
            assert.equal(body.cdn_task_id, null);
            assert.equal(body.object_state, 'quarantined');
        } finally {
            cloud.log.purgeFailures = false;
        }
        const retry = await responseJson(await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' }));
        assert.equal(retry.cdn_state, 'purged');
        assert.equal(retry.cdn_task_id, 'independent-task-1');
        assert.equal(sql.prepare("SELECT COUNT(*) FROM AdminAudit WHERE action = 'remove-flagged-image' AND json_extract(details, '$.object_key') = ?").pluck().get(key), 1);
    });

    await test('ADMIN-13 removal transaction failure rolls back and answers 500', async () => {
        const key = `${PREFIX}/ind-tx-rollback.png`;
        putObject(key, png);
        const placeId = insertPlace({ name: '独立测试移除回滚', creator: ids.resident, exterior: JSON.stringify([urlFor(key)]) });
        assert.equal((await callback(scan(key, { requestId: 'ind-tx-rollback-scan', risk: 'medium' }))).status, 200);
        const flag = flagFor(key);
        const copiesBefore = cloud.log.copyAttempts;
        sql.exec("CREATE TRIGGER ind_fail_audit BEFORE INSERT ON AdminAudit WHEN NEW.action = 'remove-flagged-image' BEGIN SELECT RAISE(ABORT, 'independent audit failure'); END");
        let status;
        try {
            status = (await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' })).status;
        } finally {
            sql.exec('DROP TRIGGER IF EXISTS ind_fail_audit');
        }
        assert.equal(status, 500);
        assert.equal(flagFor(key).status, 'open');
        assert.deepEqual(JSON.parse(sql.prepare('SELECT exterior_images FROM Place WHERE id = ?').pluck().get(placeId)), [urlFor(key)]);
        assert.equal(sql.prepare("SELECT COUNT(*) FROM PlaceRevision WHERE path = 'moderation_remove' AND place_id = ?").pluck().get(placeId), 0);
        assert.equal(cloud.log.copyAttempts, copiesBefore);
        const retry = await responseJson(await request(`${adminPath}/${flag.id}/remove`, { who: 'komachi', method: 'POST' }));
        assert.equal(retry.status, 'removed');
    });

    await test('ADMIN-14 removed image is filtered from later place writes and request approvals', async () => {
        const victimUrl = state.victimUrl;
        const droppedBefore = logLineCount('media.removed_image_dropped');

        const created = await request('/places', {
            who: 'resident', method: 'POST', body: {
                name: '独立测试过滤新建', description: '这是独立测试中新建地点的描述文字超过十五个字',
                latitude: 31.1, longitude: 121.1, exterior_images: [victimUrl, otherUrl]
            }
        });
        const createdBody = await responseJson(created);
        assert.equal(created.status, 200, JSON.stringify(createdBody));
        const createdRow = sql.prepare("SELECT exterior_images FROM Place WHERE name = '独立测试过滤新建'").pluck().get();
        assert.deepEqual(JSON.parse(createdRow), [otherUrl]);

        const ownedId = insertPlace({ name: '独立测试过滤编辑', creator: ids.resident, exterior: JSON.stringify([otherUrl]) });
        const edited = await request(`/places/${ownedId}`, {
            who: 'resident', method: 'PUT', body: { exterior_images: [victimUrl, otherUrl], no_experience: true }
        });
        const editedBody = await responseJson(edited);
        assert.equal(edited.status, 200, JSON.stringify(editedBody));
        assert.deepEqual(JSON.parse(sql.prepare('SELECT exterior_images FROM Place WHERE id = ?').pluck().get(ownedId)), [otherUrl]);

        const requestTarget = insertPlace({ name: '独立测试过滤申请', creator: ids.resident2, exterior: JSON.stringify([otherUrl]) });
        const proposed = await request('/place-requests', {
            who: 'resident3', method: 'POST', body: {
                place_id: requestTarget, proposed: { exterior_images: [victimUrl, otherUrl], menu_images: [victimUrl] }, no_experience: true
            }
        });
        const proposedBody = await responseJson(proposed);
        assert.equal(proposed.status, 201, JSON.stringify(proposedBody));
        const requestId = proposedBody.id;
        assert.deepEqual(JSON.parse(sql.prepare('SELECT proposed FROM PlaceRequest WHERE id = ?').pluck().get(requestId)), {
            exterior_images: [otherUrl], menu_images: []
        });

        const approveTarget = insertPlace({ name: '独立测试过滤审批', creator: ids.resident2, exterior: JSON.stringify([otherUrl]) });
        const pendingId = Number(sql.prepare(`INSERT INTO PlaceRequest (place_id, requester_id, proposed, status) VALUES (?, ?, ?, 'pending')`)
            .run(approveTarget, ids.resident3, JSON.stringify({ exterior_images: [victimUrl, otherUrl] })).lastInsertRowid);
        const approved = await request(`/place-requests/${pendingId}/review`, { who: 'yuyuko', method: 'POST', body: { action: 'approve' } });
        const approvedBody = await responseJson(approved);
        assert.equal(approved.status, 200, JSON.stringify(approvedBody));
        assert.deepEqual(JSON.parse(sql.prepare('SELECT exterior_images FROM Place WHERE id = ?').pluck().get(approveTarget)), [otherUrl]);

        assert.ok(logLineCount('media.removed_image_dropped') > droppedBefore);
    });

    await test('ADMIN-15 replacing an open flagged avatar quarantines the old object', async () => {
        // resident 的当前头像（UPLOAD-03 写入）先被检出一条低风险标记。
        assert.equal((await callback(scan(state.avatarKey, { requestId: 'ind-avatar-open-scan', risk: 'low' }))).status, 200);
        assert.equal(flagFor(state.avatarKey).status, 'open');
        const next = await uploadImage({ who: 'resident', requestId: 'ind-upload-avatar-next', avatar: true });
        const nextKey = keyFor(next.url);
        assert.notEqual(nextKey, state.avatarKey);
        assert.equal(cloud.objects.has(state.avatarKey), false);
        assert.ok(cloud.objects.has(`${QUARANTINE_PREFIX}/${state.avatarKey.slice(PREFIX.length + 1)}`));
        assert.equal(flagFor(state.avatarKey).object_state, 'quarantined');
        assert.equal(sql.prepare('SELECT avatar_url FROM User WHERE id = ?').pluck().get(ids.resident), next.url);
        assert.ok(uploadRow(nextKey));
        state.nextAvatarKey = nextKey;
    });

    await test('ADMIN-16 removing the current avatar clears avatar_url', async () => {
        const avatar = await uploadImage({ who: 'avatar2', requestId: 'ind-upload-avatar2', avatar: true });
        const key = keyFor(avatar.url);
        sql.prepare('UPDATE User SET avatar_url = ? WHERE id = ?').run(avatar.url, ids.avatar2);
        assert.equal((await callback(scan(key, { requestId: 'ind-avatar2-scan', risk: 'high' }))).status, 200);
        const body = await responseJson(await request(`${adminPath}/${flagFor(key).id}/remove`, { who: 'youmu', method: 'POST' }));
        assert.equal(body.kind, 'avatar');
        assert.equal(body.status, 'removed');
        assert.equal(sql.prepare('SELECT avatar_url FROM User WHERE id = ?').pluck().get(ids.avatar2), null);
        const audit = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'remove-flagged-image' AND target_user_id = ?").all(ids.avatar2).at(-1);
        assert.ok(audit);
    });

    await test('ADMIN-17 /users/me open count is only present for managers', async () => {
        const expected = sql.prepare("SELECT COUNT(*) FROM OssImageFlag WHERE status = 'open'").pluck().get();
        for (const who of ['yuyuko', 'youmu', 'komachi']) {
            const body = await (await request('/users/me', { who })).json();
            assert.equal(body.user.image_moderation_open_count, expected, who);
        }
        const resident = await (await request('/users/me', { who: 'resident' })).json();
        assert.equal(Object.hasOwn(resident.user, 'image_moderation_open_count'), false);
    });

    // =======================================================================
    // 回填脚本
    // =======================================================================
    const logDir = path.join(temp, 'backfill-logs');
    fs.mkdirSync(logDir, { recursive: true });
    const { backfill } = require('../../scripts/images/backfill_image_uploaders');

    await test('BACKFILL-01 dry run writes nothing', async () => {
        const before = countRows(sql, 'ImageUpload');
        const result = await backfill(sql, { logs: logDir });
        assert.equal(result.written, 0);
        assert.ok(result.suggestedWrites > 0);
        assert.equal(countRows(sql, 'ImageUpload'), before);
    });

    const backfillTime = Date.parse('2026-11-29T10:00:00.123Z');
    const backfillTime2 = backfillTime + 60_000;
    const backfillKey = (at, suffix) => `${PREFIX}/${at}-${suffix}.png`;
    const backfillLog = (at, durationMs, userId, requestId) => JSON.stringify({
        event: 'http.request.completed', method: 'POST', path: '/upload', status: 200,
        timestamp: new Date(at).toISOString(), durationMs, userId, requestId
    });
    const uniqueKey = backfillKey(backfillTime, 111);
    const ambiguousKey = backfillKey(backfillTime2, 222);
    const creatorKey = `${PREFIX}/ind-backfill-creator.png`;
    const uploadTime = Number(/(\d{13})/.exec(state.placeKey)[1]);

    await test('BACKFILL-02 unique log window applies, ambiguous and real uploads are left alone', async () => {
        const uniquePlace = insertPlace({ name: '独立测试回填唯一日志', creator: ids.resident2, exterior: JSON.stringify([urlFor(uniqueKey)]) });
        insertPlace({ name: '独立测试回填歧义', creator: ids.resident2, exterior: JSON.stringify([urlFor(ambiguousKey)]) });
        insertPlace({ name: '独立测试回填创建者', creator: ids.resident, exterior: JSON.stringify([urlFor(creatorKey)]) });
        assert.ok(uniquePlace);
        fs.writeFileSync(path.join(logDir, 'app-2026-11-29.1.log'), [
            backfillLog(backfillTime + 20, 100, ids.resident3, 'ind-log-unique'),
            backfillLog(backfillTime2 + 10, 100, ids.resident3, 'ind-log-ambiguous-a'),
            backfillLog(backfillTime2 + 30, 100, ids.resident3, 'ind-log-ambiguous-b'),
            backfillLog(uploadTime + 10, 100, ids.resident3, 'ind-log-protected')
        ].join('\n'));

        const dry = await backfill(sql, { logs: logDir });
        assert.equal(dry.written, 0);
        assert.equal(uploadRow(uniqueKey), undefined);
        assert.equal(dry.ambiguous, 1);

        const applied = await backfill(sql, { logs: logDir, apply: true });
        assert.ok(applied.written > 0);
        assert.equal(uploadRow(uniqueKey).source, 'log_match');
        assert.equal(uploadRow(uniqueKey).user_id, ids.resident3);
        assert.equal(uploadRow(uniqueKey).request_id, 'ind-log-unique');
        // 时间落在多条请求区间里算歧义：不能记成按日志匹配，只能退回到更弱的线索
        assert.notEqual(uploadRow(ambiguousKey).source, 'log_match');
        assert.equal(uploadRow(ambiguousKey).request_id, null);
        assert.equal(uploadRow(creatorKey).source, 'creator_guess');
        assert.equal(uploadRow(creatorKey).user_id, ids.resident);

        const protectedRow = uploadRow(state.placeKey);
        assert.equal(protectedRow.source, 'upload');
        assert.equal(protectedRow.user_id, ids.resident);
        state.backfillUniqueKey = uniqueKey;
    });

    await test('BACKFILL-03 priority: avatar > log, revision > request > creator', async () => {
        const avatarKey = backfillKey(backfillTime + 120_000, 333);
        const revisionKey = `${PREFIX}/ind-backfill-revision.png`;
        const requestKey = `${PREFIX}/ind-backfill-request.png`;
        sql.prepare('UPDATE User SET avatar_url = ? WHERE id = ?').run(urlFor(avatarKey), ids.avatar3);
        insertPlace({ name: '独立测试回填优先级', creator: ids.resident, exterior: JSON.stringify([urlFor(revisionKey), urlFor(requestKey)]) });
        insertPlace({ name: '独立测试回填修订', creator: ids.resident, exterior: JSON.stringify([urlFor(revisionKey)]) });
        sql.prepare(`INSERT INTO PlaceRequest (place_id, requester_id, proposed, status) VALUES (?, ?, ?, 'pending')`).run(
            sql.prepare('SELECT id FROM Place WHERE name = ?').pluck().get('独立测试回填修订'),
            ids.resident3, JSON.stringify({ exterior_images: [urlFor(revisionKey), urlFor(requestKey)] }));
        fs.writeFileSync(path.join(logDir, 'app-2026-11-30.log'),
            backfillLog(backfillTime + 120_200, 100, ids.resident2, 'ind-log-avatar'));
        sql.prepare(`INSERT INTO PlaceRevision (id, place_id, author_id, executor_id, path, before_state, after_state, changed_fields, recorded_at_ms, available_at_ms)
            VALUES (?, ?, ?, ?, 'owner_edit', ?, ?, ?, ?, ?)`).run(randomUUID(),
            sql.prepare('SELECT id FROM Place WHERE name = ?').pluck().get('独立测试回填修订'),
            ids.resident2, ids.resident2,
            JSON.stringify({ exterior_images: '[]' }), JSON.stringify({ exterior_images: JSON.stringify([urlFor(revisionKey)]) }),
            JSON.stringify(['exterior_images']), backfillTime, backfillTime);

        await backfill(sql, { logs: logDir, apply: true });
        assert.equal(uploadRow(avatarKey).source, 'avatar_current');
        assert.equal(uploadRow(avatarKey).user_id, ids.avatar3);
        assert.equal(uploadRow(revisionKey).source, 'revision');
        assert.equal(uploadRow(revisionKey).user_id, ids.resident2);
        assert.equal(uploadRow(requestKey).source, 'request');
        assert.equal(uploadRow(requestKey).user_id, ids.resident3);
    });

    await test('BACKFILL-04 revision that only moves an image between fields does not claim it', async () => {
        const movedKey = `${PREFIX}/ind-backfill-moved.png`;
        const placeId = insertPlace({
            name: '独立测试回填转移', creator: ids.resident,
            exterior: '[]', menu: JSON.stringify([urlFor(movedKey)])
        });
        sql.prepare(`INSERT INTO PlaceRevision (id, place_id, author_id, executor_id, path, before_state, after_state, changed_fields, recorded_at_ms, available_at_ms)
            VALUES (?, ?, ?, ?, 'owner_edit', ?, ?, ?, ?, ?)`).run(randomUUID(), placeId, ids.resident2, ids.resident2,
            JSON.stringify({ exterior_images: JSON.stringify([urlFor(movedKey)]), menu_images: '[]' }),
            JSON.stringify({ exterior_images: '[]', menu_images: JSON.stringify([urlFor(movedKey)]) }),
            JSON.stringify(['exterior_images', 'menu_images']), backfillTime + 1, backfillTime + 1);
        await backfill(sql, { logs: logDir, apply: true });
        const row = uploadRow(movedKey);
        assert.ok(row);
        assert.equal(row.source, 'creator_guess');
        assert.equal(row.user_id, ids.resident);
    });

    await test('BACKFILL-05 repeated apply is idempotent', async () => {
        const before = countRows(sql, 'ImageUpload');
        const result = await backfill(sql, { logs: logDir, apply: true });
        assert.equal(result.written, 0);
        assert.equal(countRows(sql, 'ImageUpload'), before);
    });

    // =======================================================================
    // 日志
    // =======================================================================
    function readLogs() {
        const directory = path.join(temp, 'logs');
        if (!fs.existsSync(directory)) return [];
        return fs.readdirSync(directory).flatMap((name) => fs.readFileSync(path.join(directory, name), 'utf8')
            .trim().split(/\r?\n/).filter(Boolean).map((line) => {
                try { return JSON.parse(line); } catch { return null; }
            }).filter(Boolean));
    }
    function logLineCount(event) {
        return readLogs().filter((row) => row.event === event).length;
    }

    await test('LOG-01 upload, failure, removal and moderation events are logged safely', async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        const rows = readLogs();
        assert.ok(rows.some((row) => row.event === 'media.upload.saved'
            && row.objectKey === state.placeKey && row.userId === ids.resident && row.kind === 'place'));
        assert.ok(rows.some((row) => row.event === 'media.upload.saved'
            && row.objectKey === state.avatarKey && row.kind === 'avatar'));
        assert.ok(rows.some((row) => row.event === 'media.upload.record_failed'
            && row.objectKey === state.failedRecordKey && row.level === 'error'));
        assert.ok(rows.some((row) => row.event === 'media.moderation.callback_rejected'));
        assert.ok(rows.some((row) => row.event === 'media.moderation.scan_failed' && row.code === 519));
        assert.ok(rows.some((row) => row.event === 'media.moderation.move_failed' && row.objectKey === `${PREFIX}/ind-move-failure.png`));
        assert.ok(rows.some((row) => row.event === 'media.moderation.cdn_failed' && row.objectKey === `${PREFIX}/ind-cdn-failure.png`));
        assert.ok(rows.some((row) => row.event === 'media.removed_image_dropped' && row.objectKey === state.victimKey));
        assert.equal(rows.some((row) => JSON.stringify(row).includes(CALLBACK_TOKEN)), false);
    });

    // =======================================================================
    // 本地存储模式（子进程，避免 imageStorage 的模块级配置污染主进程）
    // =======================================================================
    await test('UPLOAD-05 local storage records local/ object keys', async () => {
        const output = execFileSync(process.execPath, [__filename, '--local-upload', ids.resident], {
            env: {
                ...process.env, IMAGE_STORAGE: 'local', UPLOADS_DIR: path.join(temp, 'uploads-local'),
                LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false'
            }
        });
        const row = JSON.parse(String(output));
        assert.match(row.object_key, /^local\/[^/]+\.png$/);
        assert.equal(row.kind, 'place');
        assert.equal(row.source, 'upload');
        assert.equal(row.request_id, 'local-request');
        assert.equal(row.user_id, ids.resident);
        assert.match(row.url, /^\/uploads\//);
    });

    // =======================================================================
    // 汇总
    // =======================================================================
    const failed = outcomes.filter((outcome) => !outcome.ok);
    console.log(`\n${outcomes.length - failed.length} passed, ${failed.length} failed, ${outcomes.length} total`);
    if (failed.length) {
        for (const outcome of failed) console.log(`FAILED ${outcome.name}: ${outcome.error && outcome.error.message}`);
        process.exitCode = 1;
    }
}

async function localUpload(userId) {
    const { db } = require('../../infrastructure/database');
    const app = express();
    app.use('/upload', (req, res, next) => {
        req.user = { id: userId };
        req.requestId = 'local-request';
        next();
    }, require('../../modules/media/routes/upload'));
    const base = await listen(http.createServer(app));
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffee00' } }).png().toBuffer();
    const form = new FormData();
    form.append('image', new Blob([png], { type: 'image/png' }), 'local.png');
    const response = await fetch(`${base}/upload`, { method: 'POST', body: form });
    assert.equal(response.status, 200);
    const { url } = await response.json();
    process.stdout.write(JSON.stringify(db._raw.prepare('SELECT * FROM ImageUpload WHERE url = ?').get(url)));
}

if (LOCAL_MODE) {
    localUpload(process.argv[3]).catch((error) => {
        console.error(error);
        process.exitCode = 1;
    }).finally(async () => {
        await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
        const database = require.cache[require.resolve('../../infrastructure/database')]?.exports;
        if (database?.db._raw.open) database.db._raw.close();
    });
} else {
    main().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    }).finally(async () => {
        await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
        const database = require.cache[require.resolve('../../infrastructure/database')]?.exports;
        if (database?.db._raw.open) database.db._raw.close();
        if (temp) fs.rmSync(temp, { recursive: true, force: true });
    });
}
