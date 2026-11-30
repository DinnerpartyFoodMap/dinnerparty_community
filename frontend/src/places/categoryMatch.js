// 标签搜索的匹配规则：添加地点的标签选择器（CategorySelector）、网页筛选面板与 iOS 原生筛选面板共用。
// 分数越小越靠前：完全相同 0，前缀 1，包含 2，被查询包含 2.5，按顺序出现 3 / 3.5，差一个字 4；不匹配为 Infinity。

export function normalizeMatchValue(value) {
    return String(value || '')
        .normalize('NFKC')
        .toLocaleLowerCase()
        .replace(/[\s·•_\-—()（）/\\]+/g, '');
}

export function getEditDistance(leftValue, rightValue) {
    const left = Array.from(leftValue);
    const right = Array.from(rightValue);
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

    for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
        const current = [leftIndex];
        for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
            const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
            current[rightIndex] = Math.min(
                current[rightIndex - 1] + 1,
                previous[rightIndex] + 1,
                previous[rightIndex - 1] + substitutionCost
            );
        }
        previous = current;
    }
    return previous[right.length];
}

function isSubsequence(needle, haystack) {
    const target = Array.from(needle);
    let index = 0;
    for (const character of haystack) {
        if (character === target[index]) index += 1;
        if (index === target.length) return true;
    }
    return false;
}

export function getMatchScore(option, rawQuery) {
    const candidate = normalizeMatchValue(option);
    const query = normalizeMatchValue(rawQuery);
    if (!candidate || !query) return Number.POSITIVE_INFINITY;
    if (candidate === query) return 0;
    if (candidate.startsWith(query)) return 1;
    if (candidate.includes(query)) return 2;
    const candidateLength = Array.from(candidate).length;
    const queryLength = Array.from(query).length;
    const minimumLength = Math.min(candidateLength, queryLength);
    if (minimumLength >= 2 && query.includes(candidate)) return 2.5;
    if (isSubsequence(query, candidate)) return 3;
    if (minimumLength >= 2 && isSubsequence(candidate, query)) return 3.5;
    if (Math.max(candidateLength, queryLength) >= 2 && getEditDistance(candidate, query) <= 1) return 4;
    return Number.POSITIVE_INFINITY;
}

/** 按匹配分数排序后的名称（不匹配的去掉）；同分按中文排序 */
export function matchTagNames(names, query) {
    return names
        .map((name) => ({ name, score: getMatchScore(name, query) }))
        .filter((item) => Number.isFinite(item.score))
        .sort((left, right) => left.score - right.score || left.name.localeCompare(right.name, 'zh-CN'))
        .map((item) => item.name);
}

/** 查询正好是已并入的旧词时，返回 { name, target }（aliases 来自 GET /categories/aliases） */
export function findTagAlias(aliases, query) {
    const key = normalizeMatchValue(query);
    if (!key) return null;
    return (aliases || []).find((alias) => normalizeMatchValue(alias.name) === key) || null;
}

/**
 * 筛选面板要显示的标签（网页 PlaceFilterPanel 与 iOS 原生 filterChromeSheet 共用）。
 * 没有搜索词：常用标签 + 已选的；展开时全部。有搜索词：已选的固定在前，后面是匹配的标签（含不常用的）；
 * 搜索词正好是已并入的旧词时给出 alias（{ name, target }），由界面提示并可一键选目标标签。
 * 返回 { shown, othersCount, alias, searching }
 */
export function tagSearchView({ categories = [], picked = [], showAll = false, query = '', aliases = [] }) {
    const common = categories.filter((item) => item.is_common).map((item) => item.name);
    const others = categories.filter((item) => !item.is_common).map((item) => item.name);
    const trimmed = String(query || '').trim();
    if (!trimmed) {
        const shown = showAll ? [...common, ...others] : [...common, ...picked.filter((tag) => !common.includes(tag))];
        return { shown, othersCount: others.length, alias: null, searching: false };
    }
    const names = [...common, ...others];
    const matches = matchTagNames(names, trimmed);
    const shown = [...new Set([...picked, ...matches])];
    const found = findTagAlias(aliases, trimmed);
    const alias = found && names.includes(found.target) ? found : null;
    return { shown, othersCount: others.length, alias, searching: true, matchCount: matches.length };
}

/** 标签长度：中文等非 ASCII 字符算 2，与后端 8 个汉字 / 16 个英文字符的限制一致 */
export function getCategoryLength(value) {
    return Array.from(value).reduce((length, character) => (
        length + (character.codePointAt(0) > 0x7f ? 2 : 1)
    ), 0);
}
