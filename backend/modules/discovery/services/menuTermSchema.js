'use strict';

// 菜单照片抽菜名（menuSearchTerms.js）的两张表：
// PlaceMenuTermJob 按图片文件名缓存每张菜单照片抽到的菜名（同一张图只抽一次，地址从本地换成 OSS 也不重抽）；
// MenuTermWorkerState 记后台最近一次成功和失败，供管理页查看。
function initMenuTermSchema(database) {
    database.exec(`
        CREATE TABLE IF NOT EXISTS PlaceMenuTermJob (
            image_key TEXT PRIMARY KEY,
            image_url TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'error')),
            terms TEXT,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_retry_at INTEGER,
            model TEXT,
            last_error TEXT,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS MenuTermWorkerState (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            last_success_at TEXT,
            last_error_at TEXT,
            last_error TEXT
        );
        INSERT OR IGNORE INTO MenuTermWorkerState (id) VALUES (1);
    `);
}

module.exports = { initMenuTermSchema };
