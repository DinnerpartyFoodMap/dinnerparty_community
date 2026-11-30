'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');
const Database = require('better-sqlite3');
const { backendPath } = require('../../infrastructure/paths');

const { values } = parseArgs({ options: { db: { type: 'string' }, apply: { type: 'boolean' } } });
const file = values.db ? path.resolve(values.db) : backendPath(process.env.DB_FILE || 'data.sqlite');
const sql = new Database(file, { fileMustExist: true, readonly: !values.apply });
try {
    const predicate = "source = 'llm' AND CASE WHEN json_valid(axes) THEN json_type(axes) = 'array' AND json_array_length(axes) = 0 ELSE 0 END";
    const count = values.apply
        ? sql.transaction(() => sql.prepare(`DELETE FROM PlaceTasteClass WHERE ${predicate}`).run().changes).immediate()
        : sql.prepare(`SELECT COUNT(*) AS n FROM PlaceTasteClass WHERE ${predicate}`).get().n;
    console.log(JSON.stringify({ preview: !values.apply, count }));
} finally { sql.close(); }
