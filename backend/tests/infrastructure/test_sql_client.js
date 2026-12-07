const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.DB_SLOW_QUERY_MS = '10';

const logger = require('../../infrastructure/logger');
const { clientFor, warnOnTransactionMisuse } = require('../../infrastructure/sqlClient');

const insertSql = 'INSERT INTO Item (name) VALUES (?)';
const selectSql = 'SELECT * FROM Item ORDER BY id';

function fixture(t) {
    const raw = new Database(':memory:');
    t.after(() => raw.close());
    raw.exec('CREATE TABLE Item (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)');
    const client = clientFor(raw);
    const names = () => client.all(selectSql).map(row => row.name);
    return { raw, client, names };
}

test('client methods bind parameters and report rows, changes and inserted ids', t => {
    const { raw, client } = fixture(t);
    assert.equal(clientFor(raw), client);
    assert.notEqual(clientFor(new Database(':memory:').close()), client);
    assert.equal(client.one(selectSql), undefined);
    assert.deepEqual(client.all(selectSql), []);
    assert.equal(client.insert(insertSql, ['a']), 1);
    assert.equal(client.insert('INSERT OR IGNORE INTO Item (name) VALUES (@name)', { name: 'a' }), null);
    assert.equal(client.run('UPDATE Item SET name = @name WHERE id = @id', { name: 'b', id: 1 }), 1);
    assert.equal(client.run('DELETE FROM Item WHERE id = ?', [0]), 0);
    assert.deepEqual(client.one(selectSql), { id: 1, name: 'b' });
    for (const params of [null, 1, 'b', true, new Date(), Buffer.from('b')]) {
        assert.throws(() => client.one(selectSql, params), TypeError);
    }
});

test('a SELECT * cached on the connection sees new columns and old statements are evicted', t => {
    const { raw, client } = fixture(t);
    const prepare = t.mock.method(raw, 'prepare');
    client.insert(insertSql, ['a']);
    assert.deepEqual(client.one(selectSql), { id: 1, name: 'a' });
    raw.exec("ALTER TABLE Item ADD COLUMN extra TEXT DEFAULT 'new'");
    assert.equal(client.read(tx => tx.one(selectSql)).extra, 'new');
    assert.equal(prepare.mock.calls.filter(call => call.arguments[0] === selectSql).length, 1);
    for (let i = 0; i < 300; i += 1) {
        client.one(`SELECT ${i}`);
    }
    assert.equal(client.one(selectSql).extra, 'new');
    assert.equal(prepare.mock.calls.filter(call => call.arguments[0] === selectSql).length, 2);
});

test('each uses its own iterator, releases it on failure and excludes callback time', t => {
    const { raw, client } = fixture(t);
    const warn = t.mock.method(logger, 'warn');
    const error = t.mock.method(logger, 'error');
    const prepare = t.mock.method(raw, 'prepare');
    let time = 0n;
    t.mock.method(process.hrtime, 'bigint', () => time);
    client.insert(insertSql, ['a']);
    client.insert(insertSql, ['b']);
    const rows = [];
    client.each(selectSql, row => {
        time += 100_000_000n;
        rows.push(row.name);
        assert.equal(client.one(selectSql).name, 'a');
    });
    assert.deepEqual(rows, ['a', 'b']);
    assert.equal(warn.mock.callCount(), 0);
    const stop = new Error('stop iteration');
    assert.throws(() => client.each(selectSql, [], () => { throw stop; }), err => err === stop);
    assert.equal(error.mock.callCount(), 0);
    assert.equal(prepare.mock.calls.filter(call => call.arguments[0] === selectSql).length, 3);
    assert.equal(client.run('DELETE FROM Item'), 2);
});

test('query logs keep the operation and SQL without parameters, skipping constraint errors', t => {
    const { client } = fixture(t);
    const warn = t.mock.method(logger, 'warn');
    const error = t.mock.method(logger, 'error');
    let time = 0n;
    t.mock.method(process.hrtime, 'bigint', () => {
        time += 11_000_000n;
        return time;
    });
    client.insert(insertSql, ['private']);
    assert.deepEqual(warn.mock.calls[0].arguments[1], {
        event: 'database.query.slow', operation: 'insert', sql: insertSql, durationMs: 11
    });
    assert.throws(() => client.insert(insertSql, ['private']), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
    assert.equal(error.mock.callCount(), 0);
    const sql = 'SELECT * FROM Missing WHERE name = ?';
    assert.throws(() => client.one(sql, ['private']), thrown => {
        assert.deepEqual(error.mock.calls[0].arguments[1], {
            event: 'database.query.failed', operation: 'one', sql, error: thrown
        });
        return true;
    });
});

test('nested writes use savepoints and an outer failure rolls back released savepoints', t => {
    const { client, names } = fixture(t);
    const failure = new Error('rollback');
    assert.equal(client.write(tx => {
        tx.run(insertSql, ['first']);
        assert.throws(() => tx.write(nested => {
            nested.run(insertSql, ['inner']);
            throw failure;
        }), error => error === failure);
        return tx.write(nested => nested.insert(insertSql, ['second']));
    }), 2);
    assert.deepEqual(names(), ['first', 'second']);
    assert.throws(() => client.write(tx => {
        tx.run(insertSql, ['outer']);
        tx.write(nested => nested.run(insertSql, ['released']));
        throw failure;
    }), error => error === failure);
    assert.deepEqual(names(), ['first', 'second']);
});

test('returning a Promise rolls back synchronous writes', t => {
    const { client, names } = fixture(t);
    assert.throws(() => client.write(tx => {
        tx.run(insertSql, ['rolled back']);
        return Promise.resolve();
    }), TypeError);
    assert.deepEqual(names(), []);
    assert.equal(client.write(tx => tx.run(insertSql, ['committed'])), 1);
});

test('transaction scopes reject root, outer and expired clients and recover after errors', t => {
    const { client, names } = fixture(t);
    let saved;
    assert.throws(() => client.write(tx => {
        saved = tx;
        tx.run(insertSql, ['rolled back']);
        client.one(selectSql);
    }), /transaction.*tx/i);
    assert.deepEqual(names(), []);
    assert.throws(() => saved.all(selectSql), /ended/i);
    client.write(tx => {
        assert.throws(() => client.write(() => {}), /transaction.*tx/i);
        assert.throws(() => tx.read(() => tx.one(selectSql)), /transaction.*tx/i);
        assert.throws(() => tx.read(readTx => readTx.write(() => {})), /read transaction/i);
        tx.run(insertSql, ['ok']);
    });
    assert.deepEqual(names(), ['ok']);
});

test('a legacy raw transaction shares the connection and rolls back client writes', t => {
    const { raw, client, names } = fixture(t);
    const failure = new Error('rollback');
    assert.throws(raw.transaction(() => {
        client.run(insertSql, ['legacy']);
        client.write(tx => tx.run(insertSql, ['savepoint']));
        assert.deepEqual(names(), ['legacy', 'savepoint']);
        throw failure;
    }), error => error === failure);
    assert.deepEqual(names(), []);
});

test('warning mode deduplicates SQL, includes a stack and still rejects expired tx', t => {
    const { client, names } = fixture(t);
    const warn = t.mock.method(logger, 'warn');
    warnOnTransactionMisuse();
    const expired = client.write(tx => {
        client.run(insertSql, ['a']);
        client.run(insertSql, ['b']);
        return tx;
    });
    assert.deepEqual(names(), ['a', 'b']);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(warn.mock.calls[0].arguments[1].sql, insertSql);
    assert.match(warn.mock.calls[0].arguments[1].stack, /test_sql_client\.js/);
    assert.throws(() => expired.one(selectSql), /ended/i);
});
