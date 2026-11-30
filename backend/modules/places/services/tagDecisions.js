'use strict';

const { SYSTEM_TAGS, TAG_STATUSES, tagError, findTag, writeSearchTerm } = require('./placeTags');
const { parseCategoryNames, PLACE_CATEGORY_MAX_LENGTH, invalidateCategoryAliases } = require('./categoryMerges');
const { TASTE_AXES, tasteContext, resolvePlaceAxes, storedClasses } = require('../../preferences/services/tasteAxes');
const { searchMaterials } = require('../../discovery/services/placeSearchMaterial');
const { profileInput, searchProfileInputHash } = require('../../discovery/services/searchProfiles');

function requireTag(database, id) {
    const tag = database.prepare('SELECT * FROM Category WHERE id = ?').get(id);
    if (!tag) throw tagError(404, 'tag_not_found', '标签不存在');
    return tag;
}

function validateAxes(axes) {
    if (axes === null) return null;
    if (!Array.isArray(axes) || axes.some((axis) => !TASTE_AXES.includes(axis))) {
        throw tagError(400, 'invalid_axes', '口味轴无效');
    }
    return JSON.stringify(TASTE_AXES.filter((axis) => axes.includes(axis)));
}

function validateDecision(database, tag, input) {
    if (input.status === undefined && input.axes === undefined) throw tagError(400, 'empty_decision', '请提供标签状态或口味轴');
    const status = input.status ?? tag.status;
    if (input.status !== undefined && !TAG_STATUSES.includes(input.status)) throw tagError(400, 'invalid_status', '标签状态无效');
    if (SYSTEM_TAGS.has(tag.name) && input.status !== undefined && status !== tag.status) {
        throw tagError(400, 'system_tag', '系统标签必须保持公开');
    }
    const axes = input.axes === undefined ? tag.axes : validateAxes(input.axes);
    if (tag.status === 'pending' && status === 'public' && (input.axes === undefined || axes === null)) {
        throw tagError(400, 'axes_required', '公开待审标签时需设置口味轴，可提交空数组');
    }
    const aliases = database.prepare("SELECT name FROM Category WHERE status = 'merged' AND merge_target_id = ?").all(tag.id);
    if (aliases.length && !['public', 'merged'].includes(status)) {
        throw tagError(409, 'has_aliases', '这个标签还有别名，请先调整别名');
    }
    let target = null;
    if (status === 'merged') {
        const id = input.target_id ?? tag.merge_target_id;
        if (Number.isSafeInteger(id)) target = database.prepare("SELECT * FROM Category WHERE id = ? AND status = 'public'").get(id);
        if (!target || target.id === tag.id) throw tagError(400, 'invalid_merge_target', '合并目标必须是另一个公开标签');
    }
    const keep = status === 'merged' ? (input.keep_as_term ?? Boolean(tag.keep_as_term)) : false;
    if (typeof keep !== 'boolean' && keep !== 0 && keep !== 1) throw tagError(400, 'invalid_keep_as_term', '保留搜索词选项无效');
    return { status, target, axes, keep: Number(keep), aliases };
}

function tagUsage(database, tag, places) {
    const key = tag.name.toLowerCase();
    const publicPlaces = places.filter((place) => parseCategoryNames(place.category).some((name) => name.toLowerCase() === key));
    const terms = new Map(database.prepare('SELECT * FROM PlaceSearchTerm WHERE term = ? COLLATE NOCASE').all(tag.name).map((row) => [row.place_id, row]));
    const submissions = new Map(database.prepare('SELECT * FROM PlaceTagSubmission WHERE category_id = ?').all(tag.id).map((row) => [row.place_id, row]));
    return { publicPlaces, terms, submissions };
}

function replacePlaceCategory(database, place, value) {
    if (place.category === value) return false;
    database.prepare('UPDATE Place SET category = ?, has_vector = 0 WHERE id = ?').run(value, place.id);
    // Automated tag changes rebase a matching category in pending edit snapshots.
    database.prepare(`
        UPDATE PlaceRequest SET edit_base_state = json_set(edit_base_state, '$.category', ?)
        WHERE place_id = ? AND status = 'pending' AND request_type = 'modify'
          AND json_valid(edit_base_state) AND json_extract(edit_base_state, '$.category') IS ?
    `).run(value, place.id, place.category);
    return true;
}

function decisionKeys(usage, plan) {
    const ids = new Set(usage.publicPlaces.map(({ id }) => id));
    for (const [id, term] of usage.terms) {
        if (!term.removed_at || plan.status === 'blocked' && term.source === 'tag') ids.add(id);
    }
    for (const id of usage.submissions.keys()) ids.add(id);
    // Existing legacy aliases are also normalized when their target moves.
    return { ids, aliases: new Set(plan.aliases.map(({ name }) => name.toLowerCase())) };
}

function applyToPlace(database, tag, place, plan, usage, aliases, actor) {
    const key = tag.name.toLowerCase();
    const original = parseCategoryNames(place.category);
    const isSource = (name) => name.toLowerCase() === key || (plan.status === 'merged' && aliases.has(name.toLowerCase()));
    const used = original.some(isSource);
    const submission = usage.submissions.get(place.id);
    const term = usage.terms.get(place.id);
    const active = term && !term.removed_at;
    let changed = false;
    let overflow = false;
    let writeTerm = false;
    if (['public', 'merged'].includes(plan.status)) {
        const next = plan.target?.name ?? tag.name;
        const names = used ? original.map((name) => isSource(name) ? next : name) : [...original, next];
        const unique = [...new Map(names.map((name) => [name.toLowerCase(), name])).values()];
        const value = unique.join(', ');
        if (value.length <= PLACE_CATEGORY_MAX_LENGTH) {
            changed = replacePlaceCategory(database, place, value) || changed;
            if (active && (plan.status === 'public' || !plan.keep)) {
                database.prepare('DELETE FROM PlaceSearchTerm WHERE place_id = ? AND term = ?').run(place.id, tag.name);
                changed = true;
            }
        } else {
            overflow = true;
            if (used && plan.status === 'merged') changed = replacePlaceCategory(database, place, original.filter((name) => !isSource(name)).join(', '));
            if (plan.status === 'public') writeTerm = true;
        }
        if (plan.status === 'merged' && plan.keep) writeTerm = true;
    } else {
        if (used) changed = replacePlaceCategory(database, place, original.filter((name) => !isSource(name)).join(', '));
        if (plan.status === 'search' && (used || submission)) writeTerm = true;
        if (['blocked', 'pending'].includes(plan.status) && term?.source === 'tag' && !term.removed_at) {
            database.prepare('DELETE FROM PlaceSearchTerm WHERE place_id = ? AND term = ?').run(place.id, tag.name);
            changed = true;
        }
    }
    if (writeTerm) {
        const result = writeSearchTerm(database, place.id, tag.name, 'tag', submission?.user_id ?? actor);
        changed = Boolean(result.changed) || changed;
        overflow = Boolean(result.overflow) || overflow;
    }
    if (!submission && plan.status === 'pending' && (used || active && term.source === 'tag')) {
        database.prepare('INSERT INTO PlaceTagSubmission (place_id, category_id, user_id) VALUES (?, ?, ?)')
            .run(place.id, tag.id, place.creator_id ?? term?.created_by ?? actor);
        changed = true;
    }
    if (submission && plan.status !== 'pending') {
        database.prepare('DELETE FROM PlaceTagSubmission WHERE place_id = ? AND category_id = ?').run(place.id, tag.id);
        changed = true;
    }
    const current = database.prepare(`SELECT p.category, s.source, s.removed_at FROM Place p
        JOIN PlaceSearchTerm s ON s.place_id = p.id WHERE p.id = ? AND s.term = ?`).get(place.id, tag.name);
    const termPlace = !!current && current.source !== 'menu' && !current.removed_at
        && !parseCategoryNames(current.category).some((name) => name.toLowerCase() === key);
    return { changed, overflow, termPlace };
}

function applyTagDecision(database, id, input, {
    actor = null, preview = false, audit
} = {}) {
    const execute = database.transaction(() => {
        const tag = requireTag(database, id);
        const plan = validateDecision(database, tag, input);
        const places = database.prepare('SELECT id, name, category, description, moderation_status, creator_id FROM Place ORDER BY id').all();
        const usage = tagUsage(database, tag, places);
        const { ids, aliases } = decisionKeys(usage, plan);
        const affected = places.filter((place) => ids.has(place.id)
            || (plan.status === 'merged' && parseCategoryNames(place.category).some((name) => aliases.has(name.toLowerCase()))));
        const beforeTaste = tasteContext(database, affected);
        const classes = storedClasses(database);
        const beforeProfiles = searchMaterials(database, affected);
        if (input.status !== undefined && plan.status === 'merged') {
            database.prepare("UPDATE Category SET merge_target_id = ? WHERE status = 'merged' AND merge_target_id = ?").run(plan.target.id, tag.id);
        }
        const update = database.prepare(`
            UPDATE Category SET status = ?, merge_target_id = ?, keep_as_term = ?, axes = ?,
                reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?
        `);
        const nextFields = [plan.status, plan.target?.id ?? null, plan.keep, plan.axes];
        if (nextFields.some((field, index) => field !== [tag.status, tag.merge_target_id, tag.keep_as_term, tag.axes][index])) {
            update.run(...nextFields, actor, tag.id);
        }
        const counts = { affected_places: 0, term_places: 0, overflow_places: 0, axes_changed_places: 0, profile_reextract_places: 0 };
        const changedPlaces = new Set();
        for (const place of affected) {
            if (input.status === undefined) continue;
            const result = applyToPlace(database, tag, place, plan, usage, aliases, actor);
            if (result.changed) changedPlaces.add(place.id);
            if (result.termPlace) counts.term_places++;
            if (result.overflow) counts.overflow_places++;
        }
        const select = database.prepare('SELECT id, name, category, description, moderation_status FROM Place WHERE id = ?');
        const after = affected.map(({ id }) => select.get(id));
        const afterTaste = tasteContext(database, after);
        const afterProfiles = searchMaterials(database, after);
        for (const [index, before] of affected.entries()) {
            const current = after[index];
            const classification = classes.get(before.id);
            if (JSON.stringify(resolvePlaceAxes(before, classification, beforeTaste).axes)
                !== JSON.stringify(resolvePlaceAxes(current, classification, afterTaste).axes)) {
                counts.axes_changed_places++;
                changedPlaces.add(before.id);
            }
            if (current.moderation_status === 'visible'
                && searchProfileInputHash(profileInput(before, undefined, beforeProfiles.get(before.id)))
                !== searchProfileInputHash(profileInput(current, undefined, afterProfiles.get(current.id)))) {
                counts.profile_reextract_places++;
            }
        }
        counts.affected_places = changedPlaces.size;
        if (!preview) audit?.({ tag_id: tag.id, name: tag.name, ...input, ...counts });
        return counts;
    });
    if (!preview) {
        const counts = execute.immediate();
        invalidateCategoryAliases(database);
        return counts;
    }
    let result;
    const rollback = Symbol('tag preview');
    try {
        database.transaction(() => {
            result = execute();
            throw rollback;
        }).immediate();
    } catch (error) {
        if (error !== rollback) throw error;
    }
    return result;
}

module.exports = { requireTag, validateAxes, tagUsage, replacePlaceCategory, applyTagDecision };
