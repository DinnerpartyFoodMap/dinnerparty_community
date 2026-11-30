'use strict';

const { categoryMergeEntries, invalidateCategoryAliases, parseCategoryNames, PLACE_CATEGORY_MAX_LENGTH } = require('./categoryMerges');
const { SYSTEM_TAGS } = require('./placeTags');

function initPlaceTagSchema(database) {
    database.transaction(() => {
        const columns = new Set(database.pragma('table_info(Category)').map(({ name }) => name));
        for (const definition of [
            "status TEXT NOT NULL DEFAULT 'public' CHECK(status IN ('public','pending','search','merged','blocked'))",
            'merge_target_id INTEGER REFERENCES Category(id)',
            'keep_as_term INTEGER NOT NULL DEFAULT 0 CHECK(keep_as_term IN (0,1))',
            'axes TEXT',
            'reviewed_by TEXT',
            'reviewed_at TEXT'
        ]) {
            if (!columns.has(definition.split(' ')[0])) database.exec(`ALTER TABLE Category ADD COLUMN ${definition}`);
        }
        database.exec(`
            CREATE INDEX IF NOT EXISTS idx_category_status ON Category(status);
            CREATE INDEX IF NOT EXISTS idx_category_target ON Category(merge_target_id);
            CREATE TABLE IF NOT EXISTS PlaceSearchTerm (
                place_id INTEGER NOT NULL REFERENCES Place(id) ON DELETE CASCADE,
                term TEXT COLLATE NOCASE NOT NULL,
                source TEXT NOT NULL CHECK(source IN ('tag','admin','menu')),
                created_by TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                removed_at TEXT,
                removed_by TEXT,
                PRIMARY KEY(place_id, term)
            );
            CREATE INDEX IF NOT EXISTS idx_place_search_term_term ON PlaceSearchTerm(term, place_id);
            CREATE TABLE IF NOT EXISTS PlaceTagSubmission (
                place_id INTEGER NOT NULL REFERENCES Place(id) ON DELETE CASCADE,
                category_id INTEGER NOT NULL REFERENCES Category(id) ON DELETE CASCADE,
                user_id TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY(place_id, category_id)
            );
            CREATE INDEX IF NOT EXISTS idx_tag_submission_category ON PlaceTagSubmission(category_id, place_id);
            CREATE TABLE IF NOT EXISTS TagMigrationLog (
                batch_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                record_key TEXT NOT NULL,
                before_json TEXT,
                after_json TEXT,
                PRIMARY KEY(batch_id, kind, record_key)
            );
            CREATE TABLE IF NOT EXISTS PlaceTagSchemaMigration (name TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS PlaceTagLegacyCategory (
                place_id INTEGER PRIMARY KEY REFERENCES Place(id) ON DELETE CASCADE,
                original_category TEXT NOT NULL,
                normalized_category TEXT NOT NULL
            );
        `);
        const active = (prefix) => `${prefix}.source IN ('tag','admin') AND ${prefix}.removed_at IS NULL AND NOT EXISTS (
            SELECT 1 FROM Place p, json_each('[' || replace(json_quote(replace(COALESCE(p.category, ''), '，', ',')), ',', '","') || ']') t
            WHERE p.id = ${prefix}.place_id AND trim(t.value) = ${prefix}.term COLLATE NOCASE
        )`;
        const moved = 'OLD.term IS NOT NEW.term COLLATE BINARY OR OLD.place_id IS NOT NEW.place_id';
        const dirty = {
            INSERT: `id = NEW.place_id AND (${active('NEW')})`,
            DELETE: `id = OLD.place_id AND (${active('OLD')})`,
            UPDATE: `(id = OLD.place_id AND (${active('OLD')}) AND (NOT (${active('NEW')}) OR ${moved}))
                OR (id = NEW.place_id AND (${active('NEW')}) AND (NOT (${active('OLD')}) OR ${moved}))`
        };
        for (const [event, changed] of Object.entries(dirty)) {
            database.exec(`CREATE TRIGGER IF NOT EXISTS search_term_vector_${event} AFTER ${event} ON PlaceSearchTerm
                BEGIN UPDATE Place SET has_vector = 0 WHERE has_vector <> 0 AND (${changed}); END`);
        }
        const insert = database.prepare('INSERT OR IGNORE INTO Category(name) VALUES (?)');
        for (const name of SYSTEM_TAGS) insert.run(name);
        if (!database.prepare("INSERT OR IGNORE INTO PlaceTagSchemaMigration VALUES ('legacy-aliases')").run().changes) return;
        const places = database.prepare("SELECT id, category FROM Place WHERE COALESCE(category, '') <> ''").all();
        for (const { category } of places) for (const name of parseCategoryNames(category)) insert.run(name);
        const update = database.prepare(`
            UPDATE Category SET status = 'merged', merge_target_id = (SELECT id FROM Category WHERE name = ?)
            WHERE name = ?
        `);
        const aliases = new Map();
        for (const { source, target } of categoryMergeEntries()) {
            if (SYSTEM_TAGS.has(source)) continue;
            aliases.set(source.toLowerCase(), target);
            insert.run(target);
            insert.run(source);
            update.run(target, source);
        }
        const stage = database.prepare('INSERT INTO PlaceTagLegacyCategory VALUES (?, ?, ?)');
        const replace = require('./tagDecisions').replacePlaceCategory;
        for (const place of places) {
            const names = parseCategoryNames(place.category);
            if (!names.some((name) => aliases.has(name.toLowerCase()))) continue;
            const unique = new Map();
            for (const name of names) {
                const target = aliases.get(name.toLowerCase()) ?? name;
                const key = target.toLowerCase();
                if (unique.has(key)) continue;
                if ([...unique.values(), target].join(', ').length <= PLACE_CATEGORY_MAX_LENGTH) unique.set(key, target);
            }
            const normalized = [...unique.values()].join(', ');
            stage.run(place.id, place.category, normalized);
            replace(database, place, normalized);
        }
    }).immediate();
    invalidateCategoryAliases(database);
}

module.exports = { initPlaceTagSchema };
