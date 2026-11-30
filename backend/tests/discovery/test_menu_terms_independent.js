'use strict';

// Independent acceptance tests for menu-photo search terms.
//
// Every model / image call below is a local stand-in. The database is a fresh
// temporary SQLite file; backend/data.sqlite is never opened.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-terms-independent-'));
const file = path.join(directory, 'test.sqlite');
process.env.DB_FILE = file;
process.env.LOG_TO_CONSOLE = 'false';
process.env.LOG_TO_FILE = 'false';
process.env.PLACE_MODERATION_ENABLED = 'false';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
process.env.ANTI_SCRAPE_MODE = 'off';
process.env.RATING_ESTIMATE_MODE = 'off';
process.env.RATING_PREDICTION_MODE = 'off';
process.env.MENU_TERM_WORKER = 'true';

require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const sql = db._raw;
require('../../infrastructure/numericAlgorithmClient').compute = async (_name, input) => ({
    summaries: (input.place_ids || []).map((id) => ({
        place_id: id, count: 0, average: null, tier: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0 }
    }))
});

const menu = require('../../modules/discovery/services/menuSearchTerms');
const { writeSearchTerm } = require('../../modules/places/services/placeTags');
const { searchMaterial } = require('../../modules/discovery/services/placeSearchMaterial');
const vectors = require('../../modules/preferences/services/placeVectorService');
const { profileInput, searchProfileInputHash } = require('../../modules/discovery/services/searchProfiles');
const taste = require('../../modules/preferences/services/tasteAxes');
const { fastSearch } = require('../../modules/discovery/services/placeSearch');

const outcomes = [];
async function test(name, fn) {
    reset();
    try {
        await fn();
        outcomes.push({ name, ok: true });
        console.log(`PASS ${name}`);
    } catch (error) {
        outcomes.push({ name, ok: false, error });
        console.error(`FAIL ${name}\n  ${(error && error.stack) || error}`);
    }
}

let nextId = 0;
function reset() {
    sql.pragma('foreign_keys = OFF');
    sql.exec(`
        DELETE FROM PlaceSearchTerm;
        DELETE FROM PlaceSearchProfile;
        DELETE FROM PlaceMenuTermJob;
        UPDATE MenuTermWorkerState SET last_success_at = NULL, last_error_at = NULL, last_error = NULL WHERE id = 1;
        DELETE FROM Place;
    `);
    sql.pragma('foreign_keys = ON');
    nextId = 0;
    for (const [id, name] of [['owner', 'owner']]) {
        sql.prepare('INSERT OR IGNORE INTO User(id, username, password) VALUES (?, ?, ?)').run(id, name, 'x');
    }
    answers.clear();
    calls.length = 0;
    prepares.length = 0;
    failure = null;
}

function place(name, images = [], category = '粤菜') {
    const id = Number(sql.prepare(`INSERT INTO Place(name, category, description, menu_images, creator_id, updated_by,
        updated_time, latitude, longitude, moderation_status)
        VALUES (?, ?, '老街坊开的小店，午市供应现做菜品。', ?, 'owner', 'owner', '2020-01-01', 23, 113, 'visible')`)
        .run(name, category, JSON.stringify(images)).lastInsertRowid);
    nextId = Math.max(nextId, id);
    return id;
}

const answers = new Map();
const calls = [];
const prepares = [];
let failure = null;
let modelFailure = null;
let fakeAvailable = true;
const restoreClients = menu.setMenuTermClients({
    available: () => fakeAvailable,
    prepareImage: async (url) => {
        prepares.push(url);
        if (url.includes('unreadable')) throw new Error('ENOENT: menu photo missing');
        return `data:image/jpeg;base64,${Buffer.from(url).toString('base64')}`;
    },
    vision: async ({ images }) => {
        assert.equal(images.length, 1, 'one image per model call');
        const url = Buffer.from(images[0].split(',')[1], 'base64').toString();
        calls.push(url);
        if (failure) throw failure;
        if (modelFailure) throw modelFailure;
        if (url.includes('garbled')) return { dishes: 'not-an-array' };
        return { dishes: answers.get(url) || [] };
    }
});

const terms = (id) => sql.prepare("SELECT term FROM PlaceSearchTerm WHERE place_id = ? AND source = 'menu' AND removed_at IS NULL ORDER BY term")
    .all(id).map((row) => row.term);
const job = (key) => sql.prepare('SELECT * FROM PlaceMenuTermJob WHERE image_key = ?').get(key);
const jobCount = () => sql.prepare('SELECT COUNT(*) AS count FROM PlaceMenuTermJob').get().count;
const setMenu = (id, images) => sql.prepare('UPDATE Place SET menu_images = ? WHERE id = ?').run(JSON.stringify(images), id);
const runRound = (options = {}) => menu.runMenuTermRound({ database: sql, limit: 20, ...options });

async function testKeyAndCleaning() {
    assert.equal(menu.menuImageKey('/uploads/menu-01.jpg'), 'menu-01.jpg');
    assert.equal(menu.menuImageKey('https://cdn.example.test/food/menu-01.jpg'), 'menu-01.jpg');
    assert.equal(menu.menuImageKey('https://cdn.example.test/food/menu-01.jpg?x-oss-process=image/resize'), 'menu-01.jpg');
    assert.equal(menu.menuImageKey(''), null);

    assert.deepEqual(menu.cleanMenuTerms([
        '「白切鸡」', '白切鸡 28', '白切鸡', '白饭', '可乐', '雪碧', '矿泉水', '茶水',
        '红烧肉28元', '排骨¥32', '套餐A1', '12', '   ', 7, '这是一个超过八个汉字的菜名',
        '干炒牛河。', '干炒牛河', '冰镇柠檬茶'
    ]), ['白切鸡', '红烧肉', '排骨', '套餐A1', '干炒牛河', '冰镇柠檬茶']);
    assert.equal(menu.cleanMenuTerms(Array.from({ length: 40 }, (_, index) => `菜${index}`)).length, menu.TERMS_PER_IMAGE);
}

async function testExtractionAndUrlMove() {
    const shop = place('甲店', ['/uploads/m1.jpg', 'https://cdn.example.test/food/m2.jpg']);
    answers.set('/uploads/m1.jpg', ['蜜汁叉烧', '白切鸡', '米饭', '烧鹅']);
    answers.set('https://cdn.example.test/food/m2.jpg', ['白切鸡', '例汤', '粤菜']);
    const first = await runRound();
    assert.equal(first.status, 'ok');
    assert.equal(first.done, 2);
    assert.equal(first.selected, 2);
    assert.deepEqual(terms(shop), ['例汤', '烧鹅', '白切鸡', '蜜汁叉烧'].sort());
    assert.equal(job('m1.jpg').status, 'done');
    assert.equal(job('m2.jpg').status, 'done');
    assert.equal(prepares.length, 2);
    assert.equal(calls.length, 2);

    // Same images at new origins: no second extraction, no new job row.
    calls.length = 0;
    prepares.length = 0;
    setMenu(shop, ['https://cdn.example.test/food/m1.jpg', '/uploads/m2.jpg?x-oss-process=image/resize']);
    const second = await runRound();
    assert.equal(second.selected, 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(prepares, []);
    assert.equal(jobCount(), 2);
    assert.deepEqual(terms(shop), ['例汤', '烧鹅', '白切鸡', '蜜汁叉烧'].sort());

    // The returned material places menu terms only in the profile description.
    const material = searchMaterial(sql.prepare('SELECT * FROM Place WHERE id = ?').get(shop), sql);
    assert.ok(material.profileDescription.includes('蜜汁叉烧'));
    assert.ok(!material.searchCategoryText.includes('蜜汁叉烧'));
    assert.equal(sql.prepare('SELECT category FROM Place WHERE id = ?').get(shop).category, '粤菜');

    // A normal place without menu terms keeps byte-identical AI inputs.
    const plain = place('没有菜单的店', []);
    const before = (() => {
        const row = sql.prepare('SELECT * FROM Place WHERE id = ?').get(plain);
        return {
            vector: vectors.formulatePlaceText(row),
            fingerprint: vectors.semanticFingerprint(row),
            profile: searchProfileInputHash(profileInput(row)),
            taste: taste.classificationInputHash(row)
        };
    })();
    await runRound();
    const after = sql.prepare('SELECT * FROM Place WHERE id = ?').get(plain);
    assert.equal(vectors.formulatePlaceText(after), before.vector);
    assert.equal(vectors.semanticFingerprint(after), before.fingerprint);
    assert.equal(searchProfileInputHash(profileInput(after)), before.profile);
    assert.equal(taste.classificationInputHash(after), before.taste);
    assert.equal(terms(plain).length, 0);

    // Menu terms change the search-profile and taste inputs, never the vector text.
    const fingerprintShop = place('菜单指纹店', ['/uploads/fp.jpg']);
    answers.set('/uploads/fp.jpg', ['黑椒牛仔骨']);
    const fingerprintBefore = (() => {
        const row = sql.prepare('SELECT * FROM Place WHERE id = ?').get(fingerprintShop);
        return {
            vector: vectors.formulatePlaceText(row),
            profile: searchProfileInputHash(profileInput(row)),
            taste: taste.classificationInputHash(row)
        };
    })();
    await runRound();
    const fingerprintAfter = sql.prepare('SELECT * FROM Place WHERE id = ?').get(fingerprintShop);
    assert.equal(vectors.formulatePlaceText(fingerprintAfter), fingerprintBefore.vector);
    assert.notEqual(searchProfileInputHash(profileInput(fingerprintAfter)), fingerprintBefore.profile);
    assert.notEqual(taste.classificationInputHash(fingerprintAfter), fingerprintBefore.taste);
    assert.ok(terms(fingerprintShop).includes('黑椒牛仔骨'));
}

async function testReplacementDeletionAndExclusions() {
    const shop = place('乙店', ['/uploads/r1.jpg', '/uploads/r2.jpg']);
    answers.set('/uploads/r1.jpg', ['烧鹅', '叉烧', '公开分类词', '管理保留词', '标签保留词', '已删菜']);
    answers.set('/uploads/r2.jpg', ['白切鸡', '叉烧']);
    // Active tag/admin terms and one soft-deleted menu term win over extraction.
    writeSearchTerm(sql, shop, '管理保留词', 'admin', 'admin');
    writeSearchTerm(sql, shop, '标签保留词', 'tag', 'owner');
    sql.prepare("INSERT INTO PlaceSearchTerm(place_id, term, source, removed_at, removed_by) VALUES (?, '已删菜', 'menu', CURRENT_TIMESTAMP, 'admin')")
        .run(shop);
    sql.prepare("UPDATE Place SET category = '粤菜, 公开分类词' WHERE id = ?").run(shop);
    await runRound();
    assert.deepEqual(terms(shop), ['叉烧', '烧鹅', '白切鸡'].sort());
    assert.equal(terms(shop).includes('公开分类词'), false);
    assert.equal(terms(shop).includes('已删菜'), false);
    assert.equal(sql.prepare("SELECT source FROM PlaceSearchTerm WHERE place_id = ? AND term = '管理保留词'").get(shop).source, 'admin');
    assert.equal(sql.prepare("SELECT source FROM PlaceSearchTerm WHERE place_id = ? AND term = '标签保留词'").get(shop).source, 'tag');

    // Replacing a photo removes the terms that only that photo supplied.
    answers.set('/uploads/r3.jpg', ['干炒牛河']);
    setMenu(shop, ['/uploads/r1.jpg', '/uploads/r3.jpg']);
    await runRound();
    assert.deepEqual(terms(shop), ['叉烧', '干炒牛河', '烧鹅'].sort());

    // Removing all photos clears the menu terms.
    setMenu(shop, []);
    await runRound();
    assert.deepEqual(terms(shop), []);

    // A different public place using the same file name shares one job.
    const first = place('丙店一', ['/uploads/shared.jpg']);
    const second = place('丙店二', ['https://cdn.example.test/food/shared.jpg']);
    answers.set('/uploads/shared.jpg', ['云吞面']);
    answers.set('https://cdn.example.test/food/shared.jpg', ['云吞面']);
    calls.length = 0;
    await runRound();
    assert.equal(calls.filter((url) => url.includes('shared')).length, 1);
    assert.deepEqual(terms(first), ['云吞面']);
    assert.deepEqual(terms(second), ['云吞面']);
}

async function testPerPlaceCap() {
    const shop = place('丁店', ['/uploads/c1.jpg', '/uploads/c2.jpg']);
    answers.set('/uploads/c1.jpg', Array.from({ length: 25 }, (_, index) => `菜${String(index).padStart(2, '0')}`));
    answers.set('/uploads/c2.jpg', ['菜24', '菜24', '菜23', '额外菜']);
    await runRound();
    const list = terms(shop);
    assert.equal(list.length, menu.TERMS_PER_PLACE);
    assert.ok(list.includes('菜24'), 'a dish appearing on two photos ranks first');
    assert.ok(!list.includes('菜22'), 'the lowest-ranked items are dropped');
}

async function testPerImageRetries() {
    const shop = place('戊店', ['/uploads/unreadable-a.jpg', '/uploads/garbled-a.jpg', '/uploads/good-a.jpg']);
    answers.set('/uploads/good-a.jpg', ['煲仔饭']);
    let now = Date.now();
    let round = await runRound({ now });
    assert.equal(round.status, 'ok');
    assert.deepEqual(terms(shop), ['煲仔饭']);
    assert.equal(job('unreadable-a.jpg').status, 'error');
    assert.equal(job('unreadable-a.jpg').attempts, 1);
    assert.ok(job('unreadable-a.jpg').next_retry_at > now);
    assert.equal(job('garbled-a.jpg').status, 'error');
    assert.equal(job('garbled-a.jpg').attempts, 1);

    calls.length = 0;
    round = await runRound({ now });
    assert.ok(!calls.includes('/uploads/garbled-a.jpg'), 'no retry before next_retry_at');
    assert.equal(round.selected, 0);

    now += 10 * 60_000 + 1;
    round = await runRound({ now });
    assert.equal(job('garbled-a.jpg').attempts, 2);
    assert.equal(job('unreadable-a.jpg').attempts, 2);
    assert.equal(round.failed, 2);

    now += 60 * 60_000 + 1;
    await runRound({ now });
    assert.equal(job('unreadable-a.jpg').attempts, 3);
    assert.equal(job('garbled-a.jpg').attempts, 3);
    now += 24 * 60 * 60_000;
    round = await runRound({ now });
    assert.equal(round.selected, 0, 'no automatic retry after three attempts');
    assert.equal(job('unreadable-a.jpg').attempts, 3);
    assert.equal(job('garbled-a.jpg').attempts, 3);
}

async function testGlobalFailureDoesNotCount() {
    const shop = place('己店', ['/uploads/global-a.jpg', '/uploads/global-b.jpg']);
    answers.set('/uploads/global-a.jpg', ['肠粉']);
    failure = Object.assign(new Error('Insufficient Balance'), { code: 'upstream_http_error', httpStatus: 402 });
    let round = await runRound();
    assert.equal(round.status, 'failed');
    assert.equal(job('global-a.jpg').status, 'pending');
    assert.equal(job('global-a.jpg').attempts, 0);
    assert.equal(job('global-b.jpg').status, 'pending');
    assert.match(sql.prepare('SELECT last_error FROM MenuTermWorkerState WHERE id = 1').get().last_error, /Balance/);
    assert.deepEqual(terms(shop), []);

    failure = null;
    answers.set('/uploads/global-a.jpg', ['肠粉']);
    round = await runRound();
    assert.equal(round.status, 'ok');
    assert.ok(terms(shop).includes('肠粉'));
    assert.ok(sql.prepare('SELECT last_success_at FROM MenuTermWorkerState WHERE id = 1').get().last_success_at);
}

async function testWorkerSwitch() {
    fakeAvailable = true;
    process.env.MENU_TERM_WORKER = 'false';
    let stopped = menu.startMenuTermWorker({ database: sql });
    stopped();
    assert.equal(menu.readConfig().enabled, false);
    process.env.MENU_TERM_WORKER = 'true';
    assert.equal(menu.readConfig().enabled, true);
    // The call may schedule a timer when enabled; stop it immediately.
    stopped = menu.startMenuTermWorker({ database: sql });
    stopped();
    fakeAvailable = false;
    assert.equal((await runRound()).status, 'skipped');
    fakeAvailable = true;
}

function runBackfill(args, env) {
    const stdoutFile = path.join(directory, `backfill-${Math.random().toString(16).slice(2)}.out`);
    const stderrFile = `${stdoutFile}.err`;
    const stdoutFd = fs.openSync(stdoutFile, 'w');
    const stderrFd = fs.openSync(stderrFile, 'w');
    let result;
    try {
        result = spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/discovery/backfill_menu_terms.js'), ...args], {
            cwd: path.resolve(__dirname, '../..'), env, stdio: ['ignore', stdoutFd, stderrFd], timeout: 30_000
        });
    } finally {
        fs.closeSync(stdoutFd);
        fs.closeSync(stderrFd);
    }
    return {
        status: result.status, signal: result.signal, error: result.error,
        stdout: fs.readFileSync(stdoutFile, 'utf8'), stderr: fs.readFileSync(stderrFile, 'utf8')
    };
}

async function testBackfillPreviewDoesNotWrite() {
    const shop = place('庚店', ['/uploads/backfill-01.jpg']);
    await runRound();
    const beforeJobs = jobCount();
    const beforeTerms = terms(shop);
    const result = runBackfill(['--db', file], { ...process.env, MENU_TERM_WORKER: 'true' });
    assert.equal(result.status, 0, JSON.stringify(result));
    assert.match(result.stdout, /"type":"preview"/);
    assert.match(result.stdout, /只预览/);
    assert.equal(jobCount(), beforeJobs);
    assert.deepEqual(terms(shop), beforeTerms);
}

const cases = [
    ['menu image keys and term cleaning cover punctuation, prices and stopwords', testKeyAndCleaning],
    ['image extraction caches by file name and only feeds the profile description', testExtractionAndUrlMove],
    ['photo replacement, deletion and exclusions are reconciled', testReplacementDeletionAndExclusions],
    ['one place gets at most 20 terms ordered by occurrence', testPerPlaceCap],
    ['per-image failures retry three times and stop', testPerImageRetries],
    ['global failures do not consume attempts and recover later', testGlobalFailureDoesNotCount],
    ['MENU_TERM_WORKER=false disables the worker', testWorkerSwitch],
    ['backfill script defaults to a read-only preview', testBackfillPreviewDoesNotWrite]
];

async function main() {
    init();
    reset();
    try {
        for (const [name, fn] of cases) await test(name, fn);
    } finally {
        restoreClients();
    }
    const failed = outcomes.filter((outcome) => !outcome.ok);
    console.log(`\n${outcomes.length - failed.length} passed, ${failed.length} failed`);
    if (failed.length) {
        for (const outcome of failed) console.error(`- ${outcome.name}: ${(outcome.error && outcome.error.message) || outcome.error}`);
        process.exitCode = 1;
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    try { sql.close(); } catch { /* already closed */ }
    fs.rmSync(directory, { recursive: true, force: true });
});
