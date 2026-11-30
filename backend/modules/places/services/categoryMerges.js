'use strict';

const PLACE_CATEGORY_MAX_LENGTH = 240;
const HTML_TAG_PATTERN = /<\/?[a-z][^>]*>/i;
const aliasesByDatabase = new WeakMap();
const defaultDatabase = () => require('../../../infrastructure/database').db._raw;

function parseCategoryNames(value) {
    return [...new Set(String(value || '').split(/[,，]/).map((item) => item.trim()).filter(Boolean))];
}

function categoryMergeEntries() {
    const { merges } = require('../categoryMerges.json');
    return Object.entries(merges).map(([source, target]) => ({ source, target }));
}

function getCategoryAliases(database = defaultDatabase()) {
    const cached = aliasesByDatabase.get(database);
    if (cached && !database.inTransaction) return cached;
    if (!database.pragma('table_info(Category)').some(({ name }) => name === 'status')) return [];
    const aliases = database.prepare(`
        SELECT alias.name, target.name AS target FROM Category alias
        JOIN Category target ON target.id = alias.merge_target_id AND target.status = 'public'
        WHERE alias.status = 'merged' ORDER BY alias.name COLLATE NOCASE
    `).all();
    if (!database.inTransaction) aliasesByDatabase.set(database, aliases);
    return aliases;
}

function invalidateCategoryAliases(database) {
    aliasesByDatabase.delete(database);
}

function canonicalCategoryName(name, database) {
    return canonicalCategoryNames([name], database)[0] || '';
}

function canonicalCategoryNames(names, database = defaultDatabase()) {
    const aliases = new Map(getCategoryAliases(database).map(({ name, target }) => [name.toLowerCase(), target]));
    const seen = new Set();
    const result = [];
    for (const name of names || []) {
        const raw = String(name || '').trim();
        const value = aliases.get(raw.toLowerCase()) || raw;
        const key = value.toLowerCase();
        if (!value || seen.has(key)) continue;
        seen.add(key);
        result.push(value);
    }
    return result;
}

function getCategoryNameLength(value) {
    return Array.from(value).reduce((length, character) => length + (character.codePointAt(0) > 0x7f ? 2 : 1), 0);
}

function normalizeTagName(value) {
    if (typeof value !== 'string') return { error: '分类名称必须是字符串' };
    const name = value.trim().replace(/\s+/g, ' ');
    if (!name) return { error: '分类名称不能为空' };
    if (/[,，]/.test(name)) return { error: '分类名称不能包含逗号' };
    if (HTML_TAG_PATTERN.test(name)) return { error: '分类名称仅支持纯文本' };
    if (getCategoryNameLength(name) > 16) return { error: '分类名称不能超过8个汉字或16个英文字符' };
    return { name };
}

function normalizeCategoryList(value) {
    const names = [];
    const seen = new Set();
    for (const item of parseCategoryNames(value)) {
        const { name, error } = normalizeTagName(item);
        if (error) return { error: `分类“${item}”无效：${error}` };
        if (seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        names.push(name);
    }
    return { value: names.join(', '), names };
}

module.exports = { parseCategoryNames, canonicalCategoryName, canonicalCategoryNames, categoryMergeEntries,
    getCategoryAliases, invalidateCategoryAliases, normalizeTagName, normalizeCategoryList,
    getCategoryNameLength, PLACE_CATEGORY_MAX_LENGTH, HTML_TAG_PATTERN };
