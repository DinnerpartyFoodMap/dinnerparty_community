'use strict';

const express = require('express');
const logger = require('../../../infrastructure/logger');
const { consume, sendLimited } = require('../../../http/middleware/rateLimit');
const { attachViewer } = require('../../accounts/middleware/auth');
const { languages, createTranslationService } = require('../services/translationService');
const { readSource } = require('../services/translationSources');

const CACHE_CONTROL = 'private, no-store';
const KINDS = new Set(['place', 'dinner', 'diary']);
const PLACE_FIELDS = ['description', 'comments'];
const PARAMETERS = new Set(['kind', 'id', 'target', 'fields', 'key']);
const ERRORS = {
    translation_invalid: [400, '翻译请求格式无效'],
    not_found: [404, '内容不存在'],
    translation_limited: [429, '翻译次数已达上限，请稍后再试'],
    translation_unavailable: [503, '翻译服务暂不可用'],
    translation_busy: [503, '翻译服务繁忙，请稍后再试'],
    translation_failed: [502, '翻译失败，请稍后再试']
};

function parseRequest(body) {
    if (!body || Object.keys(body).some(key => !PARAMETERS.has(key))) return null;
    const { kind, id, target, fields, key } = body;
    if (!KINDS.has(kind) || !languages.has(target)) return null;
    if (kind === 'diary') {
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id)) return null;
    } else {
        if (typeof id !== 'number' && (typeof id !== 'string' || !/^[1-9]\d*$/.test(id))) return null;
        if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) return null;
    }
    if (Object.hasOwn(body, 'fields') && (kind !== 'place' || !Array.isArray(fields) || fields.length < 1
        || fields.length > 2 || new Set(fields).size !== fields.length || fields.some(field => !PLACE_FIELDS.includes(field)))) return null;
    if (Object.hasOwn(body, 'key') && (kind !== 'dinner' || typeof key !== 'string' || key.length > 256)) return null;
    return { kind, id: kind === 'diary' ? id : Number(id), target, fields: fields ?? PLACE_FIELDS, key };
}

function sendError(res, { code, retryAfter, data }) {
    const [status, error] = ERRORS[code];
    if (retryAfter) res.set('Retry-After', String(retryAfter));
    return res.status(status).json({ ...data, error, code, ...(retryAfter && { retry_after: retryAfter }) });
}

function createTranslationRouter({ service = createTranslationService() } = {}) {
    const router = express.Router();
    router.post('/', (_req, res, next) => {
        res.set('Cache-Control', CACHE_CONTROL);
        next();
    }, express.json({ limit: '4kb' }), attachViewer, async (req, res, next) => {
        const start = performance.now();
        const request = parseRequest(req.body);
        if (!request) return sendError(res, { code: 'translation_invalid' });
        const { kind, id, target } = request;
        const metrics = { keys: 0, segments: 0, started: 0, characters: 0, statuses: new Set() };
        let result = 'internal_error';
        try {
            if (kind === 'place') {
                const detailLimit = await consume('detail', req, String(id));
                if (detailLimit.limited) {
                    result = 'rate_limited';
                    return sendLimited(res, detailLimit, { cacheControl: CACHE_CONTROL });
                }
            }
            const read = () => readSource(request, req.viewer);
            const source = read();
            let translated;
            if (!source) translated = { code: 'not_found' };
            else if (!service.available()) translated = { code: 'translation_unavailable' };
            else translated = await service.translate(req, request, source, read, metrics, start);
            result = translated.code || (translated.data.pending ? 'pending' : translated.data.failed ? 'partial' : 'ok');
            if (res.destroyed) return;
            return translated.code ? sendError(res, translated) : res.json(translated.data);
        } catch (error) {
            return next(error);
        } finally {
            logger.runWithContext({}, () => logger.info('Translation request', {
                event: 'translation.request', kind, id, target, keys: metrics.keys, segments: metrics.segments,
                new_segments: metrics.started, characters: metrics.characters, duration_ms: Math.round(performance.now() - start),
                result, upstream_statuses: [...metrics.statuses]
            }));
        }
    });
    router.use((error, _req, res, next) => {
        if (![400, 413, 415].includes(error.status)) return next(error);
        return sendError(res, { code: 'translation_invalid' });
    });
    return router;
}

module.exports = { createTranslationRouter };
