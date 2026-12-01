// 新增地点初筛（见 doc/placeModeration.md）：Place.moderation_status 在 database.js 与其他 Place 列一起补齐，
// 这里补 PlaceRequest 的复核字段和 PlaceModeration 任务表。
function initPlaceModerationSchema(database) {
    const requestColumns = database.prepare("PRAGMA table_info('PlaceRequest')").all().map((column) => column.name);
    if (!requestColumns.includes('request_type')) {
        database.exec("ALTER TABLE PlaceRequest ADD COLUMN request_type TEXT NOT NULL DEFAULT 'modify'");
    }
    if (!requestColumns.includes('moderation')) {
        database.exec('ALTER TABLE PlaceRequest ADD COLUMN moderation TEXT');
    }
    database.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_placerequest_open_create
        ON PlaceRequest(place_id) WHERE request_type = 'create' AND status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_place_hidden_creator
        ON Place(creator_id) WHERE moderation_status <> 'visible';
      CREATE TABLE IF NOT EXISTS PlaceModeration (
        place_id INTEGER PRIMARY KEY REFERENCES Place(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        checks INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT,
        report TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    // PlaceModeration.status：checking / passed / flagged（被 AI 拦下，等管理员）/ manual（只等人工复核）/ rejected。
    // 2026-12 以前，驳回后创建者修改、重新提交的地点仍记为 flagged；改成 manual，免得在创建者那里亮“需要处理”的小红点
    database.prepare(`UPDATE PlaceModeration SET status = 'manual'
        WHERE status = 'flagged' AND place_id IN (
          SELECT p.id FROM Place p JOIN PlaceRequest r ON r.place_id = p.id
          WHERE p.moderation_status = 'pending' AND r.request_type = 'create' AND r.status = 'pending' AND r.note = ?)`)
        .run('驳回后创建者修改，重新提交复核');
    // 驳回的地点以前也记为 flagged
    database.exec(`UPDATE PlaceModeration SET status = 'rejected'
        WHERE status = 'flagged' AND place_id IN (SELECT id FROM Place WHERE moderation_status = 'rejected')`);
}

module.exports = { initPlaceModerationSchema };
