'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const Database = require('better-sqlite3');
const { categoryMergeEntries, parseCategoryNames, normalizeTagName, PLACE_CATEGORY_MAX_LENGTH } = require('../../modules/places/services/categoryMerges');
const { initPlaceTagSchema } = require('../../modules/places/services/placeTagSchema');
const { SYSTEM_TAGS, writeSearchTerm } = require('../../modules/places/services/placeTags');
const taste = require('../../modules/preferences/services/tasteAxes');
const { validateAxes, replacePlaceCategory } = require('../../modules/places/services/tagDecisions');
const { searchMaterials, plainSearchDescription } = require('../../modules/discovery/services/placeSearchMaterial');

const ACTIONS = { keep: 'public', merge: 'merged', search: 'search', block: 'blocked' };
const key = (value) => value.toLowerCase();
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const placeRows = (sql) => sql.prepare('SELECT id, name, category, description, creator_id, moderation_status FROM Place ORDER BY id').all();
const categoryRows = (sql) => sql.prepare('SELECT * FROM Category ORDER BY id').all();
const requestRows = (sql) => sql.prepare("SELECT id, place_id, proposed, edit_base_state FROM PlaceRequest WHERE status = 'pending' AND request_type = 'modify'").all();
const namesIn = (place) => new Set(parseCategoryNames(place.category).map(key));
const inText = (place, term) => key(place.name ?? '').includes(key(term)) || key(plainSearchDescription(place.description)).includes(key(term));

function stagedPlaces(sql) {
    const staged = new Map(sql.prepare('SELECT * FROM PlaceTagLegacyCategory').all().map((row) => [row.place_id, row]));
    return placeRows(sql).map((place) => {
        const legacy = staged.get(place.id);
        const inputCategory = legacy?.normalized_category === place.category ? legacy.original_category : place.category;
        return { ...place, inputCategory };
    });
}

function exportTags(sql) {
    const defaults = new Map(categoryMergeEntries().map(({ source, target }) => [key(source), target]));
    const tags = new Map();
    const add = (name, row = {}) => {
        const target = defaults.get(key(name)) ?? null;
        if (!tags.has(key(name))) tags.set(key(name), {
            name, count: 0, in_text: 0, samples: [], action: target && !SYSTEM_TAGS.has(name) ? 'merge' : 'keep',
            target, keep_as_term: Boolean(row.keep_as_term), axes: row.axes ? JSON.parse(row.axes) : null, is_common: Boolean(row.is_common)
        });
        return tags.get(key(name));
    };
    for (const row of categoryRows(sql)) add(row.name, row);
    const terms = groupRows(sql.prepare("SELECT * FROM PlaceSearchTerm WHERE removed_at IS NULL AND source IN ('tag', 'admin')").all());
    for (const place of stagedPlaces(sql)) {
        const used = new Map([...parseCategoryNames(place.inputCategory), ...(terms.get(place.id) || []).map(({ term }) => term)]
            .map((name) => [key(name), name]));
        for (const name of used.values()) {
            const item = add(name);
            item.count++;
            if (inText(place, name)) item.in_text++;
            if (item.samples.length < 3) item.samples.push({ place_id: place.id, name: place.name, moderation_status: place.moderation_status });
        }
    }
    return { version: 1, tags: [...tags.values()].sort((left, right) => left.name.localeCompare(right.name, 'zh-CN')) };
}

function parseDraft(draft, existing) {
    if (draft?.version !== 1 || !Array.isArray(draft.tags)) throw new Error('草稿格式无效，需要 version: 1 和 tags 数组');
    const entries = new Map();
    const validateName = (value) => {
        if (typeof value === 'string' && existing.has(key(value))) return existing.get(key(value)).name;
        const { name, error } = normalizeTagName(value);
        if (error) throw new Error(error);
        return name;
    };
    for (const entry of draft.tags) {
        if (!entry || !Object.hasOwn(ACTIONS, entry.action)) throw new Error('草稿标签操作无效');
        const name = validateName(entry.name);
        if (entries.has(key(name))) throw new Error(`草稿中标签重复：${name}`);
        if (SYSTEM_TAGS.has(name) && entry.action !== 'keep') throw new Error(`系统标签必须保持公开：${name}`);
        if (entry.keep_as_term !== undefined && typeof entry.keep_as_term !== 'boolean') throw new Error(`保留搜索词选项无效：${name}`);
        if (entry.is_common !== undefined && typeof entry.is_common !== 'boolean') throw new Error(`常用标签选项无效：${name}`);
        const target = entry.action === 'merge' ? validateName(entry.target) : null;
        const axes = entry.axes === undefined ? undefined : validateAxes(entry.axes);
        entries.set(key(name), { ...entry, name, target, axes, status: ACTIONS[entry.action] });
    }
    return entries;
}

// 草稿的 place_tags：[{ place_id, add: [公开标签] }]，按店铺补公开标签（某个词改成搜索词后，这些店各自换成更合适的标签）。
// 在按词处理之后执行，同一个事务、同一份迁移记录；标签必须是草稿处理后的公开标签，地点不存在时跳过并报告
function parsePlaceTags(draft) {
    if (draft.place_tags === undefined) return [];
    if (!Array.isArray(draft.place_tags)) throw new Error('place_tags 必须是数组');
    return draft.place_tags.map((item) => {
        if (!item || !Number.isSafeInteger(item.place_id) || item.place_id <= 0 || !Array.isArray(item.add) || !item.add.length) {
            throw new Error('place_tags 每项需要 place_id（正整数）和非空的 add 数组');
        }
        return { place_id: item.place_id, add: item.add.map((value) => {
            const { name, error } = normalizeTagName(value);
            if (error) throw new Error(`place_tags 标签无效（地点 ${item.place_id}）：${error}`);
            return name;
        }) };
    });
}

function applyPlaceTags(sql, placeTags, { choices }) {
    const select = sql.prepare('SELECT id, category FROM Place WHERE id = ?');
    const result = { place_tags_added: 0, place_tags_missing: [] };
    for (const { place_id: id, add } of placeTags) {
        const place = select.get(id);
        if (!place) {
            result.place_tags_missing.push(id);
            continue;
        }
        const names = parseCategoryNames(place.category);
        for (const name of add) {
            const choice = choices.get(key(name));
            if (!choice || choice.status !== 'public') throw new Error(`place_tags 的标签必须是公开标签：${name}（地点 ${id}）`);
            if (names.some((item) => key(item) === key(choice.name))) continue;
            names.push(choice.name);
            result.place_tags_added++;
        }
        const value = names.join(', ');
        if (value.length > PLACE_CATEGORY_MAX_LENGTH) throw new Error(`地点 ${id} 补标签后超过分类长度上限`);
        replacePlaceCategory(sql, place, value);
    }
    return result;
}

function updateCategories(sql, before, draft) {
    const existing = new Map(before.map((row) => [key(row.name), row]));
    const entries = parseDraft(draft, existing);
    const insert = sql.prepare('INSERT OR IGNORE INTO Category (name) VALUES (?)');
    for (const entry of entries.values()) {
        insert.run(entry.name);
        if (entry.target) insert.run(entry.target);
    }
    const rows = categoryRows(sql);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const choices = new Map(rows.map((row) => {
        const entry = entries.get(key(row.name));
        return [key(row.name), {
            ...row, status: entry?.status ?? row.status,
            target: entry ? entry.target : byId.get(row.merge_target_id)?.name,
            keep_as_term: entry ? Number(Boolean(entry.keep_as_term && entry.status === 'merged')) : row.keep_as_term,
            axes: entry?.axes === undefined ? row.axes : entry.axes,
            is_common: entry?.is_common === undefined ? row.is_common : Number(entry.is_common)
        }];
    }));
    const update = sql.prepare('UPDATE Category SET status=?, merge_target_id=?, keep_as_term=?, axes=?, is_common=? WHERE id=?');
    for (const choice of choices.values()) {
        let target = choice;
        const seen = new Set();
        while (target?.status === 'merged') {
            if (seen.has(target.id)) throw new Error(`标签合并形成循环：${choice.name}`);
            seen.add(target.id);
            target = choices.get(key(target.target || ''));
        }
        if (choice.status === 'merged' && target?.status !== 'public') throw new Error(`合并目标必须是公开标签：${choice.name}`);
        const fields = [choice.status, choice.status === 'merged' ? target.id : null, choice.keep_as_term, choice.axes, choice.is_common];
        const previous = byId.get(choice.id);
        if (!same(fields, [previous.status, previous.merge_target_id, previous.keep_as_term, previous.axes, previous.is_common])) {
            update.run(...fields, choice.id);
        }
        choice.targetName = choice.status === 'merged' ? target.name : null;
        choice.statusChangedToPublic = choice.status === 'public' && previous.status !== 'public';
    }
    return { entries, choices, byId: new Map([...choices.values()].map((choice) => [choice.id, choice])) };
}

function groupRows(rows) {
    const result = new Map();
    for (const row of rows) {
        if (!result.has(row.place_id)) result.set(row.place_id, []);
        result.get(row.place_id).push(row);
    }
    return result;
}

function transformPlace(sql, place, terms, submissions, { entries, choices, byId }) {
    const input = parseCategoryNames(place.inputCategory);
    const output = new Map();
    const addTerms = new Set();
    const promoted = new Set();
    const deleteTerms = new Set();
    const releaseSubmissions = [];
    const active = new Map(terms.filter((row) => !row.removed_at).map((row) => [key(row.term), row]));
    const addPublic = (name, fallback) => {
        if (!output.has(key(name)) || fallback === null) output.set(key(name), { name, fallback });
    };
    const transfer = (name, fromLabel) => {
        const tag = choices.get(key(name));
        const status = tag?.status ?? 'public';
        if (status === 'public') {
            addPublic(tag?.name ?? name, name);
            if (!fromLabel || tag && entries.has(key(name)) && tag.statusChangedToPublic) promoted.add(key(name));
        } else if (status === 'merged') {
            addPublic(tag.targetName, null);
            if (tag.keep_as_term && !inText(place, tag.name)) addTerms.add(tag.name);
            else if (active.get(key(name))?.source === 'tag') deleteTerms.add(key(name));
        } else if (status === 'search' && fromLabel) addTerms.add(tag.name);
        else if (status === 'blocked' && active.get(key(name))?.source === 'tag') deleteTerms.add(key(name));
    };
    for (const name of input) transfer(name, true);
    for (const row of active.values()) {
        const entry = entries.get(key(row.term));
        if (entry && row.source !== 'menu') transfer(entry.name, false);
    }
    for (const submission of submissions) {
        const tag = byId.get(submission.category_id);
        if (!entries.has(key(tag.name))) continue;
        transfer(tag.name, true);
        releaseSubmissions.push(submission.category_id);
    }
    const nextNames = [];
    let overflow = false;
    const required = [...output.values()].filter(({ fallback }) => fallback === null).map(({ name }) => name);
    if (required.join(', ').length > PLACE_CATEGORY_MAX_LENGTH) throw new Error(`地点 ${place.id} 的合并目标合计超过分类长度上限`);
    for (const { name, fallback } of output.values()) {
        const keep = [...nextNames, name, ...required.filter((target) => target !== name && !nextNames.includes(target))];
        if (keep.join(', ').length <= PLACE_CATEGORY_MAX_LENGTH) nextNames.push(name);
        else if (fallback) {
            overflow = true;
            promoted.delete(key(fallback));
            addTerms.add(fallback);
        }
    }
    const value = same(nextNames, parseCategoryNames(place.category)) ? place.category : nextNames.join(', ');
    replacePlaceCategory(sql, place, value);
    const remove = sql.prepare('DELETE FROM PlaceSearchTerm WHERE place_id = ? AND term = ? AND removed_at IS NULL');
    for (const row of active.values()) {
        if (deleteTerms.has(key(row.term)) || promoted.has(key(row.term))) remove.run(place.id, row.term);
    }
    for (const name of addTerms) {
        if (!nextNames.some((tag) => key(tag) === key(name))) {
            const written = writeSearchTerm(sql, place.id, name, 'tag', place.creator_id);
            if (written.overflow) overflow = true;
        }
    }
    for (const id of releaseSubmissions) sql.prepare('DELETE FROM PlaceTagSubmission WHERE place_id=? AND category_id=?').run(place.id, id);
    return overflow;
}

function rewriteRequests(sql, requests, choices, places) {
    const update = sql.prepare('UPDATE PlaceRequest SET proposed=? WHERE id=?');
    for (const request of requests) {
        let proposed;
        try { proposed = JSON.parse(request.proposed); } catch { continue; }
        if (typeof proposed?.category !== 'string') continue;
        const names = parseCategoryNames(proposed.category);
        const place = places.get(request.place_id) || {};
        const text = { name: proposed.name ?? place.name, description: proposed.description ?? place.description };
        const next = new Map();
        for (const name of names) {
            const tag = choices.get(key(name));
            if (tag?.status === 'blocked') continue;
            if (tag?.status === 'merged') {
                next.set(key(tag.targetName), tag.targetName);
                if (!tag.keep_as_term || inText(text, name)) continue;
            }
            next.set(key(name), name);
        }
        const result = [...next.values()];
        if (same(names, result)) continue;
        if (result.join(', ').length > PLACE_CATEGORY_MAX_LENGTH) throw new Error(`申请 ${request.id} 的草稿标签超过分类长度上限`);
        update.run(JSON.stringify({ ...proposed, category: result.join(', ') }), request.id);
    }
}

function currentPlaceMeta(sql) {
    return {
        terms: groupRows(sql.prepare('SELECT * FROM PlaceSearchTerm ORDER BY term COLLATE NOCASE').all()),
        submissions: groupRows(sql.prepare('SELECT * FROM PlaceTagSubmission ORDER BY category_id').all())
    };
}

function stateFor(place, { terms, submissions }) {
    return { category: place.category, terms: terms.get(place.id) || [], submissions: submissions.get(place.id) || [] };
}

function applyDraft(sql, draft, batch) {
    const beforeTags = categoryRows(sql);
    const before = stagedPlaces(sql);
    const beforeMeta = currentPlaceMeta(sql);
    const beforeRequests = requestRows(sql);
    const oldTaste = taste.tasteContext(sql, before);
    const oldProfiles = searchMaterials(sql, before);
    const classes = taste.storedClasses(sql);
    const placeTags = parsePlaceTags(draft);
    const plan = updateCategories(sql, beforeTags, draft);
    let overflowPlaces = 0;
    for (const place of before) {
        if (transformPlace(sql, place, beforeMeta.terms.get(place.id) || [], beforeMeta.submissions.get(place.id) || [], plan)) overflowPlaces++;
    }
    const placeTagStats = applyPlaceTags(sql, placeTags, plan);
    rewriteRequests(sql, beforeRequests, plan.choices, new Map(before.map((row) => [row.id, row])));
    const after = placeRows(sql);
    const afterMeta = currentPlaceMeta(sql);
    const newTaste = taste.tasteContext(sql, after);
    const newProfiles = searchMaterials(sql, after);
    const stats = { changed_places: 0, new_search_terms: 0, profile_reextract_places: 0, axes_changed_places: 0, cleared_categories: 0, overflow_places: overflowPlaces, ...placeTagStats };
    const insertLog = sql.prepare('INSERT INTO TagMigrationLog VALUES (?, ?, ?, ?, ?)');
    const log = (kind, id, oldRow, newRow) => {
        if (batch && !same(oldRow, newRow)) insertLog.run(batch, kind, String(id), JSON.stringify(oldRow ?? null), JSON.stringify(newRow ?? null));
    };
    for (const [index, oldPlace] of before.entries()) {
        const place = after[index];
        const oldState = stateFor(oldPlace, beforeMeta);
        const newState = stateFor(place, afterMeta);
        log('place', place.id, oldState, newState);
        if (!same(oldState, newState)) stats.changed_places++;
        if (oldPlace.category && !place.category) stats.cleared_categories++;
        stats.new_search_terms += newState.terms.filter((row) => !row.removed_at
            && !oldState.terms.some((old) => key(old.term) === key(row.term) && !old.removed_at)).length;
        if (place.moderation_status === 'visible' && !same(oldProfiles.get(place.id), newProfiles.get(place.id))) stats.profile_reextract_places++;
        const stored = classes.get(place.id);
        if (!same(taste.resolvePlaceAxes(oldPlace, stored, oldTaste).axes, taste.resolvePlaceAxes(place, stored, newTaste).axes)) stats.axes_changed_places++;
    }
    const oldById = new Map(beforeTags.map((row) => [row.id, row]));
    for (const row of categoryRows(sql)) log('category', row.id, oldById.get(row.id), row);
    const oldRequests = new Map(beforeRequests.map((row) => [row.id, row]));
    for (const request of requestRows(sql)) log('request', request.id, oldRequests.get(request.id), request);
    return stats;
}

function restoreRows(sql, table, primaryKeys, before, after) {
    const identity = (row) => JSON.stringify(primaryKeys.map((field) => field === 'term' ? key(row[field]) : row[field]));
    const oldRows = new Map(before.map((row) => [identity(row), row]));
    const newRows = new Map(after.map((row) => [identity(row), row]));
    const where = primaryKeys.map((field) => `${field} = @${field}`).join(' AND ');
    for (const id of new Set([...oldRows.keys(), ...newRows.keys()])) {
        const oldRow = oldRows.get(id);
        const newRow = newRows.get(id);
        if (same(oldRow, newRow)) continue;
        const current = sql.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(newRow ?? oldRow);
        if (!same(current, newRow)) continue;
        if (!oldRow) sql.prepare(`DELETE FROM ${table} WHERE ${where}`).run(newRow);
        else {
            const columns = Object.keys(oldRow);
            sql.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((name) => '@' + name).join(', ')})`).run(oldRow);
        }
    }
}

function rollbackBatch(sql, batch) {
    const rows = sql.prepare('SELECT * FROM TagMigrationLog WHERE batch_id=? ORDER BY kind, record_key').all(batch);
    if (!rows.length) throw new Error(`找不到迁移批次或批次没有改动：${batch}`);
    const changes = rows.map((row) => ({ kind: row.kind, id: Number(row.record_key), before: JSON.parse(row.before_json), after: JSON.parse(row.after_json) }));
    const restored = { restored_places: 0, skipped_places: [], skipped_categories: [], skipped_requests: [] };
    const places = new Map(placeRows(sql).map((place) => [place.id, place]));
    const requests = new Map(requestRows(sql).map((row) => [row.id, row]));
    // Restore request snapshots independently so a later edit or review is never overwritten.
    for (const { id, before, after } of changes.filter(({ kind }) => kind === 'request')) {
        if (!same(requests.get(id), after)) { restored.skipped_requests.push(id); continue; }
        sql.prepare('UPDATE PlaceRequest SET proposed=?, edit_base_state=? WHERE id=?').run(before.proposed, before.edit_base_state, id);
    }
    for (const { id, before, after } of changes.filter(({ kind }) => kind === 'place')) {
        const place = places.get(id);
        if (!place || place.category !== after.category) { restored.skipped_places.push(id); continue; }
        sql.prepare('UPDATE Place SET category=?, has_vector=0 WHERE id=? AND category IS NOT ?').run(before.category, id, before.category);
        place.category = before.category;
        restoreRows(sql, 'PlaceSearchTerm', ['place_id', 'term'], before.terms, after.terms);
        restoreRows(sql, 'PlaceTagSubmission', ['place_id', 'category_id'], before.submissions, after.submissions);
        restored.restored_places++;
    }
    const currentTags = new Map(categoryRows(sql).map((row) => [row.id, row]));
    const liveNames = new Set([...places.values()].flatMap((place) => [...namesIn(place)]));
    const candidates = new Map();
    for (const { id, before, after } of changes.filter(({ kind }) => kind === 'category')) {
        if (!same(currentTags.get(id), after) || (before?.status !== 'public' && liveNames.has(key(after.name)))) {
            restored.skipped_categories.push(after.name);
        } else candidates.set(id, { before, after });
    }
    // Only restore compatible alias groups if other administrators made later changes.
    let removed;
    do {
        removed = false;
        const finalTags = new Map(currentTags);
        for (const [id, { before }] of candidates) finalTags.set(id, before);
        for (const row of finalTags.values()) {
            if (row?.status !== 'merged' || finalTags.get(row.merge_target_id)?.status === 'public') continue;
            for (const id of [row.id, row.merge_target_id]) {
                if (candidates.delete(id)) {
                    restored.skipped_categories.push(currentTags.get(id).name);
                    removed = true;
                }
            }
        }
    } while (removed);
    const update = sql.prepare(`UPDATE Category SET name=@name, is_common=@is_common, sort_order=@sort_order, created_by=@created_by,
        created_time=@created_time, status=@status, merge_target_id=@merge_target_id, keep_as_term=@keep_as_term,
        axes=@axes, reviewed_by=@reviewed_by, reviewed_at=@reviewed_at WHERE id=@id`);
    for (const { before } of candidates.values()) if (before) update.run(before);
    const inserted = [...candidates.entries()].filter(([, { before }]) => !before)
        .sort(([, left], [, right]) => Number(left.after.status !== 'merged') - Number(right.after.status !== 'merged'));
    for (const [id, { after }] of inserted) {
        if (sql.prepare('SELECT 1 FROM PlaceTagSubmission WHERE category_id=? LIMIT 1').get(id)
            || sql.prepare('SELECT 1 FROM Category WHERE merge_target_id=? LIMIT 1').get(id)) restored.skipped_categories.push(after.name);
        else sql.prepare('DELETE FROM Category WHERE id=?').run(id);
    }
    return restored;
}

async function main() {
    const { values, positionals: [mode] } = parseArgs({ allowPositionals: true, options: {
        db: { type: 'string' }, draft: { type: 'string' }, out: { type: 'string' }, batch: { type: 'string' }, apply: { type: 'boolean' }
    } });
    if (!values.db || !['export', 'apply', 'rollback'].includes(mode) || mode === 'export' && !values.out
        || mode === 'apply' && !values.draft || mode === 'rollback' && !values.batch) {
        throw new Error('请提供 --db，以及 export 的 --out、apply 的 --draft 或 rollback 的 --batch');
    }
    const dbFile = path.resolve(values.db);
    const input = mode === 'apply' ? JSON.parse(fs.readFileSync(values.draft, 'utf8')) : null;
    const apply = mode !== 'export' && values.apply;
    const source = new Database(dbFile, { fileMustExist: true, readonly: !apply });
    let sql = source;
    let scratch;
    try {
        if (apply) {
            const backup = `${dbFile}.pre-tags-${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}.bak`;
            await source.backup(backup);
            console.log(`数据库已备份：${backup}`);
        } else {
            scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-migration-'));
            const snapshot = path.join(scratch, 'preview.sqlite');
            await source.backup(snapshot);
            sql = new Database(snapshot, { fileMustExist: true });
        }
        sql.pragma('foreign_keys = ON');
        sql.pragma('busy_timeout = 5000');
        const batch = apply && mode === 'apply' ? randomUUID() : null;
        const result = sql.transaction(() => {
            initPlaceTagSchema(sql);
            taste.initTasteAxesSchema(sql);
            if (mode === 'export') return exportTags(sql);
            if (mode === 'rollback') return rollbackBatch(sql, values.batch);
            return applyDraft(sql, input, batch);
        }).immediate();
        if (mode === 'export') {
            if (path.resolve(values.out) === dbFile) throw new Error('导出文件不能覆盖数据库');
            fs.writeFileSync(values.out, JSON.stringify(result, null, 2) + '\n');
            console.log(JSON.stringify({ tags: result.tags.length, out: path.resolve(values.out) }));
        } else console.log(JSON.stringify({ preview: !apply, ...(batch && { batch_id: batch }), ...result }));
    } finally {
        if (sql !== source) sql.close();
        source.close();
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
}

if (require.main === module) main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
