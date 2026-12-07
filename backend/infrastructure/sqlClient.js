const logger = require('./logger');
const { queryFinished, queryFailed } = require('./sqlQueryLog');

const STATEMENT_LIMIT = 256;
const roots = new WeakMap();
const warnedSql = new Set();
let warnOnMisuse = false;

function warnOnTransactionMisuse() {
    warnOnMisuse = true;
}

function checkScope(scope, current, operation, sql) {
    if (scope && !scope.active) throw new Error('This SQL transaction has ended');
    if (scope === current) return;
    const error = new Error('Use the current transaction tx for SQL calls');
    if (!warnOnMisuse) throw error;
    const key = sql ?? operation;
    if (warnedSql.has(key)) return;
    warnedSql.add(key);
    logger.warn(error.message, {
        event: 'database.transaction.misuse',
        operation,
        sql: sql === undefined ? undefined : String(sql).slice(0, 2000),
        stack: error.stack
    });
}

function bindings(params) {
    if (params === undefined) return [];
    if (Array.isArray(params)) return params;
    if (params && typeof params === 'object') {
        const prototype = Object.getPrototypeOf(params);
        if (prototype === Object.prototype || prototype === null) return [params];
    }
    throw new TypeError('SQL parameters must be an array or a plain object');
}

function logQueryError(operation, sql, error) {
    if (typeof error?.code === 'string' && error.code.startsWith('SQLITE_CONSTRAINT')) return;
    queryFailed(operation, sql, error);
}

function clientFor(raw) {
    if (roots.has(raw)) return roots.get(raw);
    const statements = new Map();
    let current = null;

    function statement(sql) {
        const cached = statements.get(sql);
        if (cached) return cached;
        const prepared = raw.prepare(sql);
        if (statements.size === STATEMENT_LIMIT) {
            statements.delete(statements.keys().next().value);
        }
        statements.set(sql, prepared);
        return prepared;
    }

    function query(scope, operation, method, sql, params) {
        checkScope(scope, current, operation, sql);
        const args = bindings(params);
        const startedAt = process.hrtime.bigint();
        try {
            const result = statement(sql)[method](...args);
            queryFinished(operation, sql, startedAt);
            return result;
        } catch (error) {
            logQueryError(operation, sql, error);
            throw error;
        }
    }

    function each(scope, sql, params, fn) {
        checkScope(scope, current, 'each', sql);
        if (fn === undefined && typeof params === 'function') {
            fn = params;
            params = undefined;
        }
        const args = bindings(params);
        if (typeof fn !== 'function') throw new TypeError('each requires a row callback');

        const startedAt = process.hrtime.bigint();
        let callbackTime = 0n;
        let runningCallback = false;
        try {
            // A callback can read the same SQL while this iterator is still open.
            for (const row of raw.prepare(sql).iterate(...args)) {
                runningCallback = true;
                const callbackStartedAt = process.hrtime.bigint();
                fn(row);
                callbackTime += process.hrtime.bigint() - callbackStartedAt;
                runningCallback = false;
            }
            queryFinished('each', sql, startedAt, callbackTime);
        } catch (error) {
            if (!runningCallback) logQueryError('each', sql, error);
            throw error;
        }
    }

    function transaction(scope, mode, work) {
        checkScope(scope, current, mode);
        if (mode === 'write' && (scope?.mode === 'read' || current?.mode === 'read')) {
            throw new Error('Cannot start a write inside a read transaction');
        }
        if (typeof work !== 'function') throw new TypeError('Transaction requires a callback');
        const execute = raw.transaction(() => {
            const previous = current;
            const active = { mode, active: true };
            current = active;
            try {
                return work(makeClient(active));
            } finally {
                active.active = false;
                current = previous;
            }
        });
        return mode === 'write' ? execute.immediate() : execute.deferred();
    }

    function makeClient(scope) {
        return {
            one(sql, params) {
                return query(scope, 'one', 'get', sql, params);
            },
            all(sql, params) {
                return query(scope, 'all', 'all', sql, params);
            },
            run(sql, params) {
                return query(scope, 'run', 'run', sql, params).changes;
            },
            insert(sql, params) {
                const result = query(scope, 'insert', 'run', sql, params);
                return result.changes ? Number(result.lastInsertRowid) : null;
            },
            each(sql, params, fn) {
                each(scope, sql, params, fn);
            },
            write(work) {
                return transaction(scope, 'write', work);
            },
            read(work) {
                return transaction(scope, 'read', work);
            }
        };
    }

    const root = makeClient(null);
    roots.set(raw, root);
    return root;
}

module.exports = { clientFor, warnOnTransactionMisuse };
