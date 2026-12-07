'use strict';

// Independent acceptance checks for the static SQL boundary (test_structure.js).
//
// The real backend is never modified: a source-only copy is made under the
// system temp directory, and every case edits that copy. The copy omits
// node_modules, the SQLite files, uploads, logs, .env and build/backup
// artifacts. Running these checks must never create a database file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const backendRoot = path.resolve(__dirname, '../..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-structure-independent-'));
const copyRoot = path.join(tempRoot, 'backend');
const structureRelative = 'tests/infrastructure/test_structure.js';
const baselineRelative = 'tests/infrastructure/sql_boundary_baseline.json';
const neverUsedDatabase = path.join(tempRoot, 'never-used.sqlite');
process.env.DB_FILE = neverUsedDatabase;

const skippedNames = new Set([
    'node_modules', 'uploads', 'logs', 'backups', 'app-release', '.vscode',
    'data.sqlite', 'data.sqlite-shm', 'data.sqlite-wal',
    'snapshot.sqlite', 'snapshot.sqlite.gz', '.env'
]);

function copyBackend() {
    fs.cpSync(backendRoot, copyRoot, {
        recursive: true,
        filter(source) {
            const name = path.basename(source);
            if (skippedNames.has(name)) return false;
            // Other tests are outside the boundary and may require files from frontend/.
            if (path.dirname(source) === path.join(backendRoot, 'tests') && name !== 'infrastructure') return false;
            if (/^data\.sqlite(?:-|$)/.test(name)) return false;
            if (/^snapshot\.sqlite(?:$|\.)/.test(name)) return false;
            return true;
        }
    });
    // Docs link to files outside backend/; only their existence matters here.
    for (const file of fs.readdirSync(copyRoot, { recursive: true })) {
        if (file.endsWith('.md')) fs.writeFileSync(path.join(copyRoot, file), '');
    }
}

function structurePath(relative = structureRelative) {
    return path.join(copyRoot, relative);
}

function runStructure(args = []) {
    // The harness may not allow piped child stdio (EPERM on named pipes), so
    // send the child's output to a regular file and read it back.
    const logFile = path.join(tempRoot, `structure-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
    const outputFd = fs.openSync(logFile, 'w');
    let result;
    try {
        result = spawnSync(process.execPath, [structurePath(), ...args], {
            cwd: copyRoot,
            stdio: ['ignore', outputFd, outputFd],
            env: {
                ...process.env,
                DB_FILE: neverUsedDatabase,
                LOG_TO_FILE: 'false',
                LOG_TO_CONSOLE: 'false'
            }
        });
    } finally {
        fs.closeSync(outputFd);
    }
    const output = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    fs.rmSync(logFile, { force: true });
    return {
        status: result.status,
        stdout: output,
        stderr: '',
        error: result.error,
        output: result.error ? `${output}\nspawn error: ${result.error.stack || result.error.message}` : output
    };
}

function readBaseline() {
    return JSON.parse(fs.readFileSync(structurePath(baselineRelative), 'utf8'));
}

function writeBaseline(value) {
    fs.writeFileSync(structurePath(baselineRelative), JSON.stringify(value, null, 2) + '\n');
}

function withSource(relative, transform, fn) {
    const file = structurePath(relative);
    const original = fs.readFileSync(file, 'utf8');
    try {
        fs.writeFileSync(file, transform(original));
        return fn();
    } finally {
        fs.writeFileSync(file, original);
    }
}

function withNewSource(relative, content, fn) {
    const file = structurePath(relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    try {
        return fn();
    } finally {
        fs.rmSync(file, { force: true });
    }
}

function withBaseline(mutator, fn) {
    const original = readBaseline();
    try {
        writeBaseline(mutator({ ...original }));
        return fn();
    } finally {
        writeBaseline(original);
    }
}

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

(async () => {
    copyBackend();

    await test('a clean source copy passes and the check opens no database', () => {
        const result = runStructure();
        assert.equal(result.status, 0, result.output);
        assert.match(result.output, /Structure checks passed/);
        assert.equal(fs.existsSync(path.join(copyRoot, 'data.sqlite')), false);
        assert.equal(fs.existsSync(neverUsedDatabase), false);
        assert.deepEqual(
            fs.readdirSync(copyRoot).filter(name => /\.sqlite(?:-|$)/.test(name)),
            []
        );
    });

    await test('a new non-store file with every counted call is reported with its exact count; RegExp.exec is ignored', () => {
        const relative = 'modules/accounts/services/zzz_sql_boundary_probe.js';
        const probe = [
            "const db = { prepare() {}, run() {}, get() {}, all() {}, exec() {}, transaction() {}, pragma() {} };",
            'const _raw = db;',
            'const client = { one() {}, all() {}, run() {}, insert() {}, each() {} };',
            'const tx = client;',
            "const re = /x/; re.exec('x');",
            "db.prepare('SELECT 1');",
            'db.transaction(() => {});',
            "db.pragma('x');",
            "db.exec('SELECT 1');",
            "_raw.exec('SELECT 1');",
            "db.run('x');",
            "db.get('x');",
            "db.all('x');",
            "client.one('x');",
            "client.all('x');",
            "client.run('x');",
            "client.insert('x');",
            "tx.each('x', () => {});",
            ''
        ].join('\n');
        withNewSource(relative, probe, () => {
            const failed = runStructure();
            assert.equal(failed.status, 1, failed.output);
            assert.match(failed.output, new RegExp(`${relative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: baseline 0, actual 13`));
            assert.match(failed.output, /Move new SQL calls into a store/);

            withBaseline(baseline => ({ ...baseline, [relative]: 13 }), () => {
                const passed = runStructure();
                assert.equal(passed.status, 0, passed.output);
            });
        });
    });

    await test('an increase in an existing file names the file and both counts', () => {
        const relative = 'modules/accounts/middleware/auth.js';
        const baseline = readBaseline()[relative];
        assert.ok(baseline > 0);
        withSource(relative, source => `${source}\nclient.one('SELECT 1');\n`, () => {
            const result = runStructure();
            assert.equal(result.status, 1, result.output);
            assert.match(result.output, new RegExp(`${relative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: baseline ${baseline}, actual ${baseline + 1}`));
        });
    });

    await test('a decrease requires --update-sql-baseline; update writes removals but refuses increases', () => {
        const relative = 'modules/accounts/middleware/auth.js';
        withBaseline(baseline => baseline, () => {
            withSource(relative, source => source.replace('db.get(', 'db.get?.('), () => {
                const withoutUpdate = runStructure();
                assert.equal(withoutUpdate.status, 1, withoutUpdate.output);
                assert.match(withoutUpdate.output, new RegExp(`${relative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: baseline 2, actual 1`));
                assert.match(withoutUpdate.output, /--update-sql-baseline/);

                const updated = runStructure(['--update-sql-baseline']);
                assert.equal(updated.status, 0, updated.output);
                assert.equal(readBaseline()[relative], 1);

                withSource(relative, source => `${source}\nclient.one('SELECT 2');\n`, () => {
                    const baselineBefore = readBaseline();
                    const refused = runStructure(['--update-sql-baseline']);
                    assert.equal(refused.status, 1, refused.output);
                    assert.match(refused.output, new RegExp(`${relative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: baseline 1, actual 2`));
                    assert.deepEqual(readBaseline(), baselineBefore, 'an increase must not rewrite the baseline');
                });
            });
        });
    });

    await test('a baseline entry whose file does not exist is reported with file and zero actual', () => {
        const missing = 'modules/accounts/services/__baseline_file_that_does_not_exist.js';
        withBaseline(baseline => ({ ...baseline, [missing]: 4 }), () => {
            const result = runStructure();
            assert.equal(result.status, 1, result.output);
            assert.match(result.output, new RegExp(`${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: baseline 4, actual 0`));
        });
    });

    await test('stores cannot require the database or declare async functions', () => {
        const relative = 'modules/feedback/stores/feedbackStore.js';
        withSource(relative, source => `${source}\nasync function forbiddenAsyncStoreHelper() {}\n`, () => {
            const result = runStructure();
            assert.equal(result.status, 1, result.output);
            assert.match(result.output, /feedbackStore\.js must use synchronous functions/);
        });
        const relativeRequire = ['..', '..', '..', 'infrastructure', 'database'].join('/');
        const requireStatement = 'const database = ' + 'requ' + 'ire' + '(' + JSON.stringify(relativeRequire) + ');\n';
        withSource(relative, source => `${source}\n${requireStatement}`, () => {
            const result = runStructure();
            assert.equal(result.status, 1, result.output);
            assert.match(result.output, /feedbackStore\.js must receive tx from its caller/);
        });
    });

    await test('stores, Schema files and infrastructure are exempt from the per-file SQL counts', () => {
        withSource('modules/feedback/stores/feedbackStore.js', source => `${source}\nclient.one('SELECT 1');\n`, () => {
            const result = runStructure();
            assert.equal(result.status, 0, result.output);
        });
        withSource('modules/feedback/services/feedbackSchema.js', source => `${source}\ndb.prepare('SELECT 1');\n`, () => {
            const result = runStructure();
            assert.equal(result.status, 0, result.output);
        });
        withSource('infrastructure/paths.js', source => `${source}\nfunction __sqlBoundaryProbe() { client.one('SELECT 1'); }\n`, () => {
            const result = runStructure();
            assert.equal(result.status, 0, result.output);
        });
    });

    await test('the copied tree still passes after every case and remains database-free', () => {
        const result = runStructure();
        assert.equal(result.status, 0, result.output);
        assert.equal(fs.existsSync(path.join(copyRoot, 'data.sqlite')), false);
        assert.equal(fs.existsSync(neverUsedDatabase), false);
    });

    const passed = results.filter(item => item.ok).length;
    console.log(`\n${passed}/${results.length} SQL boundary acceptance cases passed.`);
    if (passed !== results.length) {
        for (const item of results.filter(entry => !entry.ok)) {
            console.error(`FAILED: ${item.name}`);
            console.error(String(item.error && item.error.message || item.error));
        }
        process.exitCode = 1;
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
});
