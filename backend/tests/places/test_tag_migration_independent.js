'use strict';

// Independent acceptance tests for the bulk tag migration scripts:
//   npm run tags:export -- --db file --out draft.json
//   npm run tags:apply  -- --db file --draft draft.json [--apply]
//   npm run tags:rollback -- --db file --batch id [--apply]
//
// The scripts are executed as child processes against a temporary database. The
// draft deliberately uses a merge with keep_as_term so the name/description rule
// and the rollback "only if the category still equals the new value" rule are
// both exercised.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-migration-independent-'));
const file = path.join(directory, 'migration.sqlite');
const draftFile = path.join(directory, 'draft.json');
const exportFile = path.join(directory, 'export.json');
process.env.DB_FILE = file;
process.env.LOG_TO_CONSOLE = 'false';
process.env.LOG_TO_FILE = 'false';
process.env.PLACE_MODERATION_ENABLED = 'false';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
process.env.JWT_SECRET = 'independent-tag-migration-secret-0123456789abcdef';
process.env.ANTI_SCRAPE_MODE = 'off';
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const sql = db._raw;

const childEnv = { ...process.env };
let stdoutSeq = 0;
function runScript(script, args) {
    const stdoutFile = path.join(directory, `script-${++stdoutSeq}.out`);
    const stderrFile = path.join(directory, `script-${stdoutSeq}.err`);
    const stdoutFd = fs.openSync(stdoutFile, 'w');
    const stderrFd = fs.openSync(stderrFile, 'w');
    let result;
    try {
        result = spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/places', script), ...args], {
            cwd: path.resolve(__dirname, '../..'), env: childEnv, stdio: ['ignore', stdoutFd, stderrFd], timeout: 60_000
        });
    } finally {
        fs.closeSync(stdoutFd);
        fs.closeSync(stderrFd);
    }
    const stdout = fs.readFileSync(stdoutFile, 'utf8');
    const stderr = fs.readFileSync(stderrFile, 'utf8');
    fs.rmSync(stdoutFile, { force: true });
    fs.rmSync(stderrFile, { force: true });
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    let payload = null;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        try { payload = JSON.parse(lines[index]); break; } catch { /* backup line */ }
    }
    return { status: result.status, signal: result.signal, error: result.error, stdout, stderr, payload };
}

function ok(result) {
    assert.equal(result.status, 0, JSON.stringify(result));
    assert.ok(result.payload, `no JSON payload: ${JSON.stringify(result)}`);
    return result.payload;
}

function place(name, category, description = '一间用于迁移验收的小店，供应每日现做菜品。') {
    return Number(sql.prepare(`INSERT INTO Place(name, category, description, latitude, longitude, creator_id, updated_by,
        updated_time, moderation_status) VALUES (?, ?, ?, 23, 113, 'owner', 'owner', '2020-01-01', 'visible')`)
        .run(name, category, description).lastInsertRowid);
}
const row = (id) => sql.prepare('SELECT * FROM Place WHERE id = ?').get(id);
const term = (id, name) => sql.prepare('SELECT * FROM PlaceSearchTerm WHERE place_id = ? AND term = ?').get(id, name);
const category = (name) => sql.prepare('SELECT * FROM Category WHERE name = ?').get(name);
const backupFiles = () => fs.readdirSync(directory).filter((name) => name.includes('.pre-tags-') && name.endsWith('.bak'));

async function main() {
    init();
    sql.prepare("INSERT OR REPLACE INTO User(id, username, password) VALUES ('owner', '迁移验收', 'x')").run();
    const sourceCategory = Number(sql.prepare("INSERT INTO Category(name, status) VALUES ('古早味', 'public')").run().lastInsertRowid);
    const p1 = place('古早味小馆', '古早味, 快餐');
    const p2 = place('普通店铺', '古早味', '古早味的招牌菜在这里也能吃到，每天现做。');
    const p3 = place('第三家店', '古早味', '普通小店，适合验收批量标签迁移流程。');

    // --- export ------------------------------------------------------------
    const exported = ok(runScript('tag_migration.js', ['export', '--db', file, '--out', exportFile]));
    assert.equal(exported.tags > 0, true);
    const draft = JSON.parse(fs.readFileSync(exportFile, 'utf8'));
    assert.equal(draft.version, 1);
    assert.ok(Array.isArray(draft.tags));
    const entry = draft.tags.find((item) => item.name === '古早味');
    assert.ok(entry);
    assert.equal(entry.count, 3);
    assert.equal(entry.in_text, 2, 'the name of p1 and the description of p2 both contain the word');
    assert.equal(entry.action, 'keep');
    assert.deepEqual(entry.samples.map((sample) => sample.place_id).sort((a, b) => a - b), [p1, p2, p3]);
    assert.equal(entry.axes, null);

    fs.writeFileSync(draftFile, JSON.stringify({
        version: 1,
        tags: [{ name: '古早味', action: 'merge', target: '丸子铺', keep_as_term: true }]
    }));

    // --- read-only preview -------------------------------------------------
    const beforePreview = [row(p1), row(p2), row(p3)];
    const preview = ok(runScript('tag_migration.js', ['apply', '--db', file, '--draft', draftFile]));
    assert.equal(preview.preview, true);
    assert.equal(preview.changed_places, 3);
    assert.equal(preview.new_search_terms, 1, 'only p3 has neither the word in its name nor in its description');
    assert.deepEqual([row(p1), row(p2), row(p3)], beforePreview, 'preview writes nothing');
    assert.equal(term(p3, '古早味'), undefined);
    assert.equal(backupFiles().length, 0, 'preview does not create a backup');
    assert.equal(category('古早味').status, 'public');

    // --- apply -------------------------------------------------------------
    const applied = ok(runScript('tag_migration.js', ['apply', '--db', file, '--draft', draftFile, '--apply']));
    assert.equal(applied.preview, false);
    assert.ok(applied.batch_id);
    assert.deepEqual({
        changed_places: applied.changed_places,
        new_search_terms: applied.new_search_terms,
        profile_reextract_places: applied.profile_reextract_places,
        axes_changed_places: applied.axes_changed_places,
        cleared_categories: applied.cleared_categories,
        overflow_places: applied.overflow_places
    }, {
        changed_places: preview.changed_places,
        new_search_terms: preview.new_search_terms,
        profile_reextract_places: preview.profile_reextract_places,
        axes_changed_places: preview.axes_changed_places,
        cleared_categories: preview.cleared_categories,
        overflow_places: preview.overflow_places
    });
    assert.equal(backupFiles().length, 1);
    assert.equal(row(p1).category, '丸子铺, 快餐');
    assert.equal(row(p2).category, '丸子铺');
    assert.equal(row(p3).category, '丸子铺');
    assert.equal(term(p1, '古早味'), undefined, 'name contains the original word');
    assert.equal(term(p2, '古早味'), undefined, 'description contains the original word');
    assert.equal(term(p3, '古早味').source, 'tag', 'neither field contains it, so it is kept as a search term');
    assert.equal(category('古早味').status, 'merged');
    assert.equal(category('古早味').merge_target_id, category('丸子铺').id);
    assert.equal(category('古早味').keep_as_term, 1);
    assert.ok(sql.prepare('SELECT COUNT(*) AS count FROM TagMigrationLog WHERE batch_id = ?').get(applied.batch_id).count >= 3);

    // --- repeated apply is a no-op ----------------------------------------
    const again = ok(runScript('tag_migration.js', ['apply', '--db', file, '--draft', draftFile, '--apply']));
    assert.equal(again.changed_places, 0);
    assert.equal(again.new_search_terms, 0);
    assert.equal(row(p1).category, '丸子铺, 快餐');
    assert.equal(term(p3, '古早味').source, 'tag');

    // --- rollback preview and partial rollback -----------------------------
    const snapshot = [row(p1), row(p2), row(p3)];
    const rollbackPreview = ok(runScript('tag_migration.js', ['rollback', '--db', file, '--batch', applied.batch_id]));
    assert.equal(rollbackPreview.preview, true);
    assert.equal(rollbackPreview.restored_places, 3);
    assert.deepEqual([row(p1), row(p2), row(p3)], snapshot, 'rollback preview writes nothing');
    assert.equal(term(p3, '古早味').source, 'tag');

    // Someone edited p3 after the migration, so rollback must leave it alone.
    sql.prepare("UPDATE Place SET category = '丸子铺, 手写新标签' WHERE id = ?").run(p3);
    const rollback = ok(runScript('tag_migration.js', ['rollback', '--db', file, '--batch', applied.batch_id, '--apply']));
    assert.deepEqual(rollback.skipped_places, [p3]);
    assert.equal(row(p1).category, '古早味, 快餐');
    assert.equal(row(p2).category, '古早味');
    assert.equal(row(p3).category, '丸子铺, 手写新标签');
    assert.equal(term(p1, '古早味'), undefined);
    assert.equal(term(p2, '古早味'), undefined, 'rollback removes the term added by the merge');
    assert.equal(term(p3, '古早味').source, 'tag', 'the skipped place keeps its migration-added term');
    assert.equal(category('古早味').status, 'public');
    assert.equal(category('古早味').merge_target_id, null);
    assert.equal(sourceCategory, category('古早味').id);

    // --- argument validation ----------------------------------------------
    const missingDraft = runScript('tag_migration.js', ['apply', '--db', file]);
    assert.notEqual(missingDraft.status, 0);
    assert.match(missingDraft.stderr, /--draft/);
    const missingBatch = runScript('tag_migration.js', ['rollback', '--db', file]);
    assert.notEqual(missingBatch.status, 0);
    assert.match(missingBatch.stderr, /--batch/);

    console.log('\n1 passed, 0 failed (export / preview / apply / idempotency / rollback / validation phases)');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    try { sql.close(); } catch { /* already closed */ }
    fs.rmSync(directory, { recursive: true, force: true });
});
