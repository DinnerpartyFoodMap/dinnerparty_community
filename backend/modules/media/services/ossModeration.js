'use strict';

const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { db } = require('../../../infrastructure/database');
const storage = require('./imageStorage');

const RISK = { none: 0, low: 1, medium: 2, high: 3 };
const sha256 = (value) => createHash('sha256').update(value).digest();

function callbackConfig(env = process.env) {
    const token = env.OSS_MODERATION_CALLBACK_TOKEN;
    const uid = env.OSS_MODERATION_ACCOUNT_UID;
    const seed = env.OSS_MODERATION_SEED;
    const algorithm = env.OSS_MODERATION_CHECKSUM || 'sha256';
    const { bucket, prefix } = storage.readConfig(env);
    if (!token || token.length < 32 || !uid || !seed || !bucket || !prefix || !['sha256', 'hmac-sha256'].includes(algorithm)) return null;
    return { token, uid, seed, algorithm, bucket };
}

function tokenMatches(token, expected) {
    return timingSafeEqual(sha256(token), sha256(expected));
}

function checksumMatches({ uid, seed, algorithm }, content, checksum) {
    if (typeof content !== 'string' || typeof checksum !== 'string' || !/^[a-f\d]{64}$/i.test(checksum)) return false;
    const message = uid + seed + content;
    const digest = algorithm === 'hmac-sha256' ? createHmac('sha256', seed).update(message).digest() : sha256(message);
    return timingSafeEqual(Buffer.from(checksum, 'hex'), digest);
}

function mergeLabels(...lists) {
    const merged = new Map();
    for (const item of lists.flat()) {
        const key = JSON.stringify([item.service, item.label]);
        const previous = merged.get(key);
        if (!previous || (item.confidence ?? -Infinity) > (previous.confidence ?? -Infinity)) merged.set(key, item);
    }
    return [...merged.values()];
}

function resultSummary(results) {
    let risk = 'none';
    const labels = [];
    for (const result of Array.isArray(results) ? results : []) {
        const level = result?.RiskLevel;
        if (Object.hasOwn(RISK, level) && RISK[level] > RISK[risk]) risk = level;
        for (const item of Array.isArray(result?.Result) ? result.Result : []) {
            if (typeof item?.Label !== 'string') continue;
            labels.push({ service: typeof result.Service === 'string' ? result.Service : '', label: item.Label,
                confidence: Number.isFinite(item.Confidence) ? item.Confidence : null });
        }
    }
    return { risk, labels };
}

const receive = db._raw.transaction((payload, rawContent) => {
    const { Data: data, Code: code, RequestId: requestId } = payload;
    const key = data.OssObjectName;
    const dedupeKey = typeof requestId === 'string' && requestId ? requestId : sha256(rawContent).toString('hex');
    const now = Date.now();
    const { risk, labels } = resultSummary(data.Results);
    const event = db._raw.prepare(`INSERT OR IGNORE INTO OssModerationEvent
        (dedupe_key, object_key, bucket, code, risk_level, raw_content, received_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(dedupeKey, key, data.OssBucketName, Number.isSafeInteger(code) ? code : null, risk, rawContent, now);
    if (!event.changes) return 'duplicate';
    if (code !== 200) return 'scan_failed';
    if (risk === 'none') return 'recorded';

    const existing = db._raw.prepare('SELECT * FROM OssImageFlag WHERE object_key = ?').get(key);
    if (!existing) {
        db._raw.prepare(`INSERT INTO OssImageFlag (object_key, kind, risk_level, labels, first_seen_ms, last_seen_ms)
            VALUES (?, ?, ?, ?, ?, ?)`).run(key, storage.kindForObjectKey(key), risk, JSON.stringify(mergeLabels(labels)), now, now);
        return 'flagged';
    }
    const escalated = RISK[risk] > RISK[existing.risk_level];
    const reopened = escalated && existing.status === 'dismissed';
    db._raw.prepare(`UPDATE OssImageFlag SET risk_level = ?, labels = ?, hit_count = hit_count + 1, last_seen_ms = ?,
        status = ?, handled_by = ?, handled_at_ms = ? WHERE id = ?`).run(escalated ? risk : existing.risk_level,
        JSON.stringify(mergeLabels(JSON.parse(existing.labels), labels)), now, reopened ? 'open' : existing.status,
        reopened ? null : existing.handled_by, reopened ? null : existing.handled_at_ms, existing.id);
    return 'flagged';
});

module.exports = { callbackConfig, tokenMatches, checksumMatches, receive: receive.immediate };
