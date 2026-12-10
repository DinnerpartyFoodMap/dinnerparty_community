const { createHash } = require('node:crypto');
const logger = require('../../../infrastructure/logger');
const { DEFAULT_COMPANION_ID } = require('../../skins/services/companionState');
const { findPack, listPacks } = require('../../skins/services/resourcePacks');
const { SETTINGS, normalizeSayings } = require('./roomTraits');

const warned = new Set();

function warnInvalidPreset(companionId, issues) {
    const newIssues = issues.filter((issue) => {
        const key = JSON.stringify([companionId, ...issue]);
        if (warned.has(key)) return false;
        warned.add(key);
        return true;
    });
    if (newIssues.length) logger.warn('Ignored invalid room preset entries', {
        event: 'room.preset.invalid', companionId, issues: newIssues
    });
}

function readPresetSayings(preset, issues) {
    return normalizeSayings(preset?.sayings, (reason, value) => issues.push(['sayings', reason, value]));
}

function allPresetSayings(packs = listPacks('companion')) {
    const sayings = new Set();
    for (const { id, preset } of packs) {
        const issues = [];
        for (const text of readPresetSayings(preset, issues)) sayings.add(text);
        warnInvalidPreset(id, issues);
    }
    return sayings;
}

function rolePreset(companionId, corpus, packs) {
    if (companionId === DEFAULT_COMPANION_ID) return null;
    const preset = findPack('companion', companionId, packs)?.preset;
    if (!preset) return null;
    const issues = [];
    const list = (key, allowed, limit, exclusive = []) => {
        const input = preset[key];
        if (input === undefined) return [];
        if (!Array.isArray(input)) {
            issues.push([key, 'expected_array', input]);
            return [];
        }
        const accepted = [];
        const seen = new Set();
        for (const value of input) {
            let reason;
            if (!allowed.has(value)) reason = 'unknown';
            else if (seen.has(value)) reason = 'duplicate';
            else if (exclusive.some(([a, b]) => value === a && accepted.includes(b) || value === b && accepted.includes(a))) {
                reason = 'exclusive';
            } else if (accepted.length >= limit) reason = 'limit';
            if (reason) issues.push([key, reason, value]);
            else accepted.push(value);
            seen.add(value);
        }
        return accepted;
    };
    const tags = list('tags', new Set(corpus.tags.groups.flatMap(({ tags }) => tags)), SETTINGS.tagMax, corpus.tags.exclusive);
    const quirks = list('quirks', new Set(corpus.quirks.map(({ id }) => id)), SETTINGS.quirkMax);
    const answers = {};
    if (preset.answers !== undefined) {
        if (!preset.answers || typeof preset.answers !== 'object' || Array.isArray(preset.answers)) {
            issues.push(['answers', 'expected_object', preset.answers]);
        } else {
            const quizzes = new Map(corpus.situations.filter(({ quiz }) => quiz != null).map((entry) => [entry.id, entry.variants]));
            for (const [sid, vid] of Object.entries(preset.answers)) {
                if (quizzes.get(sid)?.some(({ id, rare }) => id === vid && !rare)) answers[sid] = vid;
                else issues.push(['answers', 'invalid_answer', sid, vid]);
            }
        }
    }
    const sayings = readPresetSayings(preset, issues);
    warnInvalidPreset(companionId, issues);
    return { tags, untagged: [], answers, quirks, sayings };
}

function personality({ tags, untagged, answers, quirks, sayings }) {
    return { tags, untagged, answers, quirks, sayings };
}

function composeSheet({ name }, traits) {
    return { name, ...traits };
}

function hashSheet(sheet) {
    const answers = Object.fromEntries(Object.entries(sheet.answers).sort(([a], [b]) => a.localeCompare(b)));
    return createHash('sha256').update(JSON.stringify({ ...sheet, answers })).digest('hex');
}

function roleBaseline(sheet, preset) {
    return preset ?? personality(sheet);
}

function effectivePersona(stored, storedHash, role, preset) {
    const override = role !== DEFAULT_COMPANION_ID && stored.roles && Object.hasOwn(stored.roles, role)
        ? stored.roles[role] : null;
    const traits = override ? { ...roleBaseline(stored, preset), ...override } : preset;
    const sheet = composeSheet(stored, personality(traits ?? stored));
    return { sheet, sheetHash: traits ? hashSheet(sheet) : storedHash };
}

function sameSet(left, right) {
    const values = new Set(left);
    const other = new Set(right);
    return values.size === other.size && [...other].every((value) => values.has(value));
}

function samePersonality(a, b) {
    const answers = Object.entries(a.answers);
    return sameSet(a.tags, b.tags) && sameSet(a.untagged, b.untagged) && sameSet(a.quirks, b.quirks) && sameSet(a.sayings, b.sayings)
        && answers.length === Object.keys(b.answers).length
        && answers.every(([key, value]) => Object.hasOwn(b.answers, key) && b.answers[key] === value);
}

module.exports = { rolePreset, allPresetSayings, personality, composeSheet, hashSheet, roleBaseline, effectivePersona, sameSet, samePersonality };
