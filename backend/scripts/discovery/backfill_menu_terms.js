'use strict';

// 菜单照片抽菜名的回填（说明见 modules/discovery/doc/README.md 的菜单照片搜索词）：
//   npm run search:menu-terms -- --db <file> [--limit N] [--concurrency N] [--apply]
// 默认只预览：要抽几张图、涉及几家店、大约调多少次模型（每次一张图），不调模型、不写库。
// --apply 才抽取并写回；遇到余额不足、限流、网络这类全局问题时停下，重跑会从没抽完的图继续。

const { statSync } = require('node:fs');
const { resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { backendPath } = require('../../infrastructure/paths');

async function main() {
    const { values } = parseArgs({ args: process.argv.slice(2), options: {
        db: { type: 'string' }, limit: { type: 'string' }, concurrency: { type: 'string', default: '2' }, apply: { type: 'boolean', default: false }
    } });
    const limit = values.limit === undefined ? Infinity : Number(values.limit);
    if (values.limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) throw new Error('--limit must be a positive integer');
    const concurrency = Number(values.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('--concurrency must be an integer from 1 to 8');
    if (values.db !== undefined) {
        if (!values.db.trim() || !statSync(resolve(values.db)).isFile()) throw new Error('--db must be an existing file');
        process.env.DB_FILE = resolve(values.db);
    }
    require('dotenv').config({ path: backendPath('.env'), quiet: true });
    const { db } = require('../../infrastructure/database');
    const { initMenuTermSchema } = require('../../modules/discovery/services/menuTermSchema');
    const menu = require('../../modules/discovery/services/menuSearchTerms');
    try {
        const sql = db._raw;
        const preview = (() => {
            if (!values.apply) {
                // 预览不建表、不写库：表还不存在时按“都没抽过”算
                const exists = sql.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'PlaceMenuTermJob'").get();
                if (!exists) {
                    const places = menu.menuPlaces(sql);
                    const images = new Set(places.flatMap((place) => place.images.map((image) => image.key)));
                    return { images: images.size, places: places.length, menuPlaces: places.length };
                }
            }
            return menu.pendingMenuImages(sql);
        })();
        const calls = Math.min(preview.images, limit);
        console.log(JSON.stringify({ type: 'preview', ...preview, model_calls: calls, images_per_call: 1 }));
        if (!values.apply) {
            console.log('只预览，没有调用模型、没有写库；加 --apply 开始抽取');
            return;
        }
        const config = menu.readConfig();
        if (!require('../../infrastructure/aiClients').hasDeepseekConfiguration()) throw new Error('DEEPSEEK_API_KEY is not configured');
        if (!sql.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'PlaceSearchTerm'").get()) {
            throw new Error('这个库还没有 PlaceSearchTerm 表：先用新版后端启动一次（init 会建表），再回填');
        }
        initMenuTermSchema(sql);
        const total = { done: 0, failed: 0 };
        let remaining = limit;
        while (remaining > 0) {
            const now = Date.now();
            const places = menu.menuPlaces(sql);
            menu.ensureJobs(sql, places, now);
            const keys = [...new Set(places.flatMap((place) => place.images.map((image) => image.key)))];
            const jobs = menu.dueJobs(sql, keys, now, Math.min(remaining, 20));
            if (!jobs.length) break;
            const result = await menu.processJobs(sql, jobs, { config, now, concurrency });
            total.done += result.done;
            total.failed += result.failed;
            remaining -= jobs.length;
            console.log(JSON.stringify({ type: 'batch', images: jobs.length, done: result.done, failed: result.failed }));
            if (result.globalError) {
                const sync = menu.syncPlaceMenuTerms(sql);
                console.log(JSON.stringify({ type: 'summary', ...total, ...sync }));
                throw new Error(`${result.globalError.message}; rerun to resume`);
            }
        }
        const sync = menu.syncPlaceMenuTerms(sql);
        console.log(JSON.stringify({ type: 'summary', ...total, places_written: sync.places, terms_added: sync.added, terms_removed: sync.removed }));
        if (total.failed) process.exitCode = 1;
    } finally {
        db.close();
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
