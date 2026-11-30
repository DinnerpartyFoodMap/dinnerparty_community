'use strict';

// 标签迁移草稿的 place_tags（按店铺补公开标签）：npm run test:place-tags
// 某个词改成只作搜索词后，原来用它的店各自补上更合适的公开标签；同一个事务、同一份迁移记录，可以回滚。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-place-tags-'));
const file = path.join(directory, 'test.sqlite');
const env = { ...process.env, DB_FILE: file, LOG_TO_CONSOLE: 'false', LOG_TO_FILE: 'false', DEEPSEEK_API_KEY: '', SILICONFLOW_API_KEY: '' };
Object.assign(process.env, { DB_FILE: file, LOG_TO_CONSOLE: 'false', LOG_TO_FILE: 'false', PLACE_MODERATION_ENABLED: 'false' });
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const script = path.join(__dirname, '../../scripts/places/tag_migration.js');
const run = (...args) => execFileSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
const lastJson = (output) => JSON.parse(output.trim().split(/\r?\n/).filter((line) => line.startsWith('{')).at(-1));

async function main() {
    const { db, init } = require('../../infrastructure/database');
    await init();
    const sql = db._raw;
    const insert = sql.prepare(`INSERT INTO Place(name, category, description, creator_id, latitude, longitude, moderation_status)
        VALUES (?, ?, '街坊小店，每天早上开门，中午人多。', 'owner', 23, 113, 'visible')`);
    const porridge = Number(insert.run('粥面小馆', '粤菜, 粥面').lastInsertRowid);
    const soup = Number(insert.run('羊汤馆', '羊肉汤').lastInsertRowid);
    for (const name of ['快餐', '小吃', '粥面', '羊肉汤', '粤菜']) sql.prepare('INSERT OR IGNORE INTO Category(name) VALUES (?)').run(name);
    db.close();

    const draftFile = path.join(directory, 'draft.json');
    const draft = (placeTags) => ({ version: 1, tags: [
        { name: '粥面', action: 'search' }, { name: '羊肉汤', action: 'search' },
        { name: '快餐', action: 'keep' }, { name: '小吃', action: 'keep' }, { name: '粤菜', action: 'keep' }
    ], place_tags: placeTags });
    const write = (value) => fs.writeFileSync(draftFile, JSON.stringify(value));

    // 预览：报告补了几个标签、找不到的店；不写库
    write(draft([{ place_id: porridge, add: ['快餐'] }, { place_id: soup, add: ['小吃'] }, { place_id: 999999, add: ['小吃'] }]));
    const preview = lastJson(run('apply', '--db', file, '--draft', draftFile));
    assert.equal(preview.preview, true);
    assert.equal(preview.place_tags_added, 2);
    assert.deepEqual(preview.place_tags_missing, [999999]);
    let check = new Database(file, { readonly: true });
    assert.equal(check.prepare('SELECT category FROM Place WHERE id=?').get(porridge).category, '粤菜, 粥面', 'preview writes nothing');
    check.close();

    // 标签必须是处理后的公开标签
    write(draft([{ place_id: porridge, add: ['粥面'] }]));
    assert.throws(() => run('apply', '--db', file, '--draft', draftFile), /公开标签/);
    write(draft([{ place_id: 'x', add: ['快餐'] }]));
    assert.throws(() => run('apply', '--db', file, '--draft', draftFile), /place_tags/);

    // 套用：原词变成搜索词，店铺补上公开标签；再跑一次没有新改动
    write(draft([{ place_id: porridge, add: ['快餐'] }, { place_id: soup, add: ['小吃'] }]));
    const applied = lastJson(run('apply', '--db', file, '--draft', draftFile, '--apply'));
    check = new Database(file, { readonly: true });
    assert.equal(check.prepare('SELECT category FROM Place WHERE id=?').get(porridge).category, '粤菜, 快餐');
    assert.equal(check.prepare('SELECT category FROM Place WHERE id=?').get(soup).category, '小吃');
    assert.ok(check.prepare("SELECT 1 FROM PlaceSearchTerm WHERE place_id=? AND term='粥面' AND source='tag'").get(porridge));
    assert.ok(check.prepare("SELECT 1 FROM PlaceSearchTerm WHERE place_id=? AND term='羊肉汤' AND source='tag'").get(soup));
    check.close();
    const again = lastJson(run('apply', '--db', file, '--draft', draftFile));
    assert.equal(again.changed_places, 0, 'running the same draft again changes nothing');
    assert.equal(again.place_tags_added, 0);

    // 回滚：恢复原来的分类
    run('rollback', '--db', file, '--batch', applied.batch_id, '--apply');
    check = new Database(file, { readonly: true });
    assert.equal(check.prepare('SELECT category FROM Place WHERE id=?').get(porridge).category, '粤菜, 粥面');
    assert.equal(check.prepare('SELECT category FROM Place WHERE id=?').get(soup).category, '羊肉汤');
    check.close();

    console.log('tag migration place_tags: ok');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => fs.rmSync(directory, { recursive: true, force: true }));
