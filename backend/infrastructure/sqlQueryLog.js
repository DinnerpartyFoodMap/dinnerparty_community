const logger = require('./logger');

const DB_SLOW_QUERY_MS = Math.max(1, Math.min(600000, Number.parseInt(process.env.DB_SLOW_QUERY_MS || '100', 10) || 100));

function queryFinished(operation, sql, startedAt, callbackTime = 0n) {
    const durationMs = Number(process.hrtime.bigint() - startedAt - callbackTime) / 1e6;
    if (durationMs < DB_SLOW_QUERY_MS) return;
    logger.warn('Slow SQLite query', {
        event: 'database.query.slow',
        operation,
        sql: String(sql || '').slice(0, 2000),
        durationMs: Number(durationMs.toFixed(1))
    });
}

function queryFailed(operation, sql, error) {
    logger.error('SQLite query failed', {
        event: 'database.query.failed',
        operation,
        sql: String(sql || '').slice(0, 2000),
        error
    });
}

module.exports = { queryFinished, queryFailed };
