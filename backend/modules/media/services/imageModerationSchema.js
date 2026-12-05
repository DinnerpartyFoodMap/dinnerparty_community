'use strict';

function initImageModerationSchema(sql) {
    sql.exec(`
        CREATE TABLE IF NOT EXISTS ImageUpload (
            object_key TEXT PRIMARY KEY NOT NULL,
            url TEXT NOT NULL,
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('place', 'avatar')),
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
            kind TEXT NOT NULL CHECK (kind IN ('place', 'avatar')),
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
}

module.exports = { initImageModerationSchema };
