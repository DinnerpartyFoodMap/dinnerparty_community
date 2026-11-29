const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const logger = require('./logger');
const { backendPath } = require('./paths');

const configuredDbFile = String(process.env.DB_FILE || '').trim();
const dbFile = configuredDbFile
    ? (path.isAbsolute(configuredDbFile) ? configuredDbFile : backendPath(configuredDbFile))
    : backendPath('data.sqlite');
const SQLITE_UUID_EXPR = "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))";
const DB_SLOW_QUERY_MS = Math.max(1, Math.min(600000, Number.parseInt(process.env.DB_SLOW_QUERY_MS || '100', 10) || 100));
const DB_BUSY_TIMEOUT_MS = Math.max(100, Math.min(60000, Number.parseInt(process.env.DB_BUSY_TIMEOUT_MS || '5000', 10) || 5000));
const LEGACY_USER_REFERENCE_COLUMNS = {
    Place: ['creator_id', 'updated_by'],
    Comment: ['user_id'],
    AdminAudit: ['admin_id', 'target_user_id'],
    SiteNotice: ['created_by'],
    PlaceRequest: ['requester_id', 'reviewed_by'],
    DinnerEvent: ['creator_id'],
    Favorite: ['user_id'],
    Category: ['created_by']
};

function queryFinished(operation, sql, startedAt) {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    if (durationMs < DB_SLOW_QUERY_MS) return;
    logger.warn('Slow SQLite query', {
        event: 'database.query.slow',
        operation,
        sql: String(sql || '').slice(0, 2000),
        durationMs: Number(durationMs.toFixed(1))
    });
}

function queryFailed(operation, sql, error) {
    logger.error('SQLite query failed', {
        event: 'database.query.failed',
        operation,
        sql: String(sql || '').slice(0, 2000),
        error
    });
}

function loadInitialCategories() {
    const seedPath = backendPath('seeds', 'categories.json');
    try {
        const data = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
        return Array.isArray(data) ? data : [];
    } catch (error) {
        console.warn('Failed to load category seed data:', error.message);
        return [];
    }
}

function parseCategoryNames(value) {
    return String(value || '')
        .split(/[,，]/)
        .map((item) => item.trim())
        .filter(Boolean);
}

let rawDb;
let vectorSearchAvailable = false;
try {
    rawDb = new Database(dbFile);
} catch (e) {
    console.error('Failed to open DB:', e && e.message);
    throw e;
}

// WAL allows readers to continue while the backend or the QQ whitelist worker
// is writing. SQLite still serializes writers, so transactions below remain
// deliberately short and contain no network work.
try {
    rawDb.pragma(`busy_timeout = ${DB_BUSY_TIMEOUT_MS}`);
    rawDb.pragma('foreign_keys = ON');
    rawDb.pragma('journal_mode = WAL');
    rawDb.pragma('synchronous = NORMAL');
} catch (error) {
    logger.warn('Failed to apply recommended SQLite pragmas', {
        event: 'database.pragma.failed',
        error
    });
}

try {
    const sqliteVec = require('sqlite-vec');
    sqliteVec.load(rawDb);
    vectorSearchAvailable = true;
} catch (error) {
    console.warn('sqlite-vec is unavailable; vector search will stay disabled:', error.message);
}

// Provide a small wrapper that mimics the sqlite3 async callback API used across the codebase
const db = {
    run(sql, params, cb) {
        if (typeof params === 'function') {
            cb = params;
            params = [];
        }
        if (params == null) params = [];
        const args = Array.isArray(params) ? params : [params];
        const startedAt = process.hrtime.bigint();
        try {
            const stmt = rawDb.prepare(sql);
            const info = stmt.run(...args);
            queryFinished('run', sql, startedAt);
            if (cb) {
                const thisObj = { lastID: info.lastInsertRowid, changes: info.changes };
                process.nextTick(() => cb.call(thisObj, null));
            }
            return info;
        } catch (err) {
            queryFailed('run', sql, err);
            if (cb) process.nextTick(() => cb(err));
            else throw err;
        }
    },
    get(sql, params, cb) {
        if (typeof params === 'function') {
            cb = params;
            params = [];
        }
        if (params == null) params = [];
        const args = Array.isArray(params) ? params : [params];
        const startedAt = process.hrtime.bigint();
        try {
            const stmt = rawDb.prepare(sql);
            const row = stmt.get(...args);
            queryFinished('get', sql, startedAt);
            if (cb) process.nextTick(() => cb(null, row));
            return row;
        } catch (err) {
            queryFailed('get', sql, err);
            if (cb) process.nextTick(() => cb(err));
            else throw err;
        }
    },
    all(sql, params, cb) {
        if (typeof params === 'function') {
            cb = params;
            params = [];
        }
        if (params == null) params = [];
        const args = Array.isArray(params) ? params : [params];
        const startedAt = process.hrtime.bigint();
        try {
            const stmt = rawDb.prepare(sql);
            const rows = stmt.all(...args);
            queryFinished('all', sql, startedAt);
            if (cb) process.nextTick(() => cb(null, rows));
            return rows;
        } catch (err) {
            queryFailed('all', sql, err);
            if (cb) process.nextTick(() => cb(err));
            else throw err;
        }
    },
    serialize(fn) {
        if (typeof fn === 'function') {
            try {
                fn();
            } catch (e) {
                throw e;
            }
        }
    },
    close(cb) {
        try {
            rawDb.close();
            if (cb) process.nextTick(() => cb(null));
        } catch (err) {
            if (cb) process.nextTick(() => cb(err));
            else throw err;
        }
    },
    _raw: rawDb
};

function migrateUserTableToUuidIfNeeded() {
    const table = rawDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='User'").get();
    if (!table) return;

    const cols = rawDb.prepare("PRAGMA table_info('User')").all();
    const idCol = cols.find((c) => c.name === 'id');
    const idType = String((idCol && idCol.type) || '').toUpperCase();
    const isUuidPrimaryKey = !!idCol && idCol.pk === 1 && idType.includes('TEXT');
    if (isUuidPrimaryKey) return;

    const colNames = new Set(cols.map((c) => c.name));
    const hasCol = (name) => colNames.has(name);

    const selectExpr = [
        'id_map.new_id AS id',
        `${hasCol('username') ? 'username' : 'NULL'} AS username`,
        `${hasCol('password') ? 'password' : 'NULL'} AS password`,
        `${hasCol('avatar') ? 'avatar' : 'NULL'} AS avatar`,
        `${hasCol('admin_level') ? 'admin_level' : 'NULL'} AS admin_level`,
        `${hasCol('created_time') ? 'created_time' : 'CURRENT_TIMESTAMP'} AS created_time`,
        `${hasCol('is_banned') ? 'is_banned' : '0'} AS is_banned`,
        `${hasCol('ban_reason') ? 'ban_reason' : 'NULL'} AS ban_reason`,
        `${hasCol('ban_expires') ? 'ban_expires' : 'NULL'} AS ban_expires`,
        `${hasCol('map_settings') ? 'map_settings' : 'NULL'} AS map_settings`,
        `${hasCol('qq') ? 'qq' : 'NULL'} AS qq`,
        `${hasCol('avatar_blob') ? 'avatar_blob' : 'NULL'} AS avatar_blob`,
        `${hasCol('avatar_url') ? 'avatar_url' : 'NULL'} AS avatar_url`
    ].join(', ');

    console.log('Migrating User.id to TEXT UUID primary key...');
    rawDb.exec('BEGIN');
    try {
        rawDb.exec(`CREATE TABLE "__User_id_map" (
            old_id TEXT PRIMARY KEY,
            new_id TEXT NOT NULL UNIQUE
        );`);
        rawDb.exec(`INSERT INTO "__User_id_map" (old_id, new_id)
                    SELECT CAST(id AS TEXT),
                           CASE WHEN typeof(id) = 'text' AND length(trim(id)) > 0
                                THEN id ELSE ${SQLITE_UUID_EXPR} END
                    FROM User;`);

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "__User_uuid_migration" (
            id TEXT PRIMARY KEY,
            username TEXT UNIQUE,
            password TEXT,
            avatar TEXT,
            admin_level TEXT,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP,
            is_banned INTEGER DEFAULT 0,
            ban_reason TEXT,
            ban_expires DATETIME,
            map_settings TEXT,
            qq TEXT,
            avatar_blob BLOB,
            avatar_url TEXT
        );`);

        rawDb.exec(`INSERT INTO "__User_uuid_migration" (id, username, password, avatar, admin_level, created_time, is_banned, ban_reason, ban_expires, map_settings, qq, avatar_blob, avatar_url)
                    SELECT ${selectExpr}
                    FROM User
                    JOIN "__User_id_map" AS id_map ON id_map.old_id = CAST(User.id AS TEXT);`);

        // Rewrite every known user reference with the exact old->new mapping
        // before replacing User. References to already-deleted users are kept
        // untouched so audit/history rows are not silently discarded.
        for (const [tableName, columnNames] of Object.entries(LEGACY_USER_REFERENCE_COLUMNS)) {
            const table = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
            if (!table) continue;
            const existingColumns = new Set(
                rawDb.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all().map((column) => column.name)
            );
            for (const columnName of columnNames) {
                if (!existingColumns.has(columnName)) continue;
                const column = quoteIdentifier(columnName);
                rawDb.exec(`UPDATE ${quoteIdentifier(tableName)}
                            SET ${column} = (
                                SELECT new_id FROM "__User_id_map"
                                WHERE old_id = CAST(${quoteIdentifier(tableName)}.${column} AS TEXT)
                            )
                            WHERE ${column} IS NOT NULL
                              AND EXISTS (
                                  SELECT 1 FROM "__User_id_map"
                                  WHERE old_id = CAST(${quoteIdentifier(tableName)}.${column} AS TEXT)
                              );`);
            }
        }

        rawDb.exec('DROP TABLE User;');
        rawDb.exec('ALTER TABLE "__User_uuid_migration" RENAME TO User;');
        rawDb.exec('DROP TABLE "__User_id_map";');
        rawDb.exec('COMMIT');
        console.log('Migration complete: User.id is now UUID text primary key.');
    } catch (e) {
        rawDb.exec('ROLLBACK');
        throw e;
    }
}

const USER_REFERENCE_TABLES = [
    {
        name: 'Place',
        userColumns: ['creator_id', 'updated_by'],
        createSql: `CREATE TABLE "Place" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT,
            description TEXT,
            latitude REAL,
            longitude REAL,
            category TEXT,
            per_person_cost INTEGER,
            creator_id TEXT,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_time DATETIME,
            updated_by TEXT,
            exterior_images TEXT,
            menu_images TEXT,
            has_vector INTEGER NOT NULL DEFAULT 0,
            vector_updated_at DATETIME,
            address TEXT,
            moderation_status TEXT NOT NULL DEFAULT 'visible'
        )`
    },
    {
        name: 'Comment',
        userColumns: ['user_id'],
        createSql: `CREATE TABLE "Comment" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            place_id INTEGER,
            user_id TEXT,
            content TEXT,
            rating INTEGER,
            time DATETIME DEFAULT CURRENT_TIMESTAMP
        )`
    },
    {
        name: 'AdminAudit',
        userColumns: ['admin_id', 'target_user_id'],
        requiredColumns: ['ip', 'request_id'],
        createSql: `CREATE TABLE "AdminAudit" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            admin_id TEXT,
            action TEXT,
            target_user_id TEXT,
            details TEXT,
            ip TEXT,
            request_id TEXT,
            time DATETIME DEFAULT CURRENT_TIMESTAMP
        )`
    },
    {
        name: 'SiteNotice',
        userColumns: ['created_by'],
        createSql: `CREATE TABLE "SiteNotice" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            color_key TEXT NOT NULL,
            created_by TEXT,
            is_active INTEGER DEFAULT 1,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        )`
    },
    {
        name: 'PlaceRequest',
        userColumns: ['requester_id', 'reviewed_by'],
        createSql: `CREATE TABLE "PlaceRequest" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            place_id INTEGER,
            requester_id TEXT,
            proposed TEXT,
            note TEXT,
            status TEXT DEFAULT 'pending',
            reviewed_by TEXT,
            reviewed_time DATETIME,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP,
            request_type TEXT NOT NULL DEFAULT 'modify',
            moderation TEXT
        )`
    },
    {
        name: 'DinnerEvent',
        userColumns: ['creator_id'],
        nullableColumns: ['place_name', 'start_time'],
        createSql: `CREATE TABLE "DinnerEvent" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            description TEXT,
            place_name TEXT,
            start_time DATETIME,
            max_participants INTEGER,
            contact_info TEXT,
            visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private')),
            share_key TEXT,
            qq_group TEXT,
            qq_group_link TEXT,
            accept_proposals INTEGER NOT NULL DEFAULT 1 CHECK (accept_proposals IN (0, 1)),
            status TEXT DEFAULT 'open',
            creator_id TEXT NOT NULL,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_time DATETIME
        )`
    },
    {
        name: 'Favorite',
        userColumns: ['user_id'],
        createSql: `CREATE TABLE "Favorite" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            place_id INTEGER NOT NULL,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, place_id)
        )`
    }
];

function quoteIdentifier(value) {
    return `"${String(value).replace(/"/g, '""')}"`;
}

function migrateUserReferenceColumnsToText() {
    const pending = USER_REFERENCE_TABLES.filter((definition) => {
        const table = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(definition.name);
        if (!table) return false;
        const columns = rawDb.prepare(`PRAGMA table_info(${quoteIdentifier(definition.name)})`).all();
        const byName = new Map(columns.map((column) => [column.name, column]));
        const hasWrongIdType = definition.userColumns.some((name) => {
            const column = byName.get(name);
            return column && String(column.type || '').toUpperCase() !== 'TEXT';
        });
        const hasMissingColumn = (definition.requiredColumns || []).some((name) => !byName.has(name));
        const hasUnexpectedNotNull = (definition.nullableColumns || []).some(name => byName.get(name)?.notnull);
        return hasWrongIdType || hasMissingColumn || hasUnexpectedNotNull;
    });
    if (!pending.length) return;

    const migrate = rawDb.transaction(() => {
        for (const definition of pending) {
            const tableName = quoteIdentifier(definition.name);
            const backupNameValue = `__user_reference_migration_${definition.name}`;
            const backupName = quoteIdentifier(backupNameValue);
            const staleBackup = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(backupNameValue);
            if (staleBackup) throw new Error(`stale migration table exists: ${backupNameValue}`);

            const schemaObjects = rawDb.prepare(
                "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL"
            ).all(definition.name);
            const oldColumns = rawDb.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name);
            const sequence = rawDb.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(definition.name)?.seq;

            rawDb.exec(`ALTER TABLE ${tableName} RENAME TO ${backupName}`);
            rawDb.exec(definition.createSql);

            const newColumns = new Set(
                rawDb.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name)
            );
            const unknownColumns = oldColumns.filter((name) => !newColumns.has(name));
            if (unknownColumns.length) {
                throw new Error(`${definition.name} has columns missing from canonical schema: ${unknownColumns.join(', ')}`);
            }
            const insertColumns = oldColumns.map(quoteIdentifier).join(', ');
            const selectColumns = oldColumns.map((name) => (
                definition.userColumns.includes(name)
                    ? `CAST(${quoteIdentifier(name)} AS TEXT)`
                    : quoteIdentifier(name)
            )).join(', ');
            rawDb.exec(`INSERT INTO ${tableName} (${insertColumns}) SELECT ${selectColumns} FROM ${backupName}`);
            rawDb.exec(`DROP TABLE ${backupName}`);
            if (sequence != null) {
                const update = rawDb.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?');
                if (!update.run(sequence, definition.name).changes) {
                    rawDb.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(definition.name, sequence);
                }
            }
            schemaObjects.forEach((item) => rawDb.exec(item.sql));
        }
    });

    migrate.immediate();
    logger.info('Normalized legacy table columns', {
        event: 'database.migration.legacy_columns',
        tables: pending.map((definition) => definition.name)
    });
}

function init() {
    try {
        migrateUserTableToUuidIfNeeded();

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "User" (
            id TEXT PRIMARY KEY,
            username TEXT UNIQUE,
            password TEXT,
            avatar TEXT,
            admin_level TEXT,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);

        rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_user_admin_level ON User(admin_level);`);

        // Ensure User table has optional columns
        const userCols = rawDb.prepare("PRAGMA table_info('User')").all().map(r => r.name);
        const addIfMissing = (colDef) => {
            const colName = colDef.split(' ')[0];
            if (!userCols.includes(colName)) {
                try {
                    rawDb.exec(`ALTER TABLE User ADD COLUMN ${colDef}`);
                    console.log(`Migrated: ALTER TABLE User ADD COLUMN ${colDef}`);
                } catch (e) {
                    console.warn(`ALTER TABLE User ADD COLUMN ${colDef} failed:`, e.message);
                }
            }
        };
        addIfMissing('is_banned INTEGER DEFAULT 0');
        addIfMissing('ban_reason TEXT');
        addIfMissing('ban_expires DATETIME');
        addIfMissing('map_settings TEXT');
        addIfMissing('qq TEXT');
        addIfMissing('avatar_blob BLOB');
        addIfMissing('avatar_url TEXT');
        // 住民主页的两个小组件（accounts/services/userProfile.js），JSON 数组
        addIfMissing('profile_widgets TEXT');
        addIfMissing('favorites_public INTEGER NOT NULL DEFAULT 1 CHECK (favorites_public IN (0, 1))');
        // 绑定的手机号（11 位，大陆号码；accounts/services/phoneVerification.js）。注册时必填，老住民可以为空
        addIfMissing('phone TEXT');

        try {
            rawDb.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_user_qq ON User(qq);`);
        } catch (e) {
            console.warn('Failed to create idx_user_qq:', e.message);
        }
        try {
            rawDb.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_user_phone ON User(phone);`);
        } catch (e) {
            console.warn('Failed to create idx_user_phone:', e.message);
        }

        // 住民屏蔽（accounts/services/userRelations.js）：user_id 屏蔽了 blocked_id，只影响 user_id 自己看到的内容
        rawDb.exec(`CREATE TABLE IF NOT EXISTS UserBlock (
            user_id TEXT NOT NULL REFERENCES User(id) ON DELETE CASCADE,
            blocked_id TEXT NOT NULL REFERENCES User(id) ON DELETE CASCADE,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, blocked_id)
        );`);

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "Place" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT,
            description TEXT,
            latitude REAL,
            longitude REAL,
            category TEXT,
            per_person_cost INTEGER,
            creator_id TEXT,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);

        const placeCols = rawDb.prepare("PRAGMA table_info('Place')").all().map(r => r.name);
        const addPlaceIfMissing = (colDef) => {
            const colName = colDef.split(' ')[0];
            if (!placeCols.includes(colName)) {
                try {
                    rawDb.exec(`ALTER TABLE Place ADD COLUMN ${colDef}`);
                    console.log(`Migrated: ALTER TABLE Place ADD COLUMN ${colDef}`);
                } catch (e) {
                    console.warn(`ALTER TABLE Place ADD COLUMN ${colDef} failed:`, e.message);
                }
            }
        };
        addPlaceIfMissing('updated_time DATETIME');
        addPlaceIfMissing('updated_by TEXT');
        addPlaceIfMissing('exterior_images TEXT');
        addPlaceIfMissing('menu_images TEXT');
        addPlaceIfMissing('per_person_cost INTEGER');
        addPlaceIfMissing('has_vector INTEGER NOT NULL DEFAULT 0');
        addPlaceIfMissing('vector_updated_at DATETIME');
        addPlaceIfMissing('address TEXT');
        // 新增地点初筛：visible 所有人可见，checking / pending / rejected 只有创建者和管理员可见
        addPlaceIfMissing("moderation_status TEXT NOT NULL DEFAULT 'visible'");

        // Repair image URLs saved by older frontend builds that replaced the
        // configured cn.dinnerparty.cc backend with the apex domain.
        const repairedImageUrls = rawDb.prepare(`
            UPDATE Place
            SET exterior_images = REPLACE(
                    REPLACE(exterior_images, 'https://dinnerparty.cc:2053', 'https://cn.dinnerparty.cc:2053'),
                    'http://dinnerparty.cc:2053', 'https://cn.dinnerparty.cc:2053'
                ),
                menu_images = REPLACE(
                    REPLACE(menu_images, 'https://dinnerparty.cc:2053', 'https://cn.dinnerparty.cc:2053'),
                    'http://dinnerparty.cc:2053', 'https://cn.dinnerparty.cc:2053'
                )
            WHERE exterior_images LIKE '%://dinnerparty.cc:2053/%'
               OR menu_images LIKE '%://dinnerparty.cc:2053/%'
        `).run();
        if (repairedImageUrls.changes > 0) {
            console.log(`Repaired legacy image URLs in ${repairedImageUrls.changes} place(s).`);
        }

        if (vectorSearchAvailable) {
            rawDb.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS place_vectors USING vec0(
                place_id INTEGER PRIMARY KEY,
                embedding FLOAT[1024] distance_metric=cosine
            );`);
        }

        try {
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_place_creator_id ON Place(creator_id);`);
        } catch (e) {
            console.warn('Failed to create idx_place_creator_id:', e.message);
        }
        try {
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_place_updated_time ON Place(updated_time);`);
        } catch (e) {
            console.warn('Failed to create idx_place_updated_time:', e.message);
        }

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "Category" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL COLLATE NOCASE UNIQUE,
            is_common INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 1000,
            created_by TEXT,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);

        const insertCategory = rawDb.prepare(
            `INSERT OR IGNORE INTO Category (name, is_common, sort_order, created_by)
             VALUES (?, ?, ?, ?)`
        );
        const upsertSeedCategory = rawDb.prepare(
            `INSERT INTO Category (name, is_common, sort_order, created_by)
             VALUES (?, ?, ?, NULL)
             ON CONFLICT(name) DO UPDATE SET
                 is_common = excluded.is_common,
                 sort_order = excluded.sort_order`
        );
        const initializeCategories = rawDb.transaction(() => {
            loadInitialCategories().forEach((category, index) => {
                const name = String(category && category.name || '').trim();
                if (!name) return;
                upsertSeedCategory.run(
                    name,
                    category.is_common ? 1 : 0,
                    Number.isInteger(category.sort_order) ? category.sort_order : index
                );
            });

            const places = rawDb.prepare(
                `SELECT category FROM Place
                 WHERE category IS NOT NULL AND trim(category) <> ''`
            ).all();
            const existingNames = new Set();
            places.forEach((place) => {
                parseCategoryNames(place.category).forEach((name) => existingNames.add(name));
            });
            existingNames.forEach((name) => insertCategory.run(name, 0, 1000, null));
        });
        initializeCategories();

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "Comment" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            place_id INTEGER,
            user_id TEXT,
            content TEXT,
            rating INTEGER,
            time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);
        // The comment list and the rating model's per-place input both filter by place.
        rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_comment_place_id ON Comment(place_id);`);

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "AdminAudit" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            admin_id TEXT,
            action TEXT,
            target_user_id TEXT,
            details TEXT,
            ip TEXT,
            request_id TEXT,
            time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "SiteExhibition" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            information TEXT NOT NULL,
            icon_url TEXT NOT NULL DEFAULT '',
            created_by TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);
        rawDb.exec(`DROP INDEX IF EXISTS idx_siteexhibition_active;`);
        // 展会地点（选填，GCJ-02，与 Place 相同）：展会面板里“附近随机美食”的中心
        const exhibitionCols = rawDb.prepare("PRAGMA table_info('SiteExhibition')").all().map(r => r.name);
        for (const colDef of ["location_name TEXT NOT NULL DEFAULT ''", 'latitude REAL', 'longitude REAL', 'event_time TEXT']) {
            if (!exhibitionCols.includes(colDef.split(' ')[0])) rawDb.exec(`ALTER TABLE SiteExhibition ADD COLUMN ${colDef}`);
        }
        rawDb.exec(`CREATE TABLE IF NOT EXISTS "SiteNotice" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            color_key TEXT NOT NULL,
            created_by TEXT,
            is_active INTEGER DEFAULT 1,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);
        rawDb.exec(`CREATE TABLE IF NOT EXISTS "PlaceRequest" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            place_id INTEGER,
            requester_id TEXT,
            proposed TEXT,
            note TEXT,
            status TEXT DEFAULT 'pending',
            reviewed_by TEXT,
            reviewed_time DATETIME,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);
        try {
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_placerequest_place_id ON PlaceRequest(place_id);`);
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_placerequest_requester_id ON PlaceRequest(requester_id);`);
        } catch (e) {
            console.warn('Failed to create PlaceRequest indexes:', e.message);
        }

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "InviteCode" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            code TEXT,
            max_uses INTEGER DEFAULT 1,
            current_uses INTEGER DEFAULT 0,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);
        try {
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_invitecode_code ON InviteCode(code);`);
        } catch (e) {
            console.warn('Failed to create idx_invitecode_code:', e.message);
        }

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "QQWhitelist" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            qq TEXT UNIQUE NOT NULL,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP
        );`);
        try {
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_qqwhitelist_qq ON QQWhitelist(qq);`);
        } catch (e) {
            console.warn('Failed to create idx_qqwhitelist_qq:', e.message);
        }

        rawDb.exec(USER_REFERENCE_TABLES.find(table => table.name === 'DinnerEvent').createSql
            .replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS'));
        try {
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_dinnerevent_start_time ON DinnerEvent(start_time);`);
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_dinnerevent_creator_id ON DinnerEvent(creator_id);`);
        } catch (e) {
            console.warn('Failed to create DinnerEvent indexes:', e.message);
        }

        rawDb.exec(`CREATE TABLE IF NOT EXISTS "Favorite" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            place_id INTEGER NOT NULL,
            created_time DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, place_id)
        );`);
        try {
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_favorite_user_id ON Favorite(user_id);`);
            rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_favorite_place_id ON Favorite(place_id);`);
        } catch (e) {
            console.warn('Failed to create Favorite indexes:', e.message);
        }

        // Rebuild legacy tables with integer user references or required dinner scheduling fields.
        migrateUserReferenceColumnsToText();
        require('../modules/community/services/dinnerEvents').initDinnerParticipationSchema(rawDb);
        require('../modules/places/services/placeModerationSchema').initPlaceModerationSchema(rawDb);
        require('../modules/community/services/residentCommentSchema').initResidentCommentSchema(rawDb);
        require('../modules/ratings/services/placeRatingSchema').initPlaceRatingSchema(rawDb);
        require('../modules/places/services/placeCheckInSchema').initPlaceCheckInSchema(rawDb);
        require('../modules/skins/services/companionState').initCompanionStateSchema(rawDb);
        require('../modules/preferences/services/userPreferenceSchema').initUserPreferenceSchema(rawDb);
        require('../modules/journeys/services/journeySchema').initJourneySchema(rawDb);
        require('../modules/ratings/services/algorithmSchema').initAlgorithmSchema(rawDb);
        require('../modules/qqbot/services/qqBotSchema').initQQBotSchema(rawDb);
        require('../modules/accounts/services/userLocation').initUserLocationSchema(rawDb);
        require('../modules/accounts/services/phoneVerification').initPhoneVerificationSchema(rawDb);
        require('../modules/skins/services/skinSchema').initSkinSchema(rawDb);
        require('../modules/feedback/services/feedbackSchema').initFeedbackSchema(rawDb);
        require('../modules/places/services/placeRegionSchema').initPlaceRegionSchema(rawDb);
        require('../modules/places/services/placeChainTagSchema').initPlaceChainTagSchema(rawDb);
        require('../modules/discovery/services/searchProfileSchema').initSearchProfileSchema(rawDb);
        require('../modules/venues/services/venueSchema').initVenueSchema(rawDb);
        require('../modules/rooms/services/roomSchema').initRoomSchema(rawDb);
        require('../modules/preferences/services/tasteAxes').initTasteAxesSchema(rawDb);
        require('../modules/ratings/services/modelProfiles').initModelProfileSchema(rawDb);
        rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_sitenotice_active_created_time ON SiteNotice(is_active, created_time DESC);`);
        rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_adminaudit_request_id ON AdminAudit(request_id);`);
        rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_adminaudit_admin_time ON AdminAudit(admin_id, time DESC);`);
        rawDb.exec(`CREATE INDEX IF NOT EXISTS idx_adminaudit_ip_time ON AdminAudit(ip, time DESC);`);

    } catch (e) {
        console.error('DB init failed:', e && e.message);
        throw e;
    }
}

module.exports = {
    db,
    init,
    isVectorSearchAvailable: () => vectorSearchAvailable
};
