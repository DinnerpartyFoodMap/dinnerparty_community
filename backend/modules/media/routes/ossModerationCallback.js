'use strict';

const express = require('express');
const logger = require('../../../infrastructure/logger');
const storage = require('../services/imageStorage');
const moderation = require('../services/ossModeration');

const FAILURE_WINDOW_MS = 60_000;
const FAILURE_LIMIT = 20;
const MAX_IP_BUCKETS = 5_000;
const failures = new Map();
const router = express.Router();

function rejectAuth(req, res, status) {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    let bucket = failures.get(ip);
    if (!bucket || bucket.expiresAt <= now) {
        if (failures.size >= MAX_IP_BUCKETS) {
            for (const [key, entry] of failures) if (entry.expiresAt <= now) failures.delete(key);
        }
        if (failures.size >= MAX_IP_BUCKETS && !failures.has(ip)) failures.delete(failures.keys().next().value);
        bucket = { expiresAt: now + FAILURE_WINDOW_MS, count: 0 };
        failures.set(ip, bucket);
    }
    if (bucket.count === 0) logger.warn('OSS moderation callback rejected', { event: 'media.moderation.callback_rejected', ip, status });
    bucket.count += 1;
    res.locals.suppressRequestWarning = true;
    if (bucket.count > FAILURE_LIMIT) {
        res.set('Retry-After', String(Math.ceil((bucket.expiresAt - now) / 1000)));
        return res.status(429).end();
    }
    return res.status(status).end();
}

router.post('/:token', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const config = moderation.callbackConfig();
    if (!config) return res.status(503).end();
    if (!moderation.tokenMatches(req.params.token, config.token)) return rejectAuth(req, res, 404);
    const bucket = failures.get(req.ip || 'unknown');
    if (bucket && bucket.expiresAt > Date.now() && bucket.count >= FAILURE_LIMIT) return rejectAuth(req, res, 429);
    res.locals.ossModerationConfig = config;
    return next();
}, express.urlencoded({ extended: false }), (req, res) => {
    const config = res.locals.ossModerationConfig;
    const { content, checksum } = req.body || {};
    if (!req.is('application/x-www-form-urlencoded') || !moderation.checksumMatches(config, content, checksum)) {
        return rejectAuth(req, res, 403);
    }
    let payload;
    try { payload = JSON.parse(content); }
    catch { return res.status(400).end(); }
    const data = payload?.Data;
    if (data?.OssBucketName !== config.bucket || !storage.isManagedObjectKey(data.OssObjectName)) {
        logger.info('OSS moderation callback outside image scope', { event: 'media.moderation.callback_ignored' });
        return res.status(200).end();
    }
    try {
        const result = moderation.receive(payload, content);
        if (result === 'scan_failed') logger.warn('OSS image scan failed', {
            event: 'media.moderation.scan_failed', objectKey: data.OssObjectName, code: payload.Code
        });
        return res.status(200).end();
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).end();
    }
});

module.exports = router;
