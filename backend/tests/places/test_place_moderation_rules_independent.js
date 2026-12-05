'use strict';

// 按《饭联地图使用细则》验收地点初筛的独立测试。
//
// 这个文件与实现自带的 test_place_moderation.js 分开：只使用临时 SQLite（DB_FILE），
// 模型调用全部通过 moderation.setClientsForTesting 换成替身，不访问 DeepSeek 或外网。
// 覆盖：描述字数（提交前硬校验）、六类拦截原因与顺序、连锁规则、被拦下/人工/驳回地点的
// 修改状态流转、创建者可见字段与权限、已公开地点改名、描述检查的豁免路径、启动迁移、
// 并发重复提交。每条用例单独汇总，某条失败不会挡住后面的用例。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-place-moderation-rules-'));
const DB_FILE = path.join(temp, 'test.sqlite');
const JWT_SECRET = 'independent-place-moderation-rules-secret-0123456789abcdef';
Object.assign(process.env, {
    DB_FILE,
    JWT_SECRET,
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false',
    DEEPSEEK_API_KEY: '',
    SILICONFLOW_API_KEY: '',
    PLACE_MODERATION_ENABLED: 'true',
    PLACE_CHAIN_TAG_MIN_CONFIDENCE: '0.8',
    PLACE_MODERATION_MIN_CONFIDENCE: '0.7',
    ANTI_SCRAPE_MODE: 'off',
    AMAP_WEB_SERVICE_KEY: ''
});
delete process.env.PLACE_MODERATION_MAX_CHECKS;

// Redis 不是本测试的对象；requireAuth 在 Redis 不可用时降级为只校验 JWT。
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
require('../helpers/localRatingSummaries').useLocalRatingSummaries();

const { db, init } = require('../../infrastructure/database');
const sql = db._raw;
const moderation = require('../../modules/places/services/placeModeration');
const placeService = require('../../modules/places/services/placeService');
const chainTags = require('../../modules/places/services/placeChainTags');
const placeConversation = require('../../modules/qqbot/runtime/placeConversation');
const { initPlaceModerationSchema } = require('../../modules/places/services/placeModerationSchema');
const botConfig = require('../../modules/qqbot/runtime/config');
const GROUP = '700100001';

// ---------------------------------------------------------------------------
// 极小的测试汇总器：每条用例单独 try/catch，失败也继续跑。
// ---------------------------------------------------------------------------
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
function finish() {
    const passed = results.filter((item) => item.ok).length;
    console.log(`\n${passed}/${results.length} acceptance cases passed.`);
    if (passed !== results.length) {
        for (const item of results.filter((entry) => !entry.ok)) {
            console.error(`FAILED: ${item.name}`);
            console.error(String(item.error && item.error.message || item.error));
        }
        process.exitCode = 1;
    }
}

// ---------------------------------------------------------------------------
// 模型替身。所有分支都由用例通过 textHandler / chainHandler / visionFlag 控制。
// ---------------------------------------------------------------------------
const calls = { text: [], vision: [], chain: [] };
let textHandler = null;
let chainHandler = null;
let visionFlag = false;
let textGate = null;

const chainResult = (place, extra = {}) => ({
    id: place.id,
    verdict: 'independent',
    brand: '',
    scope: null,
    confidence: 0.9,
    model: 'fake',
    ...extra
});
function defaultText(input) {
    if (input.name.includes('全因')) {
        return { flagged: true, reasons: ['image', 'harmful', 'school', 'unrelated', 'brief', 'chain', 'unknown', 'brief'], confidence: 1, summary: 'AI_ONLY_SECRET_SUMMARY' };
    }
    if (input.name.includes('电影') || input.name.includes('机厅') || input.name.includes('谷子')) {
        return { flagged: true, reasons: ['unrelated'], confidence: 0.9, summary: '与美食无关' };
    }
    if (input.name.includes('学校') || input.name.includes('食堂')) {
        return { flagged: true, reasons: ['school'], confidence: 0.9, summary: '学校食堂' };
    }
    if (input.name.includes('广告')) {
        return { flagged: true, reasons: ['harmful'], confidence: 0.95, summary: '广告引流' };
    }
    return { flagged: false, reasons: [], confidence: 0.01, summary: '' };
}
function defaultChain(place) {
    if (place.name.includes('故障连锁')) throw new Error('chain classifier timed out');
    if (place.name.includes('麦当劳')) return chainResult(place, { verdict: 'chain', brand: '麦当劳', scope: 'national', confidence: 0.95 });
    if (place.name.includes('全因')) return chainResult(place, { verdict: 'chain', brand: '全因', scope: 'national', confidence: 0.95 });
    if (place.name.includes('边界连锁')) return chainResult(place, { verdict: 'chain', brand: '边界', scope: 'national', confidence: 0.8 });
    if (place.name.includes('低把握连锁')) return chainResult(place, { verdict: 'chain', brand: '低把握', scope: 'national', confidence: 0.79 });
    if (place.name.includes('点都德')) return chainResult(place, { verdict: 'chain', brand: '点都德', scope: 'regional', confidence: 0.9 });
    return chainResult(place);
}
function useFakeModels() {
    moderation.setClientsForTesting({
        retryDelayMs: 0,
        textAvailable: () => true,
        visionAvailable: () => true,
        chainAvailable: () => true,
        loadImage: async () => sharp({ create: { width: 240, height: 160, channels: 3, background: '#cc8844' } }).png().toBuffer(),
        text: async ({ system, user }) => {
            assert.equal(system, moderation.TEXT_SYSTEM_PROMPT);
            const input = JSON.parse(user);
            calls.text.push(input);
            if (textGate) await textGate.promise;
            return (textHandler || defaultText)(input);
        },
        vision: async ({ system, text, images }) => {
            assert.equal(system, moderation.VISION_SYSTEM_PROMPT);
            calls.vision.push({ text, count: images.length });
            return visionFlag
                ? { flagged: true, images: [1], confidence: 0.99, summary: '图片含个人二维码' }
                : { flagged: false, images: [], confidence: 0.01, summary: '' };
        },
        chain: async ({ place }) => {
            calls.chain.push(place.name);
            return (chainHandler || defaultChain)(place);
        }
    });
}

// ---------------------------------------------------------------------------
// 数据库/HTTP 辅助。
// ---------------------------------------------------------------------------
const users = {};
const tokens = {};
let server = null;
let seq = 0;

function insertUser(name, adminLevel = null) {
    const id = randomUUID();
    sql.prepare('INSERT INTO User (id, username, password, admin_level) VALUES (?, ?, ?, ?)')
        .run(id, name, 'x', adminLevel);
    users[name] = id;
    tokens[name] = jwt.sign({ id }, JWT_SECRET);
    return id;
}

function nextPosition() {
    seq += 1;
    return { latitude: 23.1 + seq / 10000, longitude: 113.1 + seq / 10000 };
}

function insertPlace({
    creator,
    name,
    description = '招牌牛肉面，汤底浓郁，人均二十元，工作日中午不用排队',
    status = 'visible',
    category = '面馆',
    exteriorImages = null,
    menuImages = null,
    latitude,
    longitude
}) {
    const position = nextPosition();
    const info = sql.prepare(`INSERT INTO Place
        (name, description, latitude, longitude, category, exterior_images, menu_images, creator_id, moderation_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        name,
        description,
        latitude ?? position.latitude,
        longitude ?? position.longitude,
        category,
        exteriorImages ? JSON.stringify(exteriorImages) : null,
        menuImages ? JSON.stringify(menuImages) : null,
        creator,
        status
    );
    const placeId = Number(info.lastInsertRowid);
    // 生产里每个创建路径都会写创建者评价；直接落库的审核测试地点也补上，
    // 免得 PUT 被“请先选择你的评价”挡住（那不是本测试要验收的行为）。
    if (creator) {
        sql.prepare(`INSERT OR IGNORE INTO PlaceRating (place_id, user_id, score, source, created_at, updated_at)
            VALUES (?, ?, 4, 'user', 0, 0)`).run(placeId, creator);
    }
    return placeId;
}

function insertJob(placeId, { source = 'web', status = 'flagged', checks = 1, report = null } = {}) {
    const time = new Date().toISOString();
    const value = report || { version: 2, decision: { flagged: true, reasons: ['unrelated'] }, text: { status: 'ok', reasons: ['unrelated'], summary: 'AI_ONLY_SECRET_SUMMARY' } };
    sql.prepare(`INSERT INTO PlaceModeration (place_id, source, status, checks, report, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(placeId, source, status, checks, JSON.stringify(value), time, time);
    return value;
}

function insertCreateRequest(placeId, requesterId, { note = '新增地点需要复核', moderation = null, status = 'pending' } = {}) {
    const place = sql.prepare('SELECT name, category, description, address, per_person_cost, exterior_images, menu_images FROM Place WHERE id = ?').get(placeId);
    const info = sql.prepare(`INSERT INTO PlaceRequest (place_id, requester_id, proposed, note, status, request_type, moderation)
        VALUES (?, ?, ?, ?, ?, 'create', ?)`).run(
        placeId,
        requesterId,
        JSON.stringify({
            name: place.name,
            category: place.category,
            description: place.description,
            address: place.address,
            per_person_cost: place.per_person_cost,
            exterior_images: place.exterior_images ? JSON.parse(place.exterior_images) : [],
            menu_images: place.menu_images ? JSON.parse(place.menu_images) : []
        }),
        note,
        status,
        moderation == null ? null : JSON.stringify(moderation)
    );
    return Number(info.lastInsertRowid);
}

function seedHidden(owner, {
    name,
    status = 'pending',
    jobStatus = 'flagged',
    source = 'web',
    checks = 1,
    report,
    note,
    requestStatus = 'pending'
}) {
    const placeId = insertPlace({ creator: owner, name, status });
    const jobReport = insertJob(placeId, { source, status: jobStatus, checks, report });
    const requestId = insertCreateRequest(placeId, owner, { note: note ?? '新增地点需要复核', moderation: jobReport, status: requestStatus });
    return { placeId, requestId, report: jobReport };
}

const statusOf = (id) => sql.prepare('SELECT moderation_status FROM Place WHERE id = ?').get(Number(id))?.moderation_status;
const jobOf = (id) => sql.prepare('SELECT * FROM PlaceModeration WHERE place_id = ?').get(Number(id));
const placeRow = (id) => sql.prepare('SELECT * FROM Place WHERE id = ?').get(Number(id));
const requestRow = (id) => sql.prepare('SELECT * FROM PlaceRequest WHERE id = ?').get(Number(id));
const openCreate = (id) => sql.prepare("SELECT * FROM PlaceRequest WHERE place_id = ? AND request_type = 'create' AND status = 'pending'").get(Number(id));
const createRequests = (id) => sql.prepare("SELECT * FROM PlaceRequest WHERE place_id = ? AND request_type = 'create' ORDER BY id").all(Number(id));
const notified = (id) => sql.prepare('SELECT COUNT(*) AS n FROM QQBotNotification WHERE place_id = ?').get(Number(id)).n;
const chainCheck = (id) => sql.prepare('SELECT * FROM PlaceChainCheck WHERE place_id = ?').get(Number(id));

async function settle() {
    // createPlace 的 afterPlacesCreated 用 setImmediate 排入初筛队列；等它排进来再等队列清空。
    await new Promise((resolve) => setImmediate(resolve));
    await moderation.waitForModerationIdle();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await moderation.waitForModerationIdle();
}

async function main() {
    init();
    botConfig.setForTesting({ enabled: true, notify: { enabled: true, groupIds: [GROUP] } });
    useFakeModels();

    for (const [name, level] of [
        ['owner', null], ['other', null], ['admin', 'YOUMU'],
        ['fieldsOwner', null], ['sourceOwner', null], ['clearingOwner', null], ['cappedOwner', null],
        ['manualOwner', null], ['rejectedOwner', null], ['stickyOwner', null],
        ['visibleOwner', null], ['descOwner', null], ['migrationOwner', null], ['dupOwner', null]
    ]) insertUser(name, level);

    const app = express();
    app.use(express.json());
    app.use('/places', require('../../modules/places/routes/places'));
    app.use('/place-requests', require('../../modules/places/routes/placeRequests'));
    app.use('/users', require('../../modules/accounts/routes/users'));
    app.use('/p', require('../../modules/places/routes/placeShare'));
    server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, url, who, body) => {
        const headers = { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) };
        const response = await fetch(base + url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* 分享页等不是 JSON */ }
        return { status: response.status, body: json, text };
    };
    const create = async (who, fields) => {
        const body = {
            name: '测试面馆',
            description: '招牌牛肉面，汤底浓郁，人均二十元，工作日中午不用排队',
            latitude: 23.2,
            longitude: 113.2,
            ...fields
        };
        const res = await call('POST', '/places', who, body);
        return res;
    };

    // =======================================================================
    // 1. 描述字数：转纯文字后去掉空白、标点、符号（含 emoji/零宽/变体选择符），按码点计
    // =======================================================================
    await test('描述字数：Markdown/HTML 去符号后按码点计数，14/15 字边界', async () => {
        const { placeDescriptionLength, checkPlaceDescriptionMinLength, PLACE_DESCRIPTION_MIN_LENGTH } = placeService;
        assert.equal(PLACE_DESCRIPTION_MIN_LENGTH, 15);
        const cases = [
            [null, 0], ['', 0], ['   ', 0], ['好吃！'.repeat(7), 14],
            ['a'.repeat(15), 15], ['a'.repeat(14), 14],
            ['好吃'.repeat(7) + '好', 15],
            ['**牛肉面**很好吃，汤底浓', 9],
            ['<p>招牌</p>', 2],
            ['<p>' + '好'.repeat(15) + '</p>', 15],
            ['a\u200bb\ufe0f', 2],
            ['👨‍👩‍👧 ❤️', 0],
            ['😋'.repeat(20), 0],
            ['Ramen 很好吃', 8],
            ['示例描述：饭堂三楼，两荤一素十二元', 15],
            ['\u200b\u200c\u200d\ufeff\ufe0e\ufe0f', 0],
            ['。。。，、！？', 0]
        ];
        for (const [text, expected] of cases) {
            assert.equal(placeDescriptionLength(text), expected, `length of ${JSON.stringify(text)}`);
        }
        assert.match(checkPlaceDescriptionMinLength('好吃！'.repeat(7)).error, /不算空格、标点和表情/);
        assert.equal(checkPlaceDescriptionMinLength('a'.repeat(15)), null);
        assert.equal(checkPlaceDescriptionMinLength('a'.repeat(14)).error.includes('至少写 15 个字'), true);
    });

    // =======================================================================
    // 2. POST /places 的硬校验
    // =======================================================================
    await test('POST /places：14 个有效字被 400 拦截，恰好 15 个可通过', async () => {
        const tooShort = await create('owner', { name: '短描述面馆', description: '好吃！'.repeat(7) });
        assert.equal(tooShort.status, 400, tooShort.text);
        assert.match(tooShort.body.error, /不算空格、标点和表情/);
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM Place WHERE name = '短描述面馆'").get().n, 0);

        const exact = await create('owner', {
            name: '恰好十五字面馆',
            description: '好吃'.repeat(7) + '好',
            latitude: 23.201,
            longitude: 113.201
        });
        assert.equal(exact.status, 200, exact.text);
        assert.equal(exact.body.moderation_status, 'checking');
        await settle();
        assert.equal(statusOf(exact.body.id), 'visible');
    });

    // =======================================================================
    // 3. 六类原因、顺序、全国连锁备注
    // =======================================================================
    let allReasons;
    await test('拦截原因按 brief/unrelated/school/chain/harmful/image 顺序返回，全国连锁备注写品牌/字数/图片数', async () => {
        visionFlag = true;
        const beforeChain = calls.chain.length;
        const res = await create('owner', {
            name: '全因店铺',
            description: '好'.repeat(16),
            exterior_images: ['/uploads/all-reasons.jpg'],
            latitude: 23.202,
            longitude: 113.202
        });
        assert.equal(res.status, 200, res.text);
        await settle();
        visionFlag = false;
        assert.equal(statusOf(res.body.id), 'pending');
        assert.equal(jobOf(res.body.id).status, 'flagged');
        const request = openCreate(res.body.id);
        assert.ok(request, 'one pending create request');
        const decision = JSON.parse(request.moderation).decision;
        assert.deepEqual(decision, { flagged: true, reasons: ['brief', 'unrelated', 'school', 'chain', 'harmful', 'image'] });
        assert.match(request.note, /全国连锁店（全因）：描述 16 字，图片 1 张/);
        assert.equal(notified(res.body.id), 0);
        assert.equal(calls.chain.length, beforeChain + 1);
        const stored = chainCheck(res.body.id);
        assert.deepEqual(
            { verdict: stored.verdict, scope: stored.scope, source: stored.source, status: stored.status },
            { verdict: 'chain', scope: 'national', source: 'model', status: 'done' }
        );
        allReasons = res.body.id;
    });

    // =======================================================================
    // 4. 连锁识别器：阈值、regional、品类名、失败
    // =======================================================================
    await test('连锁规则：阈值 0.80 拦下、0.79/regional/品类名放行，识别器失败也放行且不写结论', async () => {
        const boundary = await create('owner', { name: '边界连锁(测试店)', description: '牛肉面加蛋十五块，面条可以选毛细', latitude: 23.203, longitude: 113.203 });
        const low = await create('owner', { name: '低把握连锁(测试店)', description: '炸鸡腿饭十八块，份量很足，出餐也很快', latitude: 23.204, longitude: 113.204 });
        const regional = await create('owner', { name: '点都德(测试店)', description: '虾饺和凤爪不错，周末早茶要排半小时', latitude: 23.205, longitude: 113.205 });
        const categoryName = await create('owner', { name: '兰州拉面(测试店)', description: '牛肉面加蛋十五块，面条可以选毛细', latitude: 23.206, longitude: 113.206 });
        const failed = await create('owner', { name: '故障连锁快餐', description: '炸鸡腿饭十八块，份量很足，出餐也很快', latitude: 23.207, longitude: 113.207 });
        const callsBeforeCategory = calls.chain.filter((name) => name.includes('兰州拉面')).length;
        await settle();
        assert.equal(calls.chain.filter((name) => name.includes('兰州拉面')).length, callsBeforeCategory, 'category name never calls the model');
        assert.equal(statusOf(boundary.body.id), 'pending');
        assert.deepEqual(JSON.parse(openCreate(boundary.body.id).moderation).decision.reasons, ['chain']);
        assert.equal(statusOf(low.body.id), 'visible', '0.79 is below the threshold');
        assert.equal(statusOf(regional.body.id), 'visible', 'regional chains pass');
        assert.equal(statusOf(categoryName.body.id), 'visible', 'chainTagRules category names pass by rule');
        assert.equal(statusOf(failed.body.id), 'visible', 'classifier failure passes');
        assert.equal(chainCheck(failed.body.id), undefined, 'a failed classifier writes no PlaceChainCheck');
        assert.equal(JSON.parse(sql.prepare('SELECT report FROM PlaceModeration WHERE place_id = ?').get(failed.body.id).report).chain.status, 'error');
        const pendingIds = chainTags.selectPendingPlaces({ limit: 1000, now: Date.now() + 3600000 }).map((row) => row.id);
        assert.equal(pendingIds.includes(low.body.id), false, 'stored verdict is not checked again by the tag worker');
        assert.equal(pendingIds.includes(regional.body.id), false, 'regional verdict is stored too');
        assert.equal(pendingIds.includes(failed.body.id), true, 'failed check is left for the tag worker');
    });

    // =======================================================================
    // 5. 创建者字段、计数与权限
    // =======================================================================
    await test('创建者字段：pending+flagged/rejected 的 held/reasons、计数、只有本人可见，管理员也没有', async () => {
        const flagged = seedHidden(users.fieldsOwner, {
            name: '字段连锁店',
            jobStatus: 'flagged',
            source: 'qq_bot',
            report: { version: 2, decision: { flagged: true, reasons: ['chain'] }, text: { status: 'ok', summary: 'AI_ONLY_SECRET_SUMMARY' } }
        });
        const manual = seedHidden(users.fieldsOwner, {
            name: '字段人工店',
            jobStatus: 'manual',
            source: 'web',
            report: { version: 2, decision: { flagged: true, reasons: ['unrelated'], carried_over: true } }
        });
        // rejected 地点：管理员已驳回，申请本身已结束
        const rejectedPlace = insertPlace({ creator: users.fieldsOwner, name: '字段驳回店', status: 'rejected' });
        insertJob(rejectedPlace, { source: 'diary', status: 'rejected', report: { version: 2, decision: { flagged: true, reasons: ['harmful'] } } });
        const visiblePlace = insertPlace({ creator: users.fieldsOwner, name: '字段公开店', status: 'visible' });
        insertJob(visiblePlace, { source: 'web', status: 'passed', report: { version: 2, decision: { flagged: false, reasons: [] } } });

        const me = await call('GET', '/users/me', 'fieldsOwner');
        assert.equal(me.status, 200, me.text);
        assert.equal(me.body.user.attention_place_count, 2, 'AI-held + rejected');
        assert.equal(me.body.user.rejected_place_count, 1, 'rejected only');

        const ownFlagged = await call('GET', `/places/${flagged.placeId}`, 'fieldsOwner');
        assert.equal(ownFlagged.status, 200, ownFlagged.text);
        assert.equal(ownFlagged.body.moderation_held, true);
        assert.deepEqual(ownFlagged.body.moderation_reasons, ['chain']);
        assert.ok('moderation_source' in ownFlagged.body);
        assert.equal(ownFlagged.text.includes('AI_ONLY_SECRET_SUMMARY'), false, 'AI summary never reaches the creator');

        const ownManual = await call('GET', `/places/${manual.placeId}`, 'fieldsOwner');
        assert.deepEqual([ownManual.body.moderation_status, ownManual.body.moderation_held, ownManual.body.moderation_reasons],
            ['pending', false, []]);
        assert.ok('moderation_source' in ownManual.body);
        const ownRejected = await call('GET', `/places/${rejectedPlace}`, 'fieldsOwner');
        assert.deepEqual([ownRejected.body.moderation_status, ownRejected.body.moderation_held, ownRejected.body.moderation_reasons],
            ['rejected', false, []]);
        assert.ok('moderation_source' in ownRejected.body);

        const hiddenByOther = await call('GET', `/places/${flagged.placeId}`, 'other');
        assert.equal(hiddenByOther.status, 404);
        const hiddenByGuest = await call('GET', `/places/${flagged.placeId}`, null);
        assert.equal(hiddenByGuest.status, 404);
        const adminView = await call('GET', `/places/${flagged.placeId}`, 'admin');
        assert.equal(adminView.status, 200);
        for (const key of ['moderation_held', 'moderation_reasons', 'moderation_source']) {
            assert.equal(key in adminView.body, false, `admin must not get ${key}`);
        }
        assert.equal(adminView.text.includes('AI_ONLY_SECRET_SUMMARY'), false);

        const overlay = await call('GET', '/places/overlay', 'fieldsOwner');
        assert.equal(overlay.status, 200, overlay.text);
        const overlayFlagged = overlay.body.own.find((row) => row.id === flagged.placeId);
        const overlayManual = overlay.body.own.find((row) => row.id === manual.placeId);
        const overlayRejected = overlay.body.own.find((row) => row.id === rejectedPlace);
        assert.deepEqual([overlayFlagged.moderation_held, overlayFlagged.moderation_reasons], [true, ['chain']]);
        assert.deepEqual([overlayManual.moderation_held, overlayManual.moderation_reasons], [false, []]);
        assert.deepEqual([overlayRejected.moderation_held, overlayRejected.moderation_reasons], [false, []]);
        for (const row of [overlayFlagged, overlayManual, overlayRejected]) assert.ok('moderation_source' in row);
        assert.equal(overlay.body.own.some((row) => row.id === visiblePlace), false);
        assert.equal(overlay.text.includes('AI_ONLY_SECRET_SUMMARY'), false);

        const selfList = await call('GET', `/users/${users.fieldsOwner}/places`, 'fieldsOwner');
        assert.equal(selfList.status, 200, selfList.text);
        assert.equal(selfList.body.relation.self, true);
        const listedFlagged = selfList.body.places.find((row) => row.id === flagged.placeId);
        assert.deepEqual([listedFlagged.moderation_held, listedFlagged.moderation_reasons], [true, ['chain']]);
        assert.ok('moderation_source' in listedFlagged);
        const otherList = await call('GET', `/users/${users.fieldsOwner}/places`, 'other');
        assert.equal(otherList.body.places.some((row) => row.id === flagged.placeId), false);
        assert.equal(otherList.body.places.some((row) => row.id === manual.placeId), false);
        assert.equal(otherList.body.places.some((row) => row.id === visiblePlace), true);
        assert.equal(otherList.body.places.some((row) => 'moderation_held' in row), false);
        const adminList = await call('GET', `/users/${users.fieldsOwner}/places`, 'admin');
        assert.equal(adminList.body.places.some((row) => row.id === flagged.placeId), false);
        assert.equal(adminList.body.places.some((row) => 'moderation_reasons' in row), false);

        // 只等人工复核的地方：PUT 的返回也要带三项（held false），旧申请撤回、新申请 manual，且不调模型
        const textBefore = calls.text.length;
        const edited = await call('PUT', `/places/${manual.placeId}`, 'fieldsOwner', { description: '新写的描述：汤底浓郁，面条很筋道有嚼劲' });
        assert.equal(edited.status, 200, edited.text);
        assert.deepEqual([edited.body.moderation_status, edited.body.moderation_held, edited.body.moderation_reasons],
            ['pending', false, []]);
        assert.ok('moderation_source' in edited.body);
        assert.equal(requestRow(manual.requestId).status, 'withdrawn');
        const newManualRequest = openCreate(manual.placeId);
        assert.ok(newManualRequest && newManualRequest.id !== manual.requestId);
        assert.equal(jobOf(manual.placeId).status, 'manual');
        assert.equal(calls.text.length, textBefore, 'manual review never calls the model');
    });

    await test('moderation_source：创建者读到 web / qq_bot / diary 的真实来源', async () => {
        const web = seedHidden(users.sourceOwner, { name: '来源网页店', jobStatus: 'manual', source: 'web' });
        const qq = seedHidden(users.sourceOwner, { name: '来源机器人店', jobStatus: 'flagged', source: 'qq_bot' });
        const diary = insertPlace({ creator: users.sourceOwner, name: '来源日记店', status: 'rejected' });
        insertJob(diary, { source: 'diary', status: 'rejected', report: { version: 2, decision: { flagged: true, reasons: ['unrelated'] } } });
        assert.equal((await call('GET', `/places/${web.placeId}`, 'sourceOwner')).body.moderation_source, 'web');
        assert.equal((await call('GET', `/places/${qq.placeId}`, 'sourceOwner')).body.moderation_source, 'qq_bot');
        assert.equal((await call('GET', `/places/${diary}`, 'sourceOwner')).body.moderation_source, 'diary');
        const overlay = await call('GET', '/places/overlay', 'sourceOwner');
        assert.equal(overlay.body.own.find((row) => row.id === qq.placeId).moderation_source, 'qq_bot');
        const list = await call('GET', `/users/${users.sourceOwner}/places`, 'sourceOwner');
        assert.equal(list.body.places.find((row) => row.id === web.placeId).moderation_source, 'web');
    });

    // =======================================================================
    // 6. 被 AI 拦下：撤回旧申请、重新初筛，通过后公开
    // =======================================================================
    await test('被 AI 拦下后修改：旧申请立即撤回，AI 次数未用完则 checking，复查通过后公开并推送', async () => {
        const seeded = seedHidden(users.clearingOwner, {
            name: '可改正面馆',
            jobStatus: 'flagged',
            source: 'web',
            checks: 1,
            report: { version: 2, decision: { flagged: true, reasons: ['unrelated'] } }
        });
        const edited = await call('PUT', `/places/${seeded.placeId}`, 'clearingOwner', { description: '招牌牛肉面，汤底浓郁，人均二十元，工作日中午不用排队' });
        assert.equal(edited.status, 200, edited.text);
        assert.equal(edited.body.moderation_status, 'checking');
        assert.equal(requestRow(seeded.requestId).status, 'withdrawn', 'old request withdrawn immediately');
        assert.equal(openCreate(seeded.placeId), undefined);
        await settle();
        assert.equal(statusOf(seeded.placeId), 'visible');
        assert.equal(jobOf(seeded.placeId).status, 'passed');
        assert.equal(notified(seeded.placeId), 1);
        assert.equal(jobOf(seeded.placeId).checks, 2, 'the re-check counted one more AI use');
    });

    // =======================================================================
    // 7. AI 次数用完：修改转 manual，新申请，不调模型
    // =======================================================================
    await test('AI 次数用完：修改返回 pending，新开 manual 申请，不调用模型；再改也不回 AI', async () => {
        const seeded = seedHidden(users.cappedOwner, {
            name: '次数用完电影院',
            jobStatus: 'flagged',
            source: 'web',
            checks: 4,
            report: { version: 2, decision: { flagged: true, reasons: ['unrelated'] } }
        });
        const textBefore = calls.text.length;
        const chainBefore = calls.chain.length;
        const visionBefore = calls.vision.length;
        const first = await call('PUT', `/places/${seeded.placeId}`, 'cappedOwner', { description: '炭烤生蚝和羊肉串，人均八十元左右' });
        assert.equal(first.status, 200, first.text);
        assert.equal(first.body.moderation_status, 'pending');
        assert.equal(first.body.moderation_held, false);
        assert.equal(requestRow(seeded.requestId).status, 'withdrawn');
        const manualRequest = openCreate(seeded.placeId);
        assert.ok(manualRequest && manualRequest.id !== seeded.requestId);
        assert.match(manualRequest.note, /次数已用完/);
        assert.equal(jobOf(seeded.placeId).status, 'manual');
        assert.deepEqual([calls.text.length, calls.chain.length, calls.vision.length], [textBefore, chainBefore, visionBefore], 'no model call after the limit');
        assert.equal(notified(seeded.placeId), 0);
        assert.equal((await call('GET', '/users/me', 'cappedOwner')).body.user.attention_place_count, 0, 'manual review does not light the red dot');

        const second = await call('PUT', `/places/${seeded.placeId}`, 'cappedOwner', { description: '炭烤生蚝和羊肉串，人均八十元左右，周末要排队' });
        assert.equal(second.body.moderation_status, 'pending');
        assert.equal(requestRow(manualRequest.id).status, 'withdrawn');
        const newer = openCreate(seeded.placeId);
        assert.ok(newer && newer.id !== manualRequest.id);
        assert.equal(jobOf(seeded.placeId).status, 'manual');
        assert.deepEqual([calls.text.length, calls.chain.length], [textBefore, chainBefore], 'still no model call');
    });

    // =======================================================================
    // 8. 只等人工 / 被驳回：不走 AI
    // =======================================================================
    await test('只等人工复核和被驳回的地点：修改后按新内容开 manual 申请，不调模型且不自动公开', async () => {
        const manual = seedHidden(users.manualOwner, {
            name: '只等人工面馆',
            jobStatus: 'manual',
            source: 'web',
            checks: 2,
            report: { version: 2, decision: { flagged: true, reasons: ['unrelated'], carried_over: true } }
        });
        const rejected = insertPlace({ creator: users.rejectedOwner, name: '被驳回面馆', status: 'rejected' });
        const rejectedJob = insertJob(rejected, { source: 'web', status: 'rejected', checks: 1, report: { version: 2, decision: { flagged: true, reasons: ['harmful'] } } });
        assert.equal(openCreate(rejected), undefined);
        const textBefore = calls.text.length;
        const chainBefore = calls.chain.length;

        const manualEdit = await call('PUT', `/places/${manual.placeId}`, 'manualOwner', { description: '新的描述：汤底浓郁，面条筋道，人均二十五元' });
        assert.equal(manualEdit.status, 200, manualEdit.text);
        assert.equal(manualEdit.body.moderation_status, 'pending');
        assert.equal(manualEdit.body.moderation_held, false);
        assert.equal(requestRow(manual.requestId).status, 'withdrawn');
        assert.ok(openCreate(manual.placeId));

        const rejectedEdit = await call('PUT', `/places/${rejected}`, 'rejectedOwner', { description: '新的描述：汤底浓郁，面条筋道，人均二十五元' });
        assert.equal(rejectedEdit.status, 200, rejectedEdit.text);
        assert.equal(rejectedEdit.body.moderation_status, 'pending');
        assert.equal(rejectedEdit.body.moderation_held, false);
        assert.equal(jobOf(rejected).status, 'manual');
        const resubmitted = openCreate(rejected);
        assert.match(resubmitted.note, /驳回后创建者修改，重新提交复核/);
        assert.equal(JSON.parse(resubmitted.proposed).description, '新的描述：汤底浓郁，面条筋道，人均二十五元');
        assert.deepEqual([calls.text.length, calls.chain.length], [textBefore, chainBefore], 'manual/rejected edits never call the model');

        // 之后再改手动的地点：仍然只转人工
        const again = await call('PUT', `/places/${manual.placeId}`, 'manualOwner', { description: '再改一次：汤底更浓，面条筋道，人均二十五元' });
        assert.equal(again.body.moderation_status, 'pending');
        assert.equal(again.body.moderation_held, false);
        assert.ok(openCreate(manual.placeId));
        assert.equal(jobOf(manual.placeId).status, 'manual');
        assert.equal(calls.text.length, textBefore);
        assert.equal(notified(manual.placeId), 0);
        assert.equal(notified(rejected), 0);
        assert.equal(JSON.stringify(rejectedJob).includes('AI_ONLY_SECRET_SUMMARY'), false);
    });

    // =======================================================================
    // 9. 曾判过连锁 / 学校食堂：复查通过也转人工
    // =======================================================================
    await test('曾判连锁/学校食堂：修改后复查通过也转 manual（carried_over），其他原因复查通过公开', async () => {
        const stickyChain = seedHidden(users.stickyOwner, {
            name: '旧连锁店', jobStatus: 'flagged', source: 'web', checks: 1,
            report: { version: 2, decision: { flagged: true, reasons: ['chain'] }, chain: { status: 'ok', verdict: 'chain', scope: 'national', confidence: 0.95, brand: '旧品牌', min_confidence: 0.8 } }
        });
        const stickySchool = seedHidden(users.stickyOwner, {
            name: '旧校园餐室', jobStatus: 'flagged', source: 'web', checks: 1,
            report: { version: 2, decision: { flagged: true, reasons: ['school'] }, text: { status: 'ok', reasons: ['school'] } }
        });
        const otherReason = seedHidden(users.stickyOwner, {
            name: '旧的与美食无关店', jobStatus: 'flagged', source: 'web', checks: 1,
            report: { version: 2, decision: { flagged: true, reasons: ['unrelated'] } }
        });
        // 这三个地点的名称都不会让替身判成被拦；描述合规。
        const desc = '新的描述：汤底浓郁，面条筋道，人均二十五元，中午不用排队';
        for (const seeded of [stickyChain, stickySchool, otherReason]) {
            const res = await call('PUT', `/places/${seeded.placeId}`, 'stickyOwner', { description: desc });
            assert.equal(res.status, 200, res.text);
            assert.equal(res.body.moderation_status, 'checking');
            assert.equal(requestRow(seeded.requestId).status, 'withdrawn');
        }
        await settle();
        for (const [seeded, reason, noteText] of [[stickyChain, 'chain', /全国连锁店/], [stickySchool, 'school', /学校食堂/]]) {
            assert.equal(statusOf(seeded.placeId), 'pending', 'sticky places are not published automatically');
            assert.equal(jobOf(seeded.placeId).status, 'manual');
            const request = openCreate(seeded.placeId);
            assert.deepEqual(JSON.parse(request.moderation).decision, { flagged: true, reasons: [reason], carried_over: true });
            assert.match(request.note, noteText);
            assert.equal(notified(seeded.placeId), 0);
            assert.equal((await call('GET', `/places/${seeded.placeId}`, 'stickyOwner')).body.moderation_held, false);
        }
        assert.equal(statusOf(otherReason.placeId), 'visible', 'only chain/school are sticky');
        assert.equal(jobOf(otherReason.placeId).status, 'passed');
        assert.equal(openCreate(otherReason.placeId), undefined);
        assert.equal(notified(otherReason.placeId), 1);
        assert.equal((await call('GET', '/users/me', 'stickyOwner')).body.user.attention_place_count, 0);
    });

    // =======================================================================
    // 10. 已公开地点改名
    // =======================================================================
    await test('已公开地点改名：改成全国连锁返回 202 且地点不变；只改分店后缀不再调用识别器', async () => {
        const branchPlace = insertPlace({ creator: users.visibleOwner, name: '点都德(北京路店)', status: 'visible' });
        const chainCallsBefore = calls.chain.length;
        const branch = await call('PUT', `/places/${branchPlace}`, 'visibleOwner', { name: '点都德(北京路二店)' });
        assert.equal(branch.status, 200, branch.text);
        assert.equal(calls.chain.length, chainCallsBefore, 'only the branch suffix changed: no chain classifier call');
        assert.equal(placeRow(branchPlace).name, '点都德(北京路二店)');

        const toChain = insertPlace({ creator: users.visibleOwner, name: '兰州拉面(天河店)', status: 'visible' });
        const chain = await call('PUT', `/places/${toChain}`, 'visibleOwner', { name: '麦当劳(天河城店)' });
        assert.equal(chain.status, 202, chain.text);
        assert.deepEqual([chain.body.pending_review, chain.body.reasons], [true, ['chain']]);
        assert.equal(placeRow(toChain).name, '兰州拉面(天河店)', 'the visible place keeps its old name');
        assert.equal(statusOf(toChain), 'visible');
        const request = sql.prepare("SELECT * FROM PlaceRequest WHERE place_id = ? AND status = 'pending' AND request_type = 'modify' ORDER BY id DESC").get(toChain);
        assert.ok(request);
        assert.equal(JSON.parse(request.proposed).name, '麦当劳(天河城店)');
        assert.deepEqual(JSON.parse(request.moderation).decision.reasons, ['chain']);
        assert.equal(notified(toChain), 0);
    });

    // =======================================================================
    // 11. 编辑/修改申请只在描述改动时检查；批准不检查
    // =======================================================================
    await test('描述检查只针对新增或改动：未改动的短描述可保存；修改申请和批准不被字数拦住', async () => {
        const legacy = insertPlace({ creator: users.descOwner, name: '老店无描述', description: '', status: 'visible' });
        const rename = await call('PUT', `/places/${legacy}`, 'descOwner', { name: '老店新名' });
        assert.equal(rename.status, 200, rename.text);
        const tooShort = await call('PUT', `/places/${legacy}`, 'descOwner', { description: '好吃！'.repeat(7) });
        assert.equal(tooShort.status, 400, tooShort.text);
        assert.match(tooShort.body.error, /不算空格、标点和表情/);
        const same = await call('PUT', `/places/${legacy}`, 'descOwner', { description: '', per_person_cost: 30 });
        assert.equal(same.status, 200, same.text);
        assert.equal(placeRow(legacy).per_person_cost, 30);

        const requestOk = await call('POST', `/places/${legacy}/requests`, 'other', { proposed: { name: '申请改的名字' }, no_experience: true });
        assert.equal(requestOk.status, 201, requestOk.text);
        const requestShort = await call('POST', `/places/${legacy}/requests`, 'other', { proposed: { description: '好吃！'.repeat(7) }, no_experience: true });
        assert.equal(requestShort.status, 400, requestShort.text);
        assert.match(requestShort.body.error, /不算空格、标点和表情/);
        const requestSame = await call('POST', `/places/${legacy}/requests`, 'other', { proposed: { description: '' }, no_experience: true });
        assert.equal(requestSame.status, 201, requestSame.text);

        // 直接塞一条历史申请（描述只有 1 个字），批准时不应做 15 字校验
        const approvalPlace = insertPlace({ creator: users.descOwner, name: '待批准短描述店', status: 'visible' });
        const info = sql.prepare(`INSERT INTO PlaceRequest (place_id, requester_id, proposed, note, status, request_type)
            VALUES (?, ?, ?, '历史修改申请', 'pending', 'modify')`).run(approvalPlace, users.other, JSON.stringify({ description: '短' }));
        const approve = await call('POST', `/place-requests/${Number(info.lastInsertRowid)}/review`, 'admin', { action: 'approve' });
        assert.equal(approve.status, 200, approve.text);
        assert.equal(placeRow(approvalPlace).description, '短');
    });

    // =======================================================================
    // 12. QQ 机器人、日记标记、打卡补充
    // =======================================================================
    await test('QQ 机器人预填拒绝短描述；日记标记和打卡补充描述不因 15 字被拦', async () => {
        const shortPrefill = placeConversation.normalizePrefill({ name: 'QQ小馆', description: '好吃！'.repeat(7) });
        assert.equal(shortPrefill.description, undefined, 'QQ prefill drops a description below 15 effective chars');
        const exactPrefill = placeConversation.normalizePrefill({ name: 'QQ小馆', description: '好吃'.repeat(7) + '好' });
        assert.equal(exactPrefill.description, '好吃'.repeat(7) + '好');
        assert.match(placeService.validateNewPlace({
            name: 'QQ小馆', description: '好吃！'.repeat(7), latitude: 23.3, longitude: 113.3
        }).error, /不算空格、标点和表情/);

        // 日记标记：描述为空，diary 来源不判 brief，其他检查放行
        const diary = insertPlace({ creator: users.owner, name: '日记里的机厅标记', description: '', status: 'checking' });
        moderation.registerNewPlaceSync(diary, users.owner, 'diary');
        textHandler = () => ({ flagged: true, reasons: ['brief'], confidence: 1, summary: '空描述' });
        const diaryResult = await moderation.moderatePlace(diary);
        textHandler = null;
        assert.equal(diaryResult, 'visible');
        const diaryReport = JSON.parse(jobOf(diary).report);
        assert.equal(diaryReport.rule.brief, false);
        assert.deepEqual(diaryReport.decision.reasons, []);

        // 打卡补充：只有一两个字的补充描述由管理员批准时直接合并，不做新增地点的 15 字校验
        const checkinPlace = insertPlace({ creator: users.other, name: '打卡补充面馆', description: '原来的描述：汤底浓郁，面条筋道，人均二十五元', status: 'visible' });
        const checkinId = randomUUID();
        const requestInfo = sql.prepare(`INSERT INTO PlaceRequest (place_id, requester_id, proposed, note, status, request_type, submitted_at_ms)
            VALUES (?, ?, ?, '打卡补充描述', 'pending', 'check_in', ?)`).run(checkinPlace, users.other, JSON.stringify({ description: '短' }), Date.now());
        const requestId = Number(requestInfo.lastInsertRowid);
        sql.prepare(`INSERT INTO PlaceCheckIn (id, user_id, place_id, request_id, input_hash, local_day, created_at_ms, companion_id, satiety, score, rating_base_revision)
            VALUES (?, ?, ?, ?, ?, '2026-12-01', ?, 'test-companion', 50, NULL, 0)`).run(
            checkinId, users.other, checkinPlace, `checkin_request_${checkinId}`, 'test-hash', Date.now()
        );
        sql.prepare('INSERT INTO PlaceCheckInRequest (request_id, checkin_id, kind) VALUES (?, ?, ?)').run(requestId, checkinId, 'description');
        const approve = await call('POST', `/place-requests/${requestId}/review`, 'admin', { action: 'approve' });
        assert.equal(approve.status, 200, approve.text);
        assert.match(placeRow(checkinPlace).description, /原来的描述[\s\S]*\n\n短$/);
    });

    // =======================================================================
    // 13. 启动迁移（可重复执行）
    // =======================================================================
    await test('迁移：pending+flagged 且备注为重新提交的改 manual，rejected 的 flagged 改 rejected，重复执行幂等', async () => {
        const matching = seedHidden(users.migrationOwner, {
            name: '迁移重新提交店',
            jobStatus: 'flagged',
            source: 'web',
            checks: 1,
            note: moderation.RESUBMIT_NOTE,
            report: { version: 2, decision: { flagged: true, reasons: ['harmful'] } }
        });
        const rejected = insertPlace({ creator: users.migrationOwner, name: '迁移驳回店', status: 'rejected' });
        insertJob(rejected, { source: 'web', status: 'flagged', checks: 1, report: { version: 2, decision: { flagged: true, reasons: ['unrelated'] } } });
        assert.equal((await call('GET', '/users/me', 'migrationOwner')).body.user.attention_place_count, 2);
        assert.equal((await call('GET', '/users/me', 'migrationOwner')).body.user.rejected_place_count, 1);

        initPlaceModerationSchema(sql);
        assert.equal(jobOf(matching.placeId).status, 'manual');
        assert.equal(jobOf(rejected).status, 'rejected');
        assert.equal(openCreate(matching.placeId).status, 'pending', 'the pending request itself stays');
        assert.equal((await call('GET', '/users/me', 'migrationOwner')).body.user.attention_place_count, 1, 'manual no longer counts as needing attention');
        assert.equal((await call('GET', '/users/me', 'migrationOwner')).body.user.rejected_place_count, 1);

        initPlaceModerationSchema(sql);
        assert.equal(jobOf(matching.placeId).status, 'manual');
        assert.equal(jobOf(rejected).status, 'rejected');
    });

    // =======================================================================
    // 14. 并发重复提交同名同位置
    // =======================================================================
    await test('并发重复提交同名同位置：只成功一个，另一个 409 duplicate_place', async () => {
        const body = {
            name: '并发重复面馆',
            description: '招牌牛肉面，汤底浓郁，人均二十元，工作日中午不用排队',
            latitude: 23.399,
            longitude: 113.399
        };
        const [first, second] = await Promise.all([
            call('POST', '/places', 'dupOwner', body),
            call('POST', '/places', 'dupOwner', body)
        ]);
        assert.deepEqual([first.status, second.status].sort(), [200, 409], `${first.status}/${first.text} vs ${second.status}/${second.text}`);
        const failed = first.status === 409 ? first : second;
        assert.equal(failed.body.code, 'duplicate_place');
        const successful = first.status === 200 ? first : second;
        assert.ok(successful.body.id);
        await settle();
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM Place WHERE name = '并发重复面馆'").get().n, 1);
        assert.equal(statusOf(successful.body.id), 'visible');
    });

    finish();
    moderation.setClientsForTesting(null);
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    if (server) {
        server.closeAllConnections();
        server.close();
    }
    try { sql.close(); } catch (_) { /* already closed */ }
    fs.rmSync(temp, { recursive: true, force: true });
});
