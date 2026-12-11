'use strict';

function allowDinnerImages(sql, table) {
    const definition = sql.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
    const oldKinds = /CHECK\s*\(\s*kind\s+IN\s*\(\s*'place'\s*,\s*'avatar'\s*\)\s*\)/i;
    if (!oldKinds.test(definition)) return;
    const replacement = `__dinner_kind_${table}`;
    const schemaObjects = sql.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL")
        .all(table);
    const columns = sql.pragma(`table_info(${table})`).map(({ name }) => `"${name.replace(/"/g, '""')}"`).join(', ');
    sql.exec(`CREATE TABLE "${replacement}" ${definition.slice(definition.indexOf('('))
        .replace(oldKinds, "CHECK (kind IN ('place', 'avatar', 'dinner'))")};
        INSERT INTO "${replacement}" (${columns}) SELECT ${columns} FROM "${table}";
        DROP TABLE "${table}";
        ALTER TABLE "${replacement}" RENAME TO "${table}";`);
    for (const { sql: create } of schemaObjects) sql.exec(create);
}

function initImageModerationSchema(sql) {
    sql.exec(`
        CREATE TABLE IF NOT EXISTS ImageUpload (
            object_key TEXT PRIMARY KEY NOT NULL,
            url TEXT NOT NULL,
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('place', 'avatar', 'dinner')),
            source TEXT NOT NULL CHECK (source IN ('upload', 'avatar_current', 'log_match', 'revision', 'request', 'creator_guess')),
            request_id TEXT,
            bytes INTEGER,
            created_at_ms INTEGER
        );
        CREATE TABLE IF NOT EXISTS OssModerationEvent (
            id INTEGER PRIMARY KEY,
            dedupe_key TEXT NOT NULL UNIQUE,
            object_key TEXT NOT NULL,
            bucket TEXT NOT NULL,
            code INTEGER,
            risk_level TEXT NOT NULL,
            raw_content TEXT NOT NULL,
            received_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS OssImageFlag (
            id INTEGER PRIMARY KEY,
            object_key TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL CHECK (kind IN ('place', 'avatar', 'dinner')),
            risk_level TEXT NOT NULL CHECK (risk_level IN ('high', 'medium', 'low')),
            labels TEXT NOT NULL,
            hit_count INTEGER NOT NULL DEFAULT 1,
            first_seen_ms INTEGER NOT NULL,
            last_seen_ms INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'removed', 'dismissed')),
            handled_by TEXT,
            handled_at_ms INTEGER,
            object_state TEXT NOT NULL DEFAULT 'in_place' CHECK (object_state IN ('in_place', 'quarantined', 'missing', 'move_failed')),
            cdn_state TEXT NOT NULL DEFAULT 'not_needed' CHECK (cdn_state IN ('not_needed', 'purged', 'failed', 'not_configured')),
            cdn_task_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_oss_image_flag_status ON OssImageFlag(status);
    `);
    sql.transaction(() => {
        allowDinnerImages(sql, 'ImageUpload');
        allowDinnerImages(sql, 'OssImageFlag');
    }).immediate();
}

module.exports = { initImageModerationSchema };
