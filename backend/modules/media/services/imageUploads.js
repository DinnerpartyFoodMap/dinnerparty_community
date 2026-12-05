'use strict';

const logger = require('../../../infrastructure/logger');
const storage = require('./imageStorage');

function recordImageUpload({ url, userId, kind, requestId, bytes }) {
    const objectKey = storage.isOssEnabled() ? storage.objectKeyForUrl(url) : `local/${storage.localUploadName(url)}`;
    logger.info('Image saved', { event: 'media.upload.saved', objectKey, kind, bytes });
    try {
        const sql = require('../../../infrastructure/database').db._raw;
        sql.prepare(`INSERT INTO ImageUpload(object_key, url, user_id, kind, source, request_id, bytes, created_at_ms)
            VALUES (?, ?, ?, ?, 'upload', ?, ?, ?)
            ON CONFLICT(object_key) DO UPDATE SET url = excluded.url, user_id = excluded.user_id, kind = excluded.kind,
                source = excluded.source, request_id = excluded.request_id, bytes = excluded.bytes, created_at_ms = excluded.created_at_ms
            WHERE ImageUpload.source <> 'upload'`).run(objectKey, url, userId, kind, requestId ?? null, bytes, Date.now());
    } catch (error) {
        logger.error('Could not record image uploader', { event: 'media.upload.record_failed', objectKey, kind, error });
    }
}

module.exports = { recordImageUpload };
