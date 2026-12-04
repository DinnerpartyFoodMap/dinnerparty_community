const { createHash } = require('node:crypto');
const { QQ_PATTERN } = require('../runtime/config');

const WINDOW_MS = 5000;
const MESSAGE_TTL = 30000;
const REPLAY_LIMIT = 10000;
const BUFFER_LIMIT = 500;
const EVIDENCE_TTL = 24 * 60 * 60 * 1000;
const EVIDENCE_LIMIT = 5000;
const CONFLICT_TTL = 7 * EVIDENCE_TTL;
const CONFLICT_LIMIT = 2 * EVIDENCE_LIMIT;
const SUMMARY_INTERVAL = 10 * 60 * 1000;
const MENTION = /<@!?[^>\s]+>/g;
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const CODE = /^[/!！]\s*(?:验证|找回密码) \d{6}$/u;
const WARN_OUTCOMES = new Set(['conflict', 'disagree', 'pending_mismatch', 'error']);
const SUMMARY_KEYS = ['paired', 'ambiguous', 'unpaired_official', 'unpaired_napcat', 'ineligible', 'overflow', 'napcat_offline',
    'agree', 'disagree'];

const groups = new Map();
const evidence = new Map();
const openidsByQQ = new Map();
const conflicts = new Map();
const waiters = new Map();
let conflictOverflowUntil = -Infinity;
const counts = new Map();
let settings = { mode: 'off' };
let cleanupTimer;
let summaryTimer;

function normalizeText(content, hasMention, eligible) {
    const text = content.replace(MENTION, '').replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity])
        .replace(/\s+/g, ' ').trim();
    return { eligible: eligible && [...text].length >= 2, text, hasMention, isCode: CODE.test(text) };
}

function normalizeNapcat(event) {
    const message = Array.isArray(event?.message) ? event.message : [];
    const at = (segment) => segment?.type === 'at';
    const text = (segment) => segment?.type === 'text' && typeof segment.data?.text === 'string';
    return normalizeText(message.filter(text).map((segment) => segment.data.text).join(''),
        message.some(at), message.every((segment) => at(segment) || text(segment)));
}

function hasRichContent(message) {
    return !!(message.attachments?.length || message.message_reference || message.ark || message.ark_data || message.voice_wav_url);
}

function isTextElement(element) {
    const type = element?.message_type ?? element?.type;
    return (type === 0 || type === '0' || type === 'text') && !hasRichContent(element) && !element.msg_elements?.length;
}

function normalizeOfficial(type, data) {
    const content = typeof data?.content === 'string' ? data.content : '';
    const plain = content.replace(MENTION, '');
    const hasMention = type === 'GROUP_AT_MESSAGE_CREATE' || plain !== content;
    const elements = data?.msg_elements;
    const messageType = data?.message_type;
    const eligible = !!data && !hasRichContent(data) && !/<[^<>]+>/.test(plain) &&
        (messageType == null || messageType === 0 || messageType === '0') &&
        (elements == null || (Array.isArray(elements) && elements.every(isTextElement)));
    return normalizeText(content, hasMention, eligible);
}

function count(key) {
    counts.set(key, (counts.get(key) || 0) + 1);
}

function logMatch(actor, qq, evidenceCount, outcome) {
    const level = WARN_OUTCOMES.has(outcome) ? 'warn' : 'info';
    settings.logger?.[level]?.('QQ 官方机器人消息配对', {
        event: 'qqbot.official.match', outcome, groupId: actor.groupId, mode: settings.mode,
        openidPrefix: actor.openid.slice(0, Math.min(8, actor.openid.length - 1)), qqSuffix: qq.slice(-4), evidenceCount
    });
}

function removeEvidence(openid, value) {
    evidence.delete(openid);
    openidsByQQ.delete(value.qq);
}

function pruneEvidence(time) {
    for (const [openid, value] of evidence) {
        if (time - value.lastSeen < EVIDENCE_TTL) break;
        removeEvidence(openid, value);
    }
    for (const [identity, expiresAt] of conflicts) {
        if (expiresAt > time) break;
        conflicts.delete(identity);
    }
}

function pruneProofs(value, time) {
    if (value.codeAt !== null && time - value.codeAt >= EVIDENCE_TTL) value.codeAt = null;
    for (const [fingerprint, seenAt] of value.texts) {
        if (time - seenAt >= EVIDENCE_TTL) value.texts.delete(fingerprint);
    }
}

function recordConflict(identities, time) {
    for (const identity of identities) {
        conflicts.delete(identity);
        conflicts.set(identity, time + CONFLICT_TTL);
    }
    while (conflicts.size > CONFLICT_LIMIT) {
        const [oldest, expiresAt] = conflicts.entries().next().value;
        conflicts.delete(oldest);
        // Preserve the ban for evicted identities while the conflict table is saturated.
        conflictOverflowUntil = Math.max(conflictOverflowUntil, expiresAt);
    }
}

function addEvidence(message, qq, time) {
    const { actor, text, isCode } = message;
    const { openid } = actor;
    pruneEvidence(time);
    if (conflicts.has(`openid:${openid}`) || conflicts.has(`qq:${qq}`) || time < conflictOverflowUntil) {
        return { outcome: 'conflict', qq };
    }

    const previous = evidence.get(openid);
    const otherOpenid = openidsByQQ.get(qq);
    if ((previous && previous.qq !== qq) || (otherOpenid && otherOpenid !== openid)) {
        const identities = [`openid:${openid}`, `qq:${qq}`];
        if (previous) identities.push(`qq:${previous.qq}`);
        if (otherOpenid) identities.push(`openid:${otherOpenid}`);
        recordConflict(identities, time);
        logMatch(actor, qq, 2, 'conflict');
        return { outcome: 'conflict', qq };
    }

    const value = previous || { qq, codeAt: null, texts: new Map() };
    pruneProofs(value, time);
    value.lastSeen = time;
    if (isCode) value.codeAt = time;
    else if ([...text].length >= 4) {
        // Only equality matters for evidence. Keep the two newest distinct text fingerprints.
        const fingerprint = createHash('sha256').update(text).digest('hex');
        value.texts.delete(fingerprint);
        value.texts.set(fingerprint, time);
        if (value.texts.size > 2) value.texts.delete(value.texts.keys().next().value);
    }
    evidence.delete(openid);
    evidence.set(openid, value);
    openidsByQQ.set(qq, openid);
    if (evidence.size > EVIDENCE_LIMIT) removeEvidence(...evidence.entries().next().value);

    const hasCode = value.codeAt !== null;
    const textCount = value.texts.size;
    if (!hasCode && textCount < 2) return { outcome: 'paired', qq };
    let outcome;
    try {
        ({ outcome } = settings.bind(actor, qq, time, { observe: settings.mode === 'observe' }));
    } catch {
        outcome = 'error';
    }
    // Once past the threshold every further paired message re-checks the binding; agree / disagree go
    // into the summary counts and a line is logged only when the outcome for this openid changes.
    if (outcome === 'agree' || outcome === 'disagree') count(outcome);
    if (value.lastOutcome !== outcome) logMatch(actor, qq, textCount + Number(hasCode), outcome);
    value.lastOutcome = outcome;
    return { outcome, qq };
}

function finish(message, result) {
    clearTimeout(message.timer);
    message.timer = null;
    message.resolve(result);
    message.resolve = null;
}

function pruneGroup(group, time) {
    for (const [id, message] of group.napcat) {
        if (time - message.receivedAt < MESSAGE_TTL) continue;
        group.napcat.delete(id);
        if (!message.paired) count('unpaired_napcat');
    }
    for (const [id, message] of group.official) {
        if (time - message.receivedAt < MESSAGE_TTL) continue;
        group.official.delete(id);
        if (message.resolve) {
            count('unpaired_official');
            finish(message, { outcome: 'unpaired' });
        }
    }
}

function getBuffer(groupId, time) {
    let group = groups.get(groupId);
    if (!group) {
        group = { napcat: new Map(), official: new Map(), overflowUntil: -Infinity };
        groups.set(groupId, group);
    }
    pruneGroup(group, time);
    return group;
}

function hasSpace(group, time) {
    const size = group.napcat.size + group.official.size;
    if (size >= BUFFER_LIMIT - 1) group.overflowUntil = time + 2 * settings.windowMs;
    return size < BUFFER_LIMIT;
}

function matches(a, b) {
    return a.text === b.text && a.hasMention === b.hasMention && Math.abs(a.receivedAt - b.receivedAt) <= settings.windowMs;
}

function settle(group, message, early = false) {
    if (!message.resolve) return;
    const time = Number(settings.now());
    if (time < group.overflowUntil) {
        if (!early) {
            count('overflow');
            finish(message, { outcome: 'overflow' });
        }
        return;
    }
    // A delayed timer can run after the oldest candidates have already expired.
    if (time - message.receivedAt >= MESSAGE_TTL - settings.windowMs) {
        count('unpaired_official');
        finish(message, { outcome: 'unpaired' });
        return;
    }

    const napcat = [...group.napcat.values()].filter((candidate) => matches(message, candidate));
    const official = [...group.official.values()].filter((candidate) => matches(message, candidate));
    if (napcat.length > 1 || official.length > 1) {
        if (!early) {
            count('ambiguous');
            finish(message, { outcome: 'ambiguous' });
        }
    } else if (napcat.length === 1 && official.length === 1 && !napcat[0].paired) {
        napcat[0].paired = true;
        count('paired');
        finish(message, addEvidence(message, napcat[0].qq, time));
    } else if (!early) {
        count('unpaired_official');
        finish(message, { outcome: 'unpaired' });
    }
}

function recordNapcatGroupMessage(event, selfId) {
    if (settings.mode === 'off' || event?.message_type !== 'group') return;
    const groupId = String(event.group_id);
    if (!settings.groupIds.has(groupId)) return;
    const time = Number(settings.now());
    const qq = String(event.user_id);
    const id = event.message_id;
    if (!QQ_PATTERN.test(qq) || qq === String(selfId) || event.sub_type === 'anonymous' || event.anonymous || id == null ||
        (event.time != null && time - Number(event.time) * 1000 > REPLAY_LIMIT)) {
        count('ineligible');
        return;
    }
    const message = normalizeNapcat(event);
    if (!message.eligible) {
        count('ineligible');
        return;
    }
    const group = getBuffer(groupId, time);
    if (group.napcat.has(String(id)) || !hasSpace(group, time)) return;
    const candidate = { ...message, qq, receivedAt: time };
    group.napcat.set(String(id), candidate);
    if (message.isCode) {
        for (const official of group.official.values()) {
            if (official.isCode && matches(official, candidate)) settle(group, official, true);
        }
    }
}

function recordOfficialGroupMessage({ type, data, groupId, groupOpenid, openid, nickname, receivedAt }) {
    if (settings.mode === 'off') return Promise.resolve({ outcome: 'off' });
    groupId = String(groupId);
    if (!settings.groupIds.has(groupId)) return Promise.resolve({ outcome: 'ineligible' });
    if (!settings.isNapcatConnected()) {
        count('napcat_offline');
        return Promise.resolve({ outcome: 'napcat_offline' });
    }

    const normalized = normalizeOfficial(type, data);
    if (!openid || data?.author?.bot === true || data?.id == null || !normalized.eligible) {
        count('ineligible');
        return Promise.resolve({ outcome: 'ineligible' });
    }
    const time = Number(settings.now());
    const group = getBuffer(groupId, time);
    const id = String(data.id);
    const previous = group.official.get(id);
    if (previous) {
        previous.hasMention ||= normalized.hasMention;
        if (previous.isCode) settle(group, previous, true);
        return previous.promise;
    }
    if (!hasSpace(group, time)) {
        count('overflow');
        return Promise.resolve({ outcome: 'overflow' });
    }

    const arrival = typeof receivedAt === 'string' ? Date.parse(receivedAt) : Number(receivedAt ?? time);
    const message = { ...normalized, receivedAt: Number.isFinite(arrival) ? arrival : time,
        actor: { openid, groupId, groupOpenid, nickname: nickname || '群成员' } };
    message.promise = new Promise((resolve) => { message.resolve = resolve; });
    group.official.set(id, message);
    message.timer = setTimeout(() => {
        pruneGroup(group, Number(settings.now()));
        settle(group, message);
    }, Math.max(0, message.receivedAt + settings.windowMs - time));
    message.timer.unref?.();
    if (message.isCode) settle(group, message, true);
    return message.promise;
}

function configure({ mode, groupIds = [], isNapcatConnected = () => false, bind, logger, now = Date.now, windowMs = WINDOW_MS }) {
    stop();
    if (mode !== 'observe' && mode !== 'on') return;
    settings = { mode, groupIds: new Set(Array.from(groupIds, String)), isNapcatConnected, bind, logger, now, windowMs };
    cleanupTimer = setInterval(() => {
        const time = Number(now());
        for (const [id, group] of groups) {
            pruneGroup(group, time);
            if (!group.napcat.size && !group.official.size && time >= group.overflowUntil) groups.delete(id);
        }
        pruneEvidence(time);
        for (const value of evidence.values()) pruneProofs(value, time);
    }, 1000);
    cleanupTimer.unref?.();
    summaryTimer = setInterval(() => {
        if (!counts.size) return;
        logger?.info?.('QQ 官方机器人消息配对汇总', {
            event: 'qqbot.official.match_summary', mode,
            ...Object.fromEntries(SUMMARY_KEYS.map((key) => [key, counts.get(key) || 0]))
        });
        counts.clear();
    }, SUMMARY_INTERVAL);
    summaryTimer.unref?.();
}

function waitForMatch(promise) {
    if (settings.mode === 'off') return promise;
    let timer;
    const deadline = new Promise((resolve) => {
        timer = setTimeout(resolve, settings.windowMs + 1000);
        timer.unref?.();
        waiters.set(timer, resolve);
    });
    return Promise.race([promise, deadline]).finally(() => {
        clearTimeout(timer);
        waiters.delete(timer);
    });
}

function stop() {
    clearInterval(cleanupTimer);
    clearInterval(summaryTimer);
    cleanupTimer = summaryTimer = undefined;
    for (const group of groups.values()) {
        for (const message of group.official.values()) {
            if (message.resolve) finish(message, { outcome: 'stopped' });
        }
    }
    for (const [timer, resolve] of waiters) {
        clearTimeout(timer);
        resolve();
    }
    waiters.clear();
    groups.clear();
    evidence.clear();
    openidsByQQ.clear();
    conflicts.clear();
    conflictOverflowUntil = -Infinity;
    counts.clear();
    settings = { mode: 'off' };
}

module.exports = {
    configure, recordNapcatGroupMessage, recordOfficialGroupMessage, normalizeNapcat, normalizeOfficial,
    waitForMatch, stop, _resetForTesting: stop
};
