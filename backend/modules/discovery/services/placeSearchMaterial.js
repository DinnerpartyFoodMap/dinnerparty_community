'use strict';

const { markdownToPlainText } = require('../../places/services/markdownText');
const { parseCategoryNames } = require('../../places/services/categoryMerges');

const statements = new WeakMap();
const defaultDatabase = () => require('../../../infrastructure/database').db._raw;

function plainSearchDescription(description) {
    return markdownToPlainText(description).replace(/\s+/g, ' ').trim();
}

function searchMaterials(database, places, description = plainSearchDescription) {
    if (!places.length) return new Map();
    const material = new Map();
    const publicTags = new Map();
    for (const place of places) {
        material.set(place.id, { searchCategoryText: place.category ?? '', profileDescription: description(place.description), terms: [], menu: [] });
        publicTags.set(place.id, new Set(parseCategoryNames(place.category).map((name) => name.toLowerCase())));
    }
    let select = database && statements.get(database);
    if (database && !select && database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'PlaceSearchTerm'").get()) {
        select = database.prepare(`
            SELECT place_id, term, source FROM PlaceSearchTerm
            WHERE place_id IN (SELECT value FROM json_each(?)) AND removed_at IS NULL
            ORDER BY place_id, term COLLATE NOCASE
        `);
        statements.set(database, select);
    }
    if (select) {
        const ids = places.map(({ id }) => id).filter(Number.isSafeInteger);
        for (const row of select.iterate(JSON.stringify(ids))) {
            if (publicTags.get(row.place_id).has(row.term.toLowerCase())) continue;
            material.get(row.place_id)[row.source === 'menu' ? 'menu' : 'terms'].push(row.term);
        }
    }
    for (const item of material.values()) {
        if (item.terms.length) item.searchCategoryText += `；搜索词：${item.terms.join(', ')}`;
        if (item.menu.length) item.profileDescription += `\n菜单照片里的菜名：${item.menu.join(', ')}`;
    }
    return material;
}

function searchMaterial(place = {}, database, description) {
    const source = Number.isSafeInteger(place.id) ? database ?? defaultDatabase() : null;
    return searchMaterials(source, [place], description).get(place.id);
}

module.exports = { searchMaterials, searchMaterial, plainSearchDescription };
