'use strict';

// 菜单照片抽菜名（modules/discovery/services/menuSearchTerms.js）：npm run test:menu-terms
// 模型与读图都用替身，不调真实接口。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-terms-'));
const file = path.join(directory, 'test.sqlite');
Object.assign(process.env, { DB_FILE: file, LOG_TO_CONSOLE: 'false', LOG_TO_FILE: 'false', PLACE_MODERATION_ENABLED: 'false',
    DEEPSEEK_API_KEY: '', SILICONFLOW_API_KEY: '', ANTI_SCRAPE_MODE: 'off', RATING_ESTIMATE_MODE: 'off', RATING_PREDICTION_MODE: 'off',
    MENU_TERM_WORKER: 'true' });
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const sql = db._raw;
// 基础搜索先取评价汇总（私有计算服务）：替身返回空汇总
require('../../infrastructure/numericAlgorithmClient').compute = async (_name, input) => ({
    summaries: (input.place_ids || []).map((id) => ({ place_id: id, count: 0, average: null, tier: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0 } }))
});

const menu = require('../../modules/discovery/services/menuSearchTerms');
const { searchMaterial } = require('../../modules/discovery/services/placeSearchMaterial');
const { profileInput, searchProfileInputHash } = require('../../modules/discovery/services/searchProfiles');
const vectors = require('../../modules/preferences/services/placeVectorService');
const taste = require('../../modules/preferences/services/tasteAxes');
const { writeSearchTerm } = require('../../modules/places/services/placeTags');
const { fastSearch } = require('../../modules/discovery/services/placeSearch');

function place(name, menuImages = [], category = '粤菜') {
    return Number(sql.prepare(`INSERT INTO Place(name, category, description, menu_images, creator_id, updated_by, updated_time, latitude, longitude, moderation_status)
        VALUES(?, ?, '老街坊开的小店，午市人多要排队。', ?, 'owner', 'owner', '2000-01-01', 23, 113, 'visible')`)
        .run(name, category, JSON.stringify(menuImages)).lastInsertRowid);
}
const menuTerms = (id) => sql.prepare("SELECT term FROM PlaceSearchTerm WHERE place_id = ? AND source = 'menu' AND removed_at IS NULL ORDER BY term").all(id).map((row) => row.term);
const job = (key) => sql.prepare('SELECT * FROM PlaceMenuTermJob WHERE image_key = ?').get(key);
const setMenu = (id, images) => sql.prepare('UPDATE Place SET menu_images = ? WHERE id = ?').run(JSON.stringify(images), id);

// 模型替身：按图片地址给菜名；calls 记录每次交给模型的图片
const answers = new Map();
const calls = [];
let failure = null;
function useModel() {
    return menu.setMenuTermClients({
        available: () => true,
        prepareImage: async (url) => {
            if (url.includes('broken')) throw new Error('missing file');
            return `data:image/jpeg;base64,${Buffer.from(url).toString('base64')}`;
        },
        vision: async ({ images }) => {
            assert.equal(images.length, 1, 'one image per model call');
            const url = Buffer.from(images[0].split(',')[1], 'base64').toString();
            calls.push(url);
            if (failure) throw failure;
            if (url.includes('garbled')) return { text: 'not json dishes' };
            return { dishes: answers.get(url) || [] };
        }
    });
}

async function main() {
    await init();
    const restore = useModel();
    try {
        // 清洗：去标点、价格、超长、停用词、重复；只保留字符串
        assert.deepEqual(menu.cleanMenuTerms(['「蜜汁叉烧」', '白切鸡 28', '白切鸡', '米饭', '可乐', '', 3, '这是一个非常非常长的菜名超过八个字', '12', '豉汁排骨¥32']),
            ['蜜汁叉烧', '白切鸡', '豉汁排骨']);
        assert.equal(menu.cleanMenuTerms(Array.from({ length: 50 }, (_, index) => `菜${index}`)).length, menu.TERMS_PER_IMAGE);
        // 缓存键：本地与 OSS 地址的同一张图相同
        assert.equal(menu.menuImageKey('/uploads/abc.jpg'), 'abc.jpg');
        assert.equal(menu.menuImageKey('https://img.example.com/food/abc.jpg?x-oss-process=image/resize'), 'abc.jpg');

        const plain = place('没有菜单的店');
        const before = (() => {
            const shop = sql.prepare('SELECT * FROM Place WHERE id = ?').get(plain);
            return {
                profile: searchProfileInputHash(profileInput(shop)),
                vector: vectors.semanticFingerprint(shop),
                taste: taste.classificationInputHash(shop)
            };
        })();

        const a = place('甲记', ['/uploads/a1.jpg', '/uploads/a2.jpg']);
        answers.set('/uploads/a1.jpg', ['蜜汁叉烧', '白切鸡', '米饭', '烧鹅']);
        answers.set('/uploads/a2.jpg', ['白切鸡', '例汤', '粤菜']);
        let round = await menu.runMenuTermRound({ database: sql, limit: 10 });
        assert.equal(round.status, 'ok');
        assert.equal(round.done, 2);
        assert.deepEqual(menuTerms(a), ['例汤', '烧鹅', '白切鸡', '蜜汁叉烧'].sort(), 'stopwords and the public tag 粤菜 are dropped');
        assert.equal(job('a1.jpg').status, 'done');

        // 没有菜单照片的店：搜索词、档案哈希、向量指纹、口味分类哈希都不变
        const shop = sql.prepare('SELECT * FROM Place WHERE id = ?').get(plain);
        assert.deepEqual(menuTerms(plain), []);
        assert.equal(searchProfileInputHash(profileInput(shop)), before.profile);
        assert.equal(vectors.semanticFingerprint(shop), before.vector);
        assert.equal(taste.classificationInputHash(shop), before.taste);

        // 菜单词只进档案描述，不进分类文字（向量、条件编译的标签表都不受影响）
        const material = searchMaterial(sql.prepare('SELECT * FROM Place WHERE id = ?').get(a), sql);
        assert.ok(material.profileDescription.includes('蜜汁叉烧'));
        assert.ok(!material.searchCategoryText.includes('蜜汁叉烧'));

        // 地址从本地换成 OSS：同一张图不重抽
        calls.length = 0;
        setMenu(a, ['https://img.example.com/food/a1.jpg', '/uploads/a2.jpg']);
        round = await menu.runMenuTermRound({ database: sql, limit: 10 });
        assert.deepEqual(calls, [], 'moved images are not extracted again');
        assert.equal(menuTerms(a).length, 4);

        // 换掉一张照片：旧照片带来的词删掉、新照片的词写入
        answers.set('/uploads/a3.jpg', ['干炒牛河']);
        setMenu(a, ['/uploads/a1.jpg', '/uploads/a3.jpg']);
        await menu.runMenuTermRound({ database: sql, limit: 10 });
        assert.deepEqual(menuTerms(a), ['干炒牛河', '烧鹅', '白切鸡', '蜜汁叉烧'].sort());

        // 管理员删掉的词不会写回；已有的 tag / admin 同名词不被降级
        sql.prepare("UPDATE PlaceSearchTerm SET removed_at = CURRENT_TIMESTAMP, removed_by = 'admin' WHERE place_id = ? AND term = '烧鹅'").run(a);
        sql.transaction(() => writeSearchTerm(sql, a, '干炒牛河', 'admin', 'admin'))();
        menu.syncPlaceMenuTerms(sql);
        assert.deepEqual(menuTerms(a), ['白切鸡', '蜜汁叉烧'].sort());
        assert.equal(sql.prepare("SELECT source FROM PlaceSearchTerm WHERE place_id = ? AND term = '干炒牛河'").get(a).source, 'admin');
        assert.ok(sql.prepare("SELECT removed_at FROM PlaceSearchTerm WHERE place_id = ? AND term = '烧鹅'").get(a).removed_at);

        // 每家最多 20 个：出现次数多的在前
        const b = place('乙记', ['/uploads/b1.jpg', '/uploads/b2.jpg']);
        answers.set('/uploads/b1.jpg', Array.from({ length: 25 }, (_, index) => `乙菜${index}`));
        answers.set('/uploads/b2.jpg', ['乙菜24']);
        await menu.runMenuTermRound({ database: sql, limit: 10 });
        const bTerms = menuTerms(b);
        assert.equal(bTerms.length, menu.TERMS_PER_PLACE);
        assert.ok(bTerms.includes('乙菜24'), 'a dish on two photos ranks first');

        // 照片全删：菜单词清空
        setMenu(b, []);
        await menu.runMenuTermRound({ database: sql, limit: 10 });
        assert.deepEqual(menuTerms(b), []);

        // 单张图的问题：读不到图、输出不对，按次数退避，最多 3 次后不再自动重试；同店其他图照常写回
        const c = place('丙记', ['/uploads/broken.jpg', '/uploads/c1.jpg', '/uploads/garbled.jpg']);
        answers.set('/uploads/c1.jpg', ['煲仔饭']);
        let now = Date.now();
        await menu.runMenuTermRound({ database: sql, limit: 10, now });
        assert.deepEqual(menuTerms(c), ['煲仔饭']);
        assert.equal(job('broken.jpg').status, 'error');
        assert.equal(job('broken.jpg').attempts, 1);
        assert.equal(job('garbled.jpg').attempts, 1);
        assert.ok(job('broken.jpg').next_retry_at > now, 'waits before retrying');
        calls.length = 0;
        await menu.runMenuTermRound({ database: sql, limit: 10, now });
        assert.ok(!calls.includes('/uploads/garbled.jpg'), 'no retry before the delay');
        for (let attempt = 0; attempt < 5; attempt++) {
            now += 24 * 60 * 60_000;
            await menu.runMenuTermRound({ database: sql, limit: 10, now });
        }
        assert.equal(job('garbled.jpg').attempts, menu.MAX_ATTEMPTS, 'stops after three attempts');
        assert.equal(job('broken.jpg').attempts, menu.MAX_ATTEMPTS);

        // 全局问题（余额不足、限流）：整轮停下，不扣次数，记下失败
        const d = place('丁记', ['/uploads/d1.jpg', '/uploads/d2.jpg']);
        failure = Object.assign(new Error('Insufficient Balance'), { code: 'upstream_http_error', httpStatus: 402 });
        round = await menu.runMenuTermRound({ database: sql, limit: 10 });
        assert.equal(round.status, 'failed');
        assert.equal(job('d1.jpg').attempts, 0);
        assert.equal(job('d1.jpg').status, 'pending');
        assert.match(sql.prepare('SELECT last_error FROM MenuTermWorkerState WHERE id = 1').get().last_error, /Balance/);
        failure = null;
        answers.set('/uploads/d1.jpg', ['肠粉']);
        await menu.runMenuTermRound({ database: sql, limit: 10 });
        assert.deepEqual(menuTerms(d), ['肠粉']);

        // 不公开的店不处理
        const hidden = place('戊记', ['/uploads/e1.jpg']);
        sql.prepare("UPDATE Place SET moderation_status = 'pending' WHERE id = ?").run(hidden);
        calls.length = 0;
        await menu.runMenuTermRound({ database: sql, limit: 10 });
        assert.ok(!calls.includes('/uploads/e1.jpg'));

        // 基础搜索：菜单词只认完全相同（权重低于描述），停用词不算
        const results = await fastSearch('肠粉', 10);
        assert.ok(results.some((row) => row.id === d), 'an exact menu dish is found');
        assert.ok(!(await fastSearch('肠', 10)).some((row) => row.id === d), 'partial menu words do not match');

        // 菜单词不出现在公开字段里
        const row = sql.prepare('SELECT * FROM Place WHERE id = ?').get(d);
        assert.ok(!String(row.category).includes('肠粉'));

        // 预览：不写库
        const jobCount = sql.prepare('SELECT COUNT(*) AS count FROM PlaceMenuTermJob').get().count;
        place('己记', ['/uploads/f1.jpg']);
        const preview = menu.pendingMenuImages(sql);
        assert.ok(preview.images >= 1);
        assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM PlaceMenuTermJob').get().count, jobCount, 'preview writes nothing');

        // 开关与配置：关掉或没有模型配置时 worker 不启动
        restore();
        process.env.MENU_TERM_WORKER = 'false';
        const stopDisabled = menu.startMenuTermWorker();
        stopDisabled();
        process.env.MENU_TERM_WORKER = 'true';
        const stopUnconfigured = menu.startMenuTermWorker();
        stopUnconfigured();
        assert.equal((await menu.runMenuTermRound({ database: sql })).status, 'skipped');

        console.log('menu search terms: ok');
    } finally {
        restore();
        db.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
