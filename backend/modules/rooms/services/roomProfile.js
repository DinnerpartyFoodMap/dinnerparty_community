const { beijingClock } = require('../../../infrastructure/beijingClock');
const { DEFAULT_COMPANION_ID, getCompanionState } = require('../../skins/services/companionState');
const { findPack, listPacks } = require('../../skins/services/resourcePacks');
const { isBanActive } = require('../../accounts/services/userAccess');
const { loadCorpus } = require('./roomCorpus');
const { inferTags, defaultQuirks, normalizeSheet } = require('./roomTraits');
const { rolePreset, allPresetSayings, personality, composeSheet, hashSheet, roleBaseline,
    effectivePersona, sameSet, samePersonality } = require('./roomPersona');
const { DEFAULT_ROLE_NAME } = require('./roomNames');
const { RoomError, roomNotFound } = require('./roomErrors');
const { refreshToday } = require('./roomDay');
const { cancelFutureMeets } = require('./roomMeets');
const { syncTexts, readTexts, enqueueTextChecks } = require('./roomTextCheck');
const { checkNameContent } = require('../../accounts/services/nameModeration');

const TEXT_SAVE_LIMIT = 10;
const pendingInference = new WeakMap();

function defaultRoleName(database, userId, role, packs) {
    role ??= getCompanionState(userId, database, packs).active;
    return role === DEFAULT_COMPANION_ID ? DEFAULT_ROLE_NAME : findPack('companion', role, packs)?.name ?? DEFAULT_ROLE_NAME;
}

function readProfile(database, userId) {
    const row = database.prepare('SELECT * FROM RoomProfile WHERE user_id = ?').get(userId);
    return row ? { ...row, sheet: JSON.parse(row.sheet) } : null;
}

function assertWritable(database, userId, now) {
    const user = database.prepare('SELECT is_banned, ban_expires FROM User WHERE id = ?').get(userId);
    if (!user) throw roomNotFound();
    if (isBanActive(user, new Date(now))) throw new RoomError(403, 'AUTH_USER_BANNED', '通行凭证已受限，仅允许查看内容');
}

async function inferForDay(database, userId, now, day) {
    const { tags, basis } = await inferTags(database, userId, { now });
    return { day, tags: tags.map((tag) => ({ tag, basis: basis[tag] })) };
}

async function ensureInference(database, userId, now, day) {
    const cached = readProfile(database, userId)?.sheet.inferred;
    if (cached?.day >= day) return cached;
    if (!pendingInference.has(database)) pendingInference.set(database, new Map());
    const pending = pendingInference.get(database);
    const key = JSON.stringify([userId, day]);
    if (pending.has(key)) return pending.get(key);
    const work = inferForDay(database, userId, now, day).then((inferred) => database.transaction(() => {
        if (!database.prepare('SELECT 1 FROM User WHERE id = ?').get(userId)) throw roomNotFound();
        const stored = readProfile(database, userId)?.sheet ?? {};
        if (stored.inferred?.day >= day) return stored.inferred;
        database.prepare(`INSERT INTO RoomProfile (user_id, sheet, updated_at_ms) VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET sheet = excluded.sheet`)
            .run(userId, JSON.stringify({ ...stored, inferred }), Number(now));
        return inferred;
    }).immediate()).finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
}

function suggestedSheet(userId, inferred, corpus) {
    const tags = inferred.tags.map(({ tag }) => tag);
    return { name: '', tags, untagged: [], answers: {}, quirks: defaultQuirks(userId, tags, corpus), sayings: [] };
}

function cityExists(database, city) {
    return Boolean(database.prepare('SELECT 1 FROM PlaceRegion WHERE city = ? LIMIT 1').get(city));
}

function lastCity(database, userId) {
    const city = database.prepare('SELECT city FROM UserLastLocation WHERE user_id = ?').get(userId)?.city;
    return city && cityExists(database, city) ? city : null;
}

function settingsForWrite(database, userId, input, errors, { naming }) {
    const { visibility = 'residents', meets = 1 } = input;
    if (visibility !== 'residents' && visibility !== 'self') errors.push('可见范围须为 residents 或 self');
    if (![0, 1, true, false].includes(meets)) errors.push('互动设置须为开启或关闭');
    let city = null;
    if (input.city === undefined && naming) city = lastCity(database, userId);
    else if (typeof input.city === 'string') {
        city = input.city.trim() || null;
        if (city && !cityExists(database, city)) errors.push('请选择地图上的城市');
    } else if (input.city != null) errors.push('城市须为城市名或留空');
    return { visibility, meets: visibility === 'self' ? 0 : Number(meets), city };
}

function writeRole(database, userId, input, packs) {
    const requestedRole = input?.role;
    if (requestedRole !== undefined && typeof requestedRole !== 'string') {
        throw new RoomError(400, 'room_invalid', '请检查角色卡和设置', ['角色须为字符串']);
    }
    const role = getCompanionState(userId, database, packs).active;
    if (requestedRole !== undefined && requestedRole !== role) {
        throw new RoomError(409, 'room_role_changed', '角色已经切换，请重新打开编辑页');
    }
    return role;
}

function writeInput(database, userId, input, corpus, role, { inferred, previousName, packs } = {}) {
    const naming = inferred !== undefined;
    const validBody = input && typeof input === 'object' && !Array.isArray(input);
    if (!validBody) throw new RoomError(400, 'room_invalid', '请检查角色卡和设置', ['请求须为对象']);
    const draft = naming ? { ...suggestedSheet(userId, inferred, corpus), name: input.name, answers: input.answers } : input.sheet;
    const { sheet, errors } = normalizeSheet(draft, corpus, { defaultName: defaultRoleName(database, userId, role, packs), previousName });
    const settings = settingsForWrite(database, userId, input, errors, { naming });
    if (errors.length) throw new RoomError(400, 'room_invalid', '请检查角色卡和设置', errors);
    return { sheet, ...settings };
}

function textSavesLeft(database, userId, day) {
    const row = database.prepare('SELECT count FROM RoomTextQuota WHERE user_id = ? AND day = ?').get(userId, day);
    return Math.max(0, TEXT_SAVE_LIMIT - (row?.count ?? 0));
}

async function getMe(database, userId, { now = Date.now() } = {}) {
    const { day } = beijingClock(new Date(now));
    const corpus = loadCorpus();
    const inferred = await ensureInference(database, userId, now, day);
    const row = readProfile(database, userId);
    if (!row) throw roomNotFound();
    const packs = listPacks('companion');
    const role = getCompanionState(userId, database, packs).active;
    const defaultName = defaultRoleName(database, userId, role, packs);
    const preset = rolePreset(role, corpus, packs);
    const stored = row.enabled ? row.sheet : suggestedSheet(userId, inferred, corpus);
    const { sheet } = effectivePersona(stored, row.sheet_hash, role, preset);
    const { groups, exclusive } = corpus.tags;
    return {
        named: Boolean(row.enabled),
        profile: {
            visibility: row.visibility,
            meets: row.meets,
            city: row.enabled ? row.city : lastCity(database, userId),
            sheet
        },
        default_name: defaultName,
        role,
        preset: preset ? { name: defaultName, tags: preset.tags, answers: preset.answers, quirks: preset.quirks, sayings: preset.sayings } : null,
        suggestions: { tags: inferred.tags },
        tags: { groups, exclusive },
        quirks: corpus.quirks.map(({ id, name, fits }) => ({ id, name, fits })),
        quiz: corpus.situations.filter(({ quiz }) => quiz != null).sort((a, b) => a.quiz - b.quiz)
            .map(({ quiz, id, ask, variants }) => ({
                n: quiz, situation: id, ask,
                options: variants.filter(({ rare }) => !rare).map(({ id, action }) => ({
                    id, text: action.replaceAll('{a}', '').replaceAll('{place}', '这家店').trim()
                }))
            })),
        text_saves_left: textSavesLeft(database, userId, day),
        texts: readTexts(database, userId, sheet, allPresetSayings(packs))
    };
}

async function nameRoom(database, userId, input, { now = Date.now() } = {}) {
    const alreadyNamed = () => new RoomError(409, 'room_already_named', '小伙伴已经入住');
    const packs = listPacks('companion');
    const role = writeRole(database, userId, input, packs);
    const startingRow = readProfile(database, userId);
    if (startingRow?.enabled) throw alreadyNamed();
    const { day } = beijingClock(new Date(now));
    const corpus = loadCorpus();
    assertWritable(database, userId, now);
    const draft = writeInput(database, userId, input, corpus, role, { inferred: { tags: [] }, packs });
    const checkedName = await checkCompanionName(draft.sheet.name, userId);
    const cached = startingRow?.sheet.inferred;
    const inferred = cached?.day >= day ? cached : await inferForDay(database, userId, now, day);
    const result = database.transaction(() => {
        assertWritable(database, userId, now);
        const packs = listPacks('companion');
        const role = writeRole(database, userId, input, packs);
        const row = readProfile(database, userId);
        if (row?.enabled) throw alreadyNamed();
        const latest = row?.sheet.inferred;
        const inference = latest?.day >= inferred.day ? latest : inferred;
        const { sheet: draft, visibility, meets, city } = writeInput(database, userId, input, corpus, role, { inferred: inference, packs });
        const preset = rolePreset(role, corpus, packs);
        const top = preset ? { ...draft, answers: {} } : draft;
        let roles = row?.sheet.roles;
        if (preset) {
            const traits = { ...preset, answers: { ...preset.answers, ...draft.answers } };
            roles = { ...roles };
            if (samePersonality(traits, preset)) delete roles[role];
            else roles[role] = traits;
        }
        const stored = { ...top, inferred: inference, ...(roles && Object.keys(roles).length ? { roles } : {}) };
        const topHash = hashSheet(top);
        const { sheet } = effectivePersona(stored, topHash, role, preset);
        database.prepare(`INSERT INTO RoomProfile
            (user_id, enabled, visibility, meets, city, sheet, sheet_hash, named_at_ms, named_day, updated_at_ms)
            VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET enabled = 1, visibility = excluded.visibility, meets = excluded.meets,
                city = excluded.city, sheet = excluded.sheet, sheet_hash = excluded.sheet_hash,
                named_at_ms = excluded.named_at_ms, named_day = excluded.named_day, updated_at_ms = excluded.updated_at_ms`)
            .run(userId, visibility, meets, city, JSON.stringify(stored), topHash, Number(now), day, Number(now));
        syncTexts(database, userId, stored, now, { checkedName: checkedName.checked ? sheet.name : null,
            presetSayings: allPresetSayings(packs) });
        return { named: true, profile: { visibility, meets, city, sheet }, text_saves_left: textSavesLeft(database, userId, day) };
    }).immediate();
    enqueueTextChecks(database, userId);
    return result;
}

/**
 * 新名字的内容检查（accounts/services/nameModeration.js，和住民名同一个模型调用）：明显违规直接拒绝保存，不扣改名额度。
 * 返回 { name, checked }：checked = 模型给出了通过的结论，这时名字直接公开；模型没配置或出错时
 * 名字照旧进 RoomText 的异步检查（roomTextCheck.js）。
 */
async function checkCompanionName(name, userId) {
    const result = await checkNameContent(name, { kind: 'companion', subject: `u:${userId}`, source: 'companion' });
    if (result.ok) return { name, checked: result.checked };
    if (result.reason === 'rate_limited') throw new RoomError(429, 'room_name_rate_limited', result.message, [result.message]);
    throw new RoomError(400, 'room_name_rejected', result.message, [result.message]);
}

/** PUT /me：名字改了先做内容检查，再保存（saveProfile 里格式和其余字段照常校验） */
async function saveProfileChecked(database, userId, input, { now = Date.now() } = {}) {
    let packs = listPacks('companion');
    const role = writeRole(database, userId, input, packs);
    const row = readProfile(database, userId);
    const corpus = loadCorpus();
    let checkedName = null;
    if (row?.enabled) {
        const { sheet } = writeInput(database, userId, input, corpus, role, { previousName: row.sheet.name, packs });
        if (sheet.name !== row.sheet.name) {
            const result = await checkCompanionName(sheet.name, userId);
            if (result.checked) checkedName = result.name;
            packs = listPacks('companion');
        }
    }
    return saveProfile(database, userId, input, { now, checkedName, corpus, packs });
}

// checkedName：已在 saveProfileChecked 里通过内容检查的名字，保存时直接公开
function saveProfile(database, userId, input, { now = Date.now(), checkedName = null,
    corpus = loadCorpus(), packs = listPacks('companion') } = {}) {
    const clock = beijingClock(new Date(now));
    const result = database.transaction(() => {
        assertWritable(database, userId, now);
        const role = writeRole(database, userId, input, packs);
        const row = readProfile(database, userId);
        if (!row?.enabled) throw new RoomError(409, 'room_not_named', '请先给小伙伴起名');
        const { sheet: draft, visibility, meets, city } = writeInput(database, userId, input, corpus, role, { previousName: row.sheet.name, packs });
        const old = row.sheet;
        const preset = rolePreset(role, corpus, packs);
        const oldPersona = effectivePersona(old, row.sheet_hash, role, preset);
        const traits = personality(draft);
        let topTraits = traits;
        let roles = old.roles;
        const fillQuirks = () => {
            if (!traits.quirks.length) traits.quirks = defaultQuirks(userId, traits.tags, corpus);
        };
        if (role === DEFAULT_COMPANION_ID) fillQuirks();
        else {
            topTraits = personality(old);
            const baseline = roleBaseline(old, preset);
            const matchesOtherTraits = samePersonality({ ...traits, sayings: baseline.sayings }, baseline);
            if (matchesOtherTraits && sameSet(traits.sayings, baseline.sayings)) {
                if (roles && Object.hasOwn(roles, role)) {
                    roles = { ...roles };
                    delete roles[role];
                }
            } else {
                if (!matchesOtherTraits) fillQuirks();
                roles = { ...roles, [role]: traits };
            }
        }
        const top = composeSheet(draft, topTraits);
        const topHash = hashSheet(top);
        const stored = { ...top, inferred: old.inferred, ...(roles ? { roles } : {}) };
        const { sheet, sheetHash } = effectivePersona(stored, topHash, role, preset);
        const sayingsChanged = JSON.stringify(oldPersona.sheet.sayings) !== JSON.stringify(sheet.sayings);
        const restoringPreset = preset && sameSet(sheet.sayings, preset.sayings);
        const textChanged = old.name !== sheet.name || sayingsChanged && !restoringPreset;
        if (textChanged) {
            const quota = database.prepare(`INSERT INTO RoomTextQuota (user_id, day, count) VALUES (?, ?, 1)
                ON CONFLICT(user_id, day) DO UPDATE SET count = count + 1 WHERE count < ?`)
                .run(userId, clock.day, TEXT_SAVE_LIMIT);
            if (!quota.changes) throw new RoomError(429, 'room_text_limit', '今天修改名字或口头禅的次数已用完');
        }
        database.prepare(`UPDATE RoomProfile SET visibility = ?, meets = ?, city = ?, sheet = ?,
            sheet_hash = ?, updated_at_ms = ? WHERE user_id = ?`)
            .run(visibility, meets, city, JSON.stringify(stored), topHash, Number(now), userId);
        syncTexts(database, userId, stored, now, { checkedName, presetSayings: allPresetSayings(packs) });
        if (row.meets && !meets || row.visibility !== visibility && visibility === 'self' || city !== row.city) {
            cancelFutureMeets(database, userId, now);
        }
        if (sheetHash !== oldPersona.sheetHash || city !== row.city) {
            refreshToday(database, { userId, profile: { ...row, city }, sheet, sheetHash, clock, now, corpus });
        }
        return { named: true, profile: { visibility, meets, city, sheet }, text_saves_left: textSavesLeft(database, userId, clock.day) };
    }).immediate();
    enqueueTextChecks(database, userId);
    return result;
}

function clearTexts(database, userId, now = Date.now()) {
    const row = readProfile(database, userId);
    if (!row?.enabled) throw roomNotFound();
    const clock = beijingClock(new Date(now));
    const corpus = loadCorpus();
    const packs = listPacks('companion');
    const role = getCompanionState(userId, database, packs).active;
    const stored = { ...row.sheet, sayings: [] };
    const preset = rolePreset(role, corpus, packs);
    if (stored.roles) {
        stored.roles = Object.fromEntries(Object.entries(stored.roles).flatMap(([id, { sayings, ...traits }]) => {
            const baseline = id === role ? preset : rolePreset(id, corpus, packs);
            return baseline && samePersonality({ ...baseline, ...traits }, baseline) ? [] : [[id, traits]];
        }));
    }
    const topHash = hashSheet(composeSheet(stored, personality(stored)));
    const { sheet, sheetHash } = effectivePersona(stored, topHash, role, preset);
    database.prepare('UPDATE RoomProfile SET sheet = ?, sheet_hash = ?, updated_at_ms = ? WHERE user_id = ?')
        .run(JSON.stringify(stored), topHash, now, userId);
    database.prepare("DELETE FROM RoomText WHERE user_id = ? AND substr(field, 1, 7) = 'saying:'").run(userId);
    database.prepare(`INSERT INTO RoomText (user_id, field, value, status, report, updated_at_ms)
        VALUES (?, 'name', ?, 'self_only', '管理员清空', ?) ON CONFLICT(user_id, field) DO UPDATE SET
        value = excluded.value, status = excluded.status, report = excluded.report, updated_at_ms = excluded.updated_at_ms`)
        .run(userId, sheet.name, now);
    database.prepare('DELETE FROM RoomDay WHERE user_id = ? AND day > ?').run(userId, clock.day);
    refreshToday(database, { userId, profile: row, sheet, sheetHash, clock, now, corpus });
}

module.exports = { DEFAULT_ROLE_NAME, defaultRoleName, getMe, nameRoom, saveProfile, saveProfileChecked, clearTexts };
