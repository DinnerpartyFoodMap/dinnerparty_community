'use strict';

// Independent acceptance checks for the synchronous SQL client.
//
// Deliberately does not reuse test_sql_client.js: that file already covers the
// happy-path method surface, statement-cache eviction after ALTER, slow/failed
// query field shapes, nested write savepoints, Promise rollback, scope errors,
// legacy raw transactions and the basic warning-mode dedupe. This file fills
// the remaining acceptance gaps: read transactions and their lifetime, work
// return values, per-row callback errors, named parameters, and the warning
// mode's event fields/stack and its interaction with an outer tx.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.DB_SLOW_QUERY_MS = '2000';

const logger = require('../../infrastructure/logger');
const { clientFor, warnOnTransactionMisuse } = require('../../infrastructure/sqlClient');

const insertSql = 'INSERT INTO Item (name) VALUES (?)';
const selectSql = 'SELECT * FROM Item ORDER BY id';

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

function fixture() {
    const raw = new Database(':memory:');
    raw.exec('CREATE TABLE Item (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)');
    return { raw, client: clientFor(raw) };
}

function withLoggerMethod(method, capture) {
    const original = logger[method];
    logger[method] = (...args) => capture.push(args);
    return () => { logger[method] = original; };
}

(async () => {
    await test('a read transaction returns the work value and nested reads are independent savepoints', () => {
        const { raw, client } = fixture();
        try {
            client.insert(insertSql, ['first']);
            client.insert(insertSql, ['second']);
            const value = { marker: 'read-result' };
            const seen = client.read(tx => {
                const outerRows = tx.all(selectSql);
                const innerRows = tx.read(inner => inner.all(selectSql));
                assert.deepEqual(innerRows, outerRows);
                assert.deepEqual(outerRows.map(row => row.name), ['first', 'second']);
                return value;
            });
            assert.equal(seen, value);
            let expired;
            client.read(tx => { expired = tx; });
            assert.throws(() => expired.one(selectSql), /ended/i);
            assert.deepEqual(client.all(selectSql).map(row => row.name), ['first', 'second']);
        } finally {
            raw.close();
        }
    });

    await test('root client and root write are rejected inside read, and the client recovers', () => {
        const { raw, client } = fixture();
        try {
            assert.throws(
                () => client.read(() => { client.one(selectSql); }),
                /transaction.*tx/i
            );
            assert.throws(
                () => client.read(() => client.write(() => {})),
                /transaction.*tx/i
            );
            assert.equal(client.one('SELECT 1 AS value').value, 1);
        } finally {
            raw.close();
        }
    });

    await test('write/read validate the callback and preserve the exact successful return value', () => {
        const { raw, client } = fixture();
        try {
            const value = { nested: [1, 2, 3] };
            assert.equal(client.write(() => value), value);
            assert.equal(client.read(() => value), value);
            assert.throws(() => client.write(null), TypeError);
            assert.throws(() => client.read(undefined), TypeError);
            assert.equal(client.one('SELECT 1 AS value').value, 1);
        } finally {
            raw.close();
        }
    });

    await test('named parameters work for each and non-plain parameter objects are rejected', () => {
        const { raw, client } = fixture();
        try {
            client.insert('INSERT INTO Item (name) VALUES (@name)', { name: 'named' });
            const seen = [];
            const returned = client.each('SELECT name FROM Item WHERE name = @name', { name: 'named' }, row => seen.push(row.name));
            assert.equal(returned, undefined);
            assert.deepEqual(seen, ['named']);

            const bare = Object.create(null);
            bare.name = 'named';
            assert.equal(client.one('SELECT name FROM Item WHERE name = @name', bare).name, 'named');

            class Params { constructor() { this.name = 'named'; } }
            for (const params of [new Params(), () => {}, Symbol('x')]) {
                assert.throws(() => client.one('SELECT 1', params), TypeError);
            }
            assert.throws(() => client.each(selectSql, []), TypeError);
            assert.equal(client.one('SELECT 1 AS ok').ok, 1);
        } finally {
            raw.close();
        }
    });

    await test('a failing each query is logged once with no bindings and leaves the client usable', () => {
        const { raw, client } = fixture();
        const errors = [];
        const restore = withLoggerMethod('error', errors);
        const sql = 'SELECT * FROM MissingTable WHERE name = ?';
        try {
            assert.throws(() => client.each(sql, ['private-value'], () => {
                throw new Error('row callback must not run');
            }), /no such table/i);
            assert.equal(errors.length, 1);
            assert.equal(errors[0][0], 'SQLite query failed');
            assert.deepEqual(Object.keys(errors[0][1]).sort(), ['error', 'event', 'operation', 'sql']);
            assert.equal(errors[0][1].event, 'database.query.failed');
            assert.equal(errors[0][1].operation, 'each');
            assert.equal(errors[0][1].sql, sql);
            assert.equal(String(JSON.stringify(errors[0][1])).includes('private-value'), false);
            assert.equal(client.run('SELECT 1 AS still_usable'), 0);
        } finally {
            restore();
            raw.close();
        }
    });

    await test('warnOnTransactionMisuse logs one event per SQL, with stack and no parameters, and still executes', () => {
        const { raw, client } = fixture();
        const warnings = [];
        const restore = withLoggerMethod('warn', warnings);
        try {
            // Before warning mode is enabled, a missing tx must throw without a warn.
            assert.throws(() => client.write(() => { client.run(insertSql, ['pre-warning']); }), /transaction.*tx/i);
            assert.equal(warnings.length, 0);
            assert.equal(client.one(selectSql), undefined);

            warnOnTransactionMisuse();
            client.write(tx => {
                client.run(insertSql, ['via-root']);
                tx.write(inner => {
                    // Root client and the outer tx are both wrong while the inner tx is current.
                    client.run("INSERT INTO Item (name) VALUES ('root-again')");
                    tx.one(selectSql);
                    inner.run(insertSql, ['via-inner']);
                });
            });
            assert.deepEqual(client.all(selectSql).map(row => row.name), ['via-root', 'root-again', 'via-inner']);
            assert.equal(warnings.length, 3);

            const fields = warnings.map(([, entry]) => entry);
            assert.deepEqual(fields.map(entry => entry.operation).sort(), ['one', 'run', 'run']);
            assert.deepEqual(
                fields.map(entry => entry.sql).sort(),
                [insertSql, "INSERT INTO Item (name) VALUES ('root-again')", selectSql].sort()
            );
            for (const entry of fields) {
                assert.equal(entry.event, 'database.transaction.misuse');
                assert.match(entry.stack, /test_sql_client_independent\.js/);
                assert.equal(Object.prototype.hasOwnProperty.call(entry, 'params'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(entry, 'args'), false);
                assert.equal(JSON.stringify(entry).includes('via-root'), false);
            }
        } finally {
            restore();
            raw.close();
        }
    });

    await test('index.js enables transaction-misuse warning mode at startup', () => {
        const source = fs.readFileSync(path.join(__dirname, '../../index.js'), 'utf8');
        assert.match(source, /require\(['"]\.\/infrastructure\/sqlClient['"]\)/);
        assert.match(source, /warnOnTransactionMisuse\s*\(\s*\)/);
    });

    const passed = results.filter(item => item.ok).length;
    console.log(`\n${passed}/${results.length} SQL client acceptance cases passed.`);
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
});
