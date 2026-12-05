'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parseArgs } = require('node:util');
const Database = require('better-sqlite3');
const { backendPath } = require('../../infrastructure/paths');

const TOLERANCE_MS = 50;
const LOG_FILENAME = /^app-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/;

async function readLogWindows(directory) {
    const windows = [];
    const names = await fs.promises.readdir(directory).catch((error) => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    for (const name of names.filter((name) => LOG_FILENAME.test(name))) {
        const lines = readline.createInterface({ input: fs.createReadStream(path.resolve(directory, name)), crlfDelay: Infinity });
        for await (const line of lines) {
            let record;
            try { record = JSON.parse(line); } catch { continue; }
            if (record?.event !== 'http.request.completed' || record.method !== 'POST' || record.status !== 200
                || typeof record.path !== 'string' || record.path.split('?', 1)[0] !== '/upload'
                || typeof record.userId !== 'string' || !record.userId || !Number.isFinite(record.durationMs)
                || record.durationMs < 0) continue;
            const finished = Date.parse(record.timestamp);
            if (!Number.isFinite(finished)) continue;
            windows.push({ start: finished - record.durationMs - TOLERANCE_MS, end: finished + TOLERANCE_MS,
                userId: record.userId, requestId: record.requestId ?? null });
        }
    }
    return windows;
}

function matchLogs(candidates, windows) {
    const points = [];
    for (const [key, data] of candidates) {
        const match = /(?:^|\/)(\d{13})-\d+\.[a-z]+$/.exec(key);
        if (match && data.kind === 'place') points.push({ key, at: Number(match[1]) });
    }
    points.sort((a, b) => a.at - b.at);
    const byStart = windows.slice().sort((a, b) => a.start - b.start);
    const byEnd = windows.slice().sort((a, b) => a.end - b.end);
    const active = new Set();
    let start = 0;
    let end = 0;
    let ambiguous = 0;
    const matches = new Map();
    for (const { key, at } of points) {
        while (byStart[start]?.start <= at) active.add(byStart[start++]);
        while (byEnd[end]?.end < at) active.delete(byEnd[end++]);
        if (active.size > 1) ambiguous += 1;
        if (active.size === 1) matches.set(key, { ...active.values().next().value, at });
    }
    return { matches, ambiguous };
}

async function backfill(sql, { apply, listOss, logs }) {
    const storage = require('../../modules/media/services/imageStorage');
    const { IMAGE_FIELDS, currentReferences, readJson, referencedKeys } = require('../../modules/media/services/imageReferences');
    const { SOURCE_ORDER, inferFromHistory, rowFor, timestamp } = require('../../modules/media/services/imageUploaderInference');
    if (!storage.readConfig().publicBaseUrl) throw new Error('请设置 OSS_PUBLIC_BASE_URL');

    const refs = currentReferences(sql);
    const candidates = new Map();
    const add = (key) => candidates.set(key, { kind: storage.kindForObjectKey(key) });
    for (const key of refs.places.keys()) add(key);
    for (const key of refs.avatars.keys()) add(key);
    for (const row of sql.prepare("SELECT proposed FROM PlaceRequest WHERE status = 'pending'").iterate()) {
        const proposed = readJson(row.proposed);
        for (const field of IMAGE_FIELDS) for (const key of referencedKeys(proposed?.[field])) add(key);
    }
    if (listOss) {
        for await (const object of storage.listManagedObjects()) {
            candidates.set(object.name, { kind: storage.kindForObjectKey(object.name), bytes: object.size ?? null,
                at: timestamp(object.lastModified) });
        }
    }

    const hasUploads = sql.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ImageUpload'").get();
    const loadUpload = hasUploads ? sql.prepare('SELECT * FROM ImageUpload WHERE object_key = ?') : null;
    const existing = new Map([...candidates.keys()].map((key) => [key, loadUpload?.get(key)]));
    const fromLogs = new Map([...candidates].filter(([key]) => !refs.avatars.has(key)
        && existing?.get(key)?.source !== 'upload' && existing?.get(key)?.source !== 'avatar_current'));
    const { matches, ambiguous } = matchLogs(fromLogs, await readLogWindows(logs));
    const unresolved = new Set([...fromLogs.keys()].filter((key) => !matches.has(key)));
    const history = inferFromHistory(sql, unresolved, refs);
    const counts = Object.fromEntries(SOURCE_ORDER.map((source) => [source, 0]));
    const changes = [];
    let unknown = 0;
    for (const [key, meta] of candidates) {
        const old = existing?.get(key);
        const avatar = refs.avatars.get(key)?.[0];
        const log = matches.get(key);
        const inferred = avatar ? rowFor(key, avatar.id, 'avatar_current', { ...meta, url: avatar.avatar_url })
            : log ? rowFor(key, log.userId, 'log_match', { ...meta, ...log }) : history.get(key);
        if (inferred && !inferred.bytes) inferred.bytes = meta.bytes ?? null;
        if (inferred && inferred.created_at_ms == null) inferred.created_at_ms = meta.at ?? null;
        const improves = inferred && (!old || SOURCE_ORDER.indexOf(inferred.source) > SOURCE_ORDER.indexOf(old.source));
        const best = improves ? inferred : old;
        if (best) counts[best.source] += 1;
        else unknown += 1;
        if (improves) changes.push(inferred);
    }

    let written = 0;
    if (apply && changes.length) {
        const { initImageModerationSchema } = require('../../modules/media/services/imageModerationSchema');
        sql.transaction(() => {
            initImageModerationSchema(sql);
            const current = sql.prepare('SELECT source FROM ImageUpload WHERE object_key = ?').pluck();
            const upsert = sql.prepare(`INSERT INTO ImageUpload(object_key, url, user_id, kind, source, request_id, bytes, created_at_ms)
                VALUES (@object_key, @url, @user_id, @kind, @source, @request_id, @bytes, @created_at_ms)
                ON CONFLICT(object_key) DO UPDATE SET url = excluded.url, user_id = excluded.user_id, kind = excluded.kind,
                    source = excluded.source, request_id = excluded.request_id, bytes = excluded.bytes, created_at_ms = excluded.created_at_ms`);
            for (const row of changes) {
                const source = current.get(row.object_key);
                if (SOURCE_ORDER.indexOf(source) >= SOURCE_ORDER.indexOf(row.source)) continue;
                written += upsert.run(row).changes;
            }
        }).immediate();
    }
    return { candidates: candidates.size, counts, ambiguous, unknown, suggestedWrites: changes.length, written };
}

async function main() {
    const { values } = parseArgs({ options: { apply: { type: 'boolean' }, 'list-oss': { type: 'boolean' },
        logs: { type: 'string', default: backendPath('logs') }, help: { type: 'boolean' } } });
    if (values.help) return console.log('npm run images:uploaders -- [--apply] [--list-oss] [--logs <目录>]');
    require('dotenv').config({ path: backendPath('.env') });
    const sql = new Database(backendPath(process.env.DB_FILE || 'data.sqlite'), { readonly: !values.apply, fileMustExist: true });
    try {
        console.log(JSON.stringify(await backfill(sql, { apply: values.apply, listOss: values['list-oss'], logs: values.logs }), null, 2));
    } finally { sql.close(); }
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { backfill };
