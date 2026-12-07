'use strict';

const { createHash } = require('node:crypto');
const ai = require('../../../infrastructure/aiClients');
const { TranslationQueue } = require('./translationQueue');
const { TranslationStore } = require('./translationStore');
const { codePoints, isChinese, segmentText, matchTerms } = require('./translationText');

const languages = new Map([['ja', require('../languages/ja')]]);
const subjects = { place: '餐厅点评', dinner: '聚餐邀约', diary: '美食日记' };
const quotePairs = [['「', '」'], ['『', '』'], ['“', '”'], ['‘', '’'], ['"', '"'], ["'", "'"]];

function createPrompts(source, subject, language) {
    const terms = matchTerms(source, language.terms);
    const reference = terms.length ? '参考下面的翻译：\n'
        + terms.map(([from, to]) => from + ' 翻译成 ' + to).join('\n') + '\n\n' : '';
    return {
        prompt: reference + '下面是美食地图用户写的' + subject + '。把它翻译成' + language.tone
            + '，保留原文的语气、换行和 Markdown 标记，不要额外解释。\n\n' + source,
        shortPrompt: reference + '把下面的文本翻译成' + language.name + '，不要额外解释。\n\n' + source
    };
}

function prepare(texts, kind, language, model) {
    const keys = [];
    const segments = new Map();
    let size = 0;
    let count = 0;
    for (const [key, original] of texts) {
        if (!isChinese(original)) continue;
        const length = codePoints(original);
        const parts = size + length <= 12000 ? segmentText(original) : [];
        if (!parts.length || count + parts.length > 120) {
            keys.push({ key, original, overflow: true });
            continue;
        }
        size += length;
        count += parts.length;
        const subject = key.startsWith('comment:') ? subjects.place : subjects[kind];
        const pieces = parts.map(({ text, original: raw }) => {
            const source = text.trim();
            if (!source || (parts.length > 1 && !isChinese(raw))) return { raw };
            const { prompt, shortPrompt } = createPrompts(source, subject, language);
            const hash = createHash('sha256').update(model + '\0' + prompt).digest('hex');
            if (!segments.has(hash)) segments.set(hash, { prompt, shortPrompt, source, language });
            return {
                raw,
                before: /^\s*/u.exec(text)[0],
                after: /\s*$/u.exec(text)[0],
                segment: segments.get(hash)
            };
        });
        if (pieces.some(piece => piece.segment)) keys.push({ key, original, pieces });
    }
    return { keys, segments, count, size };
}

function stripQuotes(text, original) {
    const raw = original.trim();
    if (quotePairs.some(([start, end]) => raw.startsWith(start) || raw.endsWith(end))) return text;
    const pair = quotePairs.find(([start, end]) => text.length > 2 && text.startsWith(start) && text.endsWith(end));
    return pair ? text.slice(1, -1).trim() : text;
}

function collect(keys, latest, language, statuses) {
    const texts = {};
    let pending = 0;
    let failed = 0;
    let limited = false;
    for (const { key, original, pieces, overflow } of keys) {
        if (latest.texts.get(key) !== original) continue;
        if (overflow) {
            failed++;
            continue;
        }
        const results = pieces.filter(piece => piece.segment).map(piece => piece.segment.job?.result);
        for (const result of results) {
            for (const status of result?.statuses || []) statuses.add(status);
            limited ||= Boolean(result?.limited);
        }
        if (results.some(result => !result)) {
            pending++;
            continue;
        }
        if (results.some(result => !result.text)) failed++;
        if (!results.some(result => result.text)) continue;
        texts[key] = pieces.map(({ raw, before, after, segment }) => {
            const text = segment?.job.result.text;
            return text ? before + language.correctCurrency(stripQuotes(text, raw), original, latest.inChina) + after : raw;
        }).join('').trim();
    }
    return { texts, pending, failed, limited };
}

function waitFor(work, ms) {
    let timer;
    return Promise.race([work, new Promise(resolve => { timer = setTimeout(() => resolve({}), ms); })])
        .finally(() => clearTimeout(timer));
}

function createTranslationService({
    complete = ai.translateText,
    configured = ai.hasSiliconFlowConfiguration,
    model = ai.TRANSLATION_MODEL,
    timeoutMs = ai.TRANSLATION_TIMEOUT_MS,
    store = new TranslationStore(),
    retryMs = 250,
    maxQueued = 240,
    waitMs = 20000
} = {}) {
    const queue = new TranslationQueue({ store, complete, model, timeoutMs, retryMs, maxQueued });
    return {
        available: () => String(process.env.TRANSLATION_ENABLED || '').trim().toLowerCase() !== 'false' && configured(),
        async translate(req, request, initial, readLatest, metrics, deadline) {
            const { kind, id, target } = request;
            const language = languages.get(target);
            const { keys, segments, count, size } = prepare(initial.texts, kind, language, model);
            Object.assign(metrics, { keys: keys.length, segments: count, characters: size });
            let latest = initial;
            if (segments.size) {
                const work = queue.submit(req, segments, metrics);
                const admitted = await waitFor(work, Math.max(0, deadline + waitMs - performance.now()));
                latest = readLatest();
                if (!latest) return { code: 'not_found' };
                if (admitted.code) return admitted;
            }
            const { texts, pending, failed, limited } = collect(keys, latest, language, metrics.statuses);
            const data = { kind, id, target, texts, pending, failed };
            if (Object.keys(texts).length === 0) {
                if (limited) return { code: 'translation_busy' };
                if (!pending && failed) return { code: 'translation_failed', data };
            }
            return { data };
        }
    };
}

module.exports = { languages, createTranslationService };
