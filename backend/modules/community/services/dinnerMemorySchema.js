const { randomBytes, randomInt } = require('node:crypto');

const ALBUM_KEY_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const ALBUM_KEY_LENGTH = 12;
const ALBUM_KEY_PATTERN = /^[0-9A-Z]{12}$/;

function newDinnerKey() {
    return randomBytes(16).toString('base64url');
}

// 相册密钥放进纪念卡的二维码：全大写字母和数字，整条链接能用二维码的字母数字模式编码，格子少一半左右。
// 12 位约 62 位随机性，只能打开相册，相册接口另有限流。
function newAlbumKey() {
    return Array.from({ length: ALBUM_KEY_LENGTH }, () => ALBUM_KEY_ALPHABET[randomInt(ALBUM_KEY_ALPHABET.length)]).join('');
}

function initDinnerMemorySchema(sql) {
    sql.transaction(() => {
        const columns = new Set(sql.pragma('table_info(DinnerEvent)').map(({ name }) => name));
        if (!columns.has('place_id')) {
            sql.exec('ALTER TABLE DinnerEvent ADD COLUMN place_id INTEGER REFERENCES Place(id) ON DELETE SET NULL');
        }
        if (!columns.has('album_key')) sql.exec('ALTER TABLE DinnerEvent ADD COLUMN album_key TEXT');
        sql.exec(`
            CREATE INDEX IF NOT EXISTS idx_dinnerevent_place ON DinnerEvent(place_id);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_dinnerevent_album_key
                ON DinnerEvent(album_key) WHERE album_key IS NOT NULL;
            CREATE TABLE IF NOT EXISTS DinnerCard (
                dinner_id INTEGER PRIMARY KEY REFERENCES DinnerEvent(id) ON DELETE CASCADE,
                style TEXT NOT NULL CHECK (style IN ('fade', 'frame')),
                title TEXT,
                description TEXT,
                background_url TEXT,
                background_photo_ids TEXT,
                updated_by TEXT REFERENCES User(id) ON DELETE SET NULL,
                updated_at TEXT
            );
            CREATE TABLE IF NOT EXISTS DinnerPhoto (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dinner_id INTEGER NOT NULL REFERENCES DinnerEvent(id) ON DELETE CASCADE,
                uploader_id TEXT NOT NULL REFERENCES User(id) ON DELETE CASCADE,
                url TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_dinner_photo_dinner ON DinnerPhoto(dinner_id, id);
            CREATE INDEX IF NOT EXISTS idx_dinner_photo_uploader ON DinnerPhoto(uploader_id, created_at);
            CREATE TABLE IF NOT EXISTS DinnerPhotoUploadDay (
                uploader_id TEXT PRIMARY KEY NOT NULL REFERENCES User(id) ON DELETE CASCADE,
                day_start TEXT NOT NULL,
                count INTEGER NOT NULL
            );
        `);
        if (!sql.pragma('table_info(DinnerCard)').some(({ name }) => name === 'background_photo_ids')) {
            sql.exec('ALTER TABLE DinnerCard ADD COLUMN background_photo_ids TEXT');
        }
        // 私密聚餐补上相册密钥；早期测试库里的旧格式（base64url）换成新格式
        const rows = sql.prepare("SELECT id, album_key FROM DinnerEvent WHERE visibility = 'private'").all();
        const update = sql.prepare('UPDATE DinnerEvent SET album_key = ? WHERE id = ?');
        for (const { id, album_key } of rows) if (!ALBUM_KEY_PATTERN.test(album_key || '')) update.run(newAlbumKey(), id);
    }).immediate();
}

module.exports = { initDinnerMemorySchema, newDinnerKey, newAlbumKey, ALBUM_KEY_PATTERN };
