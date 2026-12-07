'use strict';

// Independent acceptance checks for the venue store/service slice.
//
// test_venues.js already covers HTTP authentication, rate limiting, the
// happy-path push/place/ignore/resolve flow, and the coarse audit-failure
// rollback. This file adds the store-level contract and the remaining edges:
// batch boundaries and custom sources, atomic pushes, placed rows keeping their
// coordinates when the partner edits text, coordinate extrema/errors, the
// corrupted-placed resolve fallback, store column contracts, and audit values
// (including the legacy insertAdminAction entry point and explicit trace
// overrides).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-venues-independent-'));
process.env.DB_FILE = path.join(temp, 'test.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.JWT_SECRET = 'independent-venue-store-test-secret-0123456789abcdef';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
process.env.PLACE_MODERATION_ENABLED = 'false';
process.env.VENUE_TOKEN = '';
process.env.VENUE_ALLOWED_IPS = '';
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init, client } = require('../../infrastructure/database');
const logger = require('../../infrastructure/logger');
const venues = require('../../modules/venues/services/venues');
const venueStore = require('../../modules/venues/stores/venueStore');
const { recordAdminAction, insertAdminAction } = require('../../modules/admin/services/adminAudit');
const { clientFor } = require('../../infrastructure/sqlClient');

const sql = db._raw;
const results = [];

async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`ok ${results.length} - ${name}`);
    } catch (error) {
        results.push({ name, ok: false, error });
        console.log(`not ok ${results.length} - ${name}`);
        console.log(`  ${String(error && error.stack || error).split('\n').join('\n  ')}`);
    }
}

function event(key, overrides = {}) {
    return {
        key,
        label: `场馆 ${key}`,
        address: `地址 ${key}`,
        city: '上海',
        ...overrides
    };
}

function push(events, source = 'denpawave') {
    return venues.receivePush({ source, events: events.map(venues.normalizeEvent) });
}

function rowOf(id) {
    return venueStore.findVenue(client, id);
}

function auditCount() {
    return sql.prepare('SELECT COUNT(*) AS n FROM AdminAudit').get().n;
}

function lastAudit() {
    return sql.prepare('SELECT * FROM AdminAudit ORDER BY id DESC LIMIT 1').get();
}

(async () => {
    init();
    const adminId = randomUUID();
    sql.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(adminId, 'venue-admin', 'unused');

    await test('database exports the same root client for its raw connection', () => {
        assert.equal(clientFor(sql), client);
        assert.equal(typeof client.read, 'function');
        assert.equal(typeof client.write, 'function');
    });

    await test('batch boundary is 50, a too-large batch writes nothing, and sources are separate', () => {
        const baseline = sql.prepare("SELECT COUNT(*) AS n FROM Venue WHERE source = 'denpawave'").get().n;
        assert.throws(() => push([]), error => error.status === 400 && error.code === 'EMPTY_BATCH');
        assert.throws(() => venues.receivePush({ source: 'denpawave', events: 'not-an-array' }), error => error.status === 400 && error.code === 'EMPTY_BATCH');
        assert.throws(
            () => push(Array.from({ length: 51 }, (_, index) => event(`too-many-${index}`))),
            error => error.status === 400 && error.code === 'BATCH_TOO_LARGE'
        );
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM Venue WHERE source = 'denpawave'").get().n, baseline, 'rejected batch must be atomic');

        const accepted = push(Array.from({ length: 50 }, (_, index) => event(`batch-${index}`)));
        assert.equal(accepted.length, 50);
        assert.deepEqual(accepted.map(item => item.result), Array(50).fill('accepted'));
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM Venue WHERE source = 'denpawave'").get().n, baseline + 50);

        push([event('shared-key')]);
        const custom = push([event('shared-key', { label: '合作方场馆' })], 'partner-source');
        assert.deepEqual(custom, [{ key: 'shared-key', result: 'accepted' }]);
        assert.deepEqual(venues.resolve('shared-key'), { status: 'pending', latitude: null, longitude: null });
        assert.deepEqual(venues.resolve('shared-key', { source: 'partner-source' }), { status: 'pending', latitude: null, longitude: null });
    });

    await test('a re-push updates text but never moves an already placed venue', () => {
        push([event('update-me', { label: '初版', address: '旧地址', city: '旧城' })]);
        const pending = venueStore.findByExternalKey(client, 'denpawave', 'update-me');
        assert.equal(pending.status, 'pending');
        const placed = venues.place({ id: pending.id, latitude: 31.25, longitude: 121.5, adminId });
        assert.deepEqual(placed, { latitude: 31.25, longitude: 121.5 });
        const before = rowOf(pending.id);

        const result = push([event('update-me', { label: '新版', address: '新地址', city: '新城' })]);
        assert.deepEqual(result, [{ key: 'update-me', result: 'updated' }]);
        const after = rowOf(pending.id);
        assert.equal(after.label, '新版');
        assert.equal(after.address, '新地址');
        assert.equal(after.city, '新城');
        assert.equal(after.status, 'placed');
        assert.equal(after.latitude, before.latitude);
        assert.equal(after.longitude, before.longitude);
        assert.equal(after.placed_by, before.placed_by);
        assert.equal(after.placed_time, before.placed_time);
        assert.ok(after.updated_time);

        push([event('ignored-repush')]);
        const ignoredPending = venueStore.findByExternalKey(client, 'denpawave', 'ignored-repush');
        venues.ignore({ id: ignoredPending.id, note: '不需要', adminId });
        const ignoredBefore = rowOf(ignoredPending.id);
        const ignoredResult = push([event('ignored-repush')]);
        const ignoredAfter = rowOf(ignoredPending.id);
        assert.deepEqual(ignoredResult, [{ key: 'ignored-repush', result: 'ignored' }]);
        assert.equal(ignoredAfter.status, 'ignored');
        assert.equal(ignoredAfter.latitude, null);
        assert.equal(ignoredAfter.longitude, null);
        assert.equal(ignoredAfter.placed_by, ignoredBefore.placed_by);
        assert.equal(ignoredAfter.placed_time, ignoredBefore.placed_time);
    });

    await test('a push that fails partway rolls back every venue in the batch', () => {
        const before = sql.prepare('SELECT COUNT(*) AS n FROM Venue').get().n;
        sql.exec('DROP TRIGGER IF EXISTS fail_venue_insert_independent');
        sql.exec(`CREATE TRIGGER fail_venue_insert_independent
            BEFORE INSERT ON Venue
            WHEN NEW.external_key = 'atomic-fail'
            BEGIN
                SELECT RAISE(ABORT, 'forced venue insert failure');
            END`);
        try {
            assert.throws(
                () => push([event('atomic-good'), event('atomic-fail')]),
                /forced venue insert failure|constraint/i
            );
            assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM Venue').get().n, before);
            assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM Venue WHERE external_key IN ('atomic-good', 'atomic-fail')").get().n, 0);
        } finally {
            sql.exec('DROP TRIGGER IF EXISTS fail_venue_insert_independent');
        }
        const retried = push([event('atomic-good'), event('atomic-fail')]);
        assert.deepEqual(retried.map(item => item.result), ['accepted', 'accepted']);
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM Venue WHERE external_key IN ('atomic-good', 'atomic-fail')").get().n, 2);
    });

    await test('coordinate extrema are accepted and every invalid coordinate leaves the venue pending', () => {
        push([event('coords-max'), event('coords-min'), event('coords-strings'), event('coords-errors')]);
        const max = venueStore.findByExternalKey(client, 'denpawave', 'coords-max');
        assert.deepEqual(
            venues.place({ id: max.id, latitude: 85.0511, longitude: 180, adminId }),
            { latitude: 85.0511, longitude: 180 }
        );
        assert.equal(rowOf(max.id).status, 'placed');

        const min = venueStore.findByExternalKey(client, 'denpawave', 'coords-min');
        assert.deepEqual(
            venues.place({ id: min.id, latitude: -85.0511, longitude: -180, adminId }),
            { latitude: -85.0511, longitude: -180 }
        );
        assert.equal(rowOf(min.id).status, 'placed');

        const strings = venueStore.findByExternalKey(client, 'denpawave', 'coords-strings');
        assert.deepEqual(
            venues.place({ id: strings.id, latitude: '31.25', longitude: '121.75', adminId }),
            { latitude: 31.25, longitude: 121.75 }
        );
        assert.equal(rowOf(strings.id).latitude, 31.25);
        assert.equal(rowOf(strings.id).longitude, 121.75);

        const errors = venueStore.findByExternalKey(client, 'denpawave', 'coords-errors');
        const auditsBefore = auditCount();
        const invalid = [
            [0, 0],
            [85.0512, 121],
            [-85.0512, 121],
            [31, 180.0001],
            [31, -180.0001],
            [NaN, 121],
            [Infinity, 121],
            [undefined, 121],
            ['not-a-number', 121],
            [31, NaN]
        ];
        for (const [latitude, longitude] of invalid) {
            assert.throws(
                () => venues.place({ id: errors.id, latitude, longitude, adminId }),
                error => error.status === 400 && error.code === 'INVALID_COORDINATE',
                JSON.stringify([latitude, longitude])
            );
            const row = rowOf(errors.id);
            assert.equal(row.status, 'pending');
            assert.equal(row.latitude, null);
            assert.equal(row.longitude, null);
            assert.equal(row.placed_by, null);
            assert.equal(row.placed_time, null);
        }
        assert.equal(auditCount(), auditsBefore, 'invalid coordinates must not write an audit row');

        assert.throws(
            () => venues.place({ id: 999999, latitude: 31, longitude: 121, adminId }),
            error => error.status === 404 && error.code === 'VENUE_NOT_FOUND'
        );
        assert.throws(
            () => venues.ignore({ id: 999999, note: null, adminId }),
            error => error.status === 404 && error.code === 'VENUE_NOT_FOUND'
        );

        push([event('state-place-first')]);
        const placeFirst = venueStore.findByExternalKey(client, 'denpawave', 'state-place-first');
        venues.place({ id: placeFirst.id, latitude: 31, longitude: 121, adminId });
        for (const operation of [
            () => venues.place({ id: placeFirst.id, latitude: 32, longitude: 122, adminId }),
            () => venues.ignore({ id: placeFirst.id, note: '晚了', adminId })
        ]) {
            assert.throws(operation, error => error.status === 409 && error.code === 'VENUE_ALREADY_HANDLED');
        }

        push([event('state-ignore-first')]);
        const ignoreFirst = venueStore.findByExternalKey(client, 'denpawave', 'state-ignore-first');
        const ignored = venues.ignore({ id: ignoreFirst.id, adminId });
        assert.deepEqual(ignored, { ignored: true });
        assert.equal(rowOf(ignoreFirst.id).note, null);
        for (const operation of [
            () => venues.ignore({ id: ignoreFirst.id, note: '再忽略', adminId }),
            () => venues.place({ id: ignoreFirst.id, latitude: 31, longitude: 121, adminId })
        ]) {
            assert.throws(operation, error => error.status === 409 && error.code === 'VENUE_ALREADY_HANDLED');
        }
    });

    // A missing/invalid JSON coordinate must not be accepted as 0: Number(null),
    // Number(false) and Number('') are all finite and would otherwise turn
    // { latitude: 31, longitude: null } into a point at (31, 0).
    await test('JSON null or boolean coordinates are rejected instead of being coerced to zero', () => {
        push([event('coords-null')]);
        const row = venueStore.findByExternalKey(client, 'denpawave', 'coords-null');
        for (const [latitude, longitude, label] of [
            [31, null, 'null longitude'],
            [null, 121, 'null latitude'],
            [false, 121, 'boolean latitude'],
            ['', 121, 'empty latitude']
        ]) {
            assert.throws(
                () => venues.place({ id: row.id, latitude, longitude, adminId }),
                error => error.status === 400 && error.code === 'INVALID_COORDINATE',
                label
            );
            const current = rowOf(row.id);
            assert.equal(current.status, 'pending', label);
            assert.equal(current.latitude, null, label);
            assert.equal(current.longitude, null, label);
        }
    });

    await test('resolve exposes only status/coordinates for all four states and degrades corrupted placed rows', () => {
        push([event('resolve-pending'), event('resolve-placed'), event('resolve-ignored'), event('resolve-corrupt')]);
        const pending = venueStore.findByExternalKey(client, 'denpawave', 'resolve-pending');
        const placed = venueStore.findByExternalKey(client, 'denpawave', 'resolve-placed');
        const ignored = venueStore.findByExternalKey(client, 'denpawave', 'resolve-ignored');
        const corrupt = venueStore.findByExternalKey(client, 'denpawave', 'resolve-corrupt');
        venues.place({ id: placed.id, latitude: 31.20139, longitude: 121.56528, adminId });
        venues.ignore({ id: ignored.id, adminId });

        assert.deepEqual(venues.resolve('resolve-pending'), { status: 'pending', latitude: null, longitude: null });
        assert.deepEqual(venues.resolve('resolve-placed'), { status: 'placed', latitude: 31.20139, longitude: 121.56528 });
        assert.deepEqual(venues.resolve('resolve-ignored'), { status: 'ignored', latitude: null, longitude: null });
        assert.deepEqual(venues.resolve('resolve-unknown'), { status: 'unknown', latitude: null, longitude: null });
        assert.deepEqual(Object.keys(venues.resolve('resolve-placed')).sort(), ['latitude', 'longitude', 'status']);

        assert.equal(pending.status, 'pending');
        assert.equal(corrupt.status, 'pending');
        sql.prepare("UPDATE Venue SET status = 'placed', latitude = NULL, longitude = NULL WHERE id = ?").run(corrupt.id);
        assert.deepEqual(venues.resolve('resolve-corrupt'), { status: 'unknown', latitude: null, longitude: null });
        sql.prepare("UPDATE Venue SET latitude = 'not-a-number', longitude = 121 WHERE id = ?").run(corrupt.id);
        assert.deepEqual(venues.resolve('resolve-corrupt'), { status: 'unknown', latitude: null, longitude: null });

        push([event('resolve-other-source')], 'other-source');
        assert.deepEqual(venues.resolve('resolve-other-source'), { status: 'unknown', latitude: null, longitude: null });
        assert.deepEqual(
            venues.resolve('resolve-other-source', { source: 'other-source' }),
            { status: 'pending', latitude: null, longitude: null }
        );

        assert.equal(venues.venueById(999999), null);
        assert.equal(venueStore.findVenueLocation(client, 'denpawave', 'missing-location'), undefined);
    });

    await test('pending list and store projections expose only their documented columns', () => {
        push([event('pending-list-new')]);
        const pendingRows = venueStore.listPendingVenues(client);
        assert.ok(pendingRows.length > 0);
        for (const row of pendingRows) {
            assert.deepEqual(Object.keys(row).sort(), ['address', 'city', 'created_time', 'external_key', 'id', 'label', 'source']);
            assert.equal(row.status, undefined);
            assert.equal(row.latitude, undefined);
            assert.equal(row.longitude, undefined);
        }
        assert.deepEqual(
            pendingRows.map(row => row.id),
            [...pendingRows.map(row => row.id)].sort((a, b) => a - b),
            'pending venues are ordered by id'
        );
        const direct = venueStore.findByExternalKey(client, 'denpawave', 'pending-list-new');
        assert.deepEqual(Object.keys(direct).sort(), ['address', 'city', 'id', 'label', 'status']);
        const location = venueStore.findVenueLocation(client, 'denpawave', 'pending-list-new');
        assert.deepEqual(Object.keys(location).sort(), ['latitude', 'longitude', 'status']);
        assert.deepEqual(location, { status: 'pending', latitude: null, longitude: null });
    });

    await test('place/ignore audits carry the exact details and request context', () => {
        push([event('audit-place'), event('audit-ignore')]);
        const placeRow = venueStore.findByExternalKey(client, 'denpawave', 'audit-place');
        const ignoreRow = venueStore.findByExternalKey(client, 'denpawave', 'audit-ignore');

        logger.runWithContext({ ip: '198.51.100.9', requestId: 'req-venue-place' }, () => {
            venues.place({ id: placeRow.id, latitude: 31.2, longitude: 121.5, adminId });
        });
        let audit = lastAudit();
        assert.equal(audit.action, 'place-venue');
        assert.equal(audit.admin_id, adminId);
        assert.equal(audit.target_user_id, null);
        assert.equal(audit.ip, '198.51.100.9');
        assert.equal(audit.request_id, 'req-venue-place');
        assert.deepEqual(JSON.parse(audit.details), {
            venue_id: placeRow.id,
            external_key: 'audit-place',
            latitude: 31.2,
            longitude: 121.5
        });

        logger.runWithContext({ ip: '198.51.100.10', requestId: 'req-venue-ignore' }, () => {
            venues.ignore({ id: ignoreRow.id, note: '场馆取消', adminId });
        });
        audit = lastAudit();
        assert.equal(audit.action, 'ignore-venue');
        assert.equal(audit.admin_id, adminId);
        assert.equal(audit.target_user_id, null);
        assert.equal(audit.ip, '198.51.100.10');
        assert.equal(audit.request_id, 'req-venue-ignore');
        assert.deepEqual(JSON.parse(audit.details), {
            venue_id: ignoreRow.id,
            external_key: 'audit-ignore',
            note: '场馆取消'
        });
    });

    await test('recordAdminAction and the legacy insertAdminAction preserve parameters, trace precedence and rollback', () => {
        logger.runWithContext({ ip: '192.0.2.20', requestId: 'ctx-request' }, () => {
            client.write(tx => {
                recordAdminAction(tx, 123, 'override-action', 456, '{"k":1}', {
                    ip: '192.0.2.21',
                    request_id: 'override-request'
                });
            });
            client.write(tx => {
                recordAdminAction(tx, 789, 'context-action', null, null);
            });
        });
        let row = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'override-action'").get();
        assert.equal(row.admin_id, '123');
        assert.equal(row.target_user_id, '456');
        assert.equal(row.details, '{"k":1}');
        assert.equal(row.ip, '192.0.2.21');
        assert.equal(row.request_id, 'override-request');
        row = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'context-action'").get();
        assert.equal(row.admin_id, '789');
        assert.equal(row.target_user_id, null);
        assert.equal(row.details, null);
        assert.equal(row.ip, '192.0.2.20');
        assert.equal(row.request_id, 'ctx-request');

        assert.throws(() => client.write(tx => {
            recordAdminAction(tx, adminId, 'rolled-back-audit', null, 'x');
            throw new Error('rollback audit');
        }), /rollback audit/);
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM AdminAudit WHERE action = 'rolled-back-audit'").get().n, 0);

        logger.runWithContext({ ip: '192.0.2.30', requestId: 'legacy-context' }, () => {
            assert.throws(() => db._raw.transaction(() => {
                insertAdminAction(321, 'legacy-rollback', 654, '{"rollback":true}');
                throw new Error('rollback legacy');
            })(), /rollback legacy/);
        });
        assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM AdminAudit WHERE action = 'legacy-rollback'").get().n, 0);

        logger.runWithContext({ ip: '192.0.2.31', requestId: 'legacy-context-ok' }, () => {
            insertAdminAction(321, 'legacy-ok', 654, '{"ok":true}', {
                ip: '192.0.2.32',
                request_id: 'legacy-override'
            });
        });
        row = sql.prepare("SELECT * FROM AdminAudit WHERE action = 'legacy-ok'").get();
        assert.equal(row.admin_id, '321');
        assert.equal(row.target_user_id, '654');
        assert.equal(row.details, '{"ok":true}');
        assert.equal(row.ip, '192.0.2.32');
        assert.equal(row.request_id, 'legacy-override');
        assert.equal(lastAudit().action, 'legacy-ok');
    });

    const passed = results.filter(item => item.ok).length;
    console.log(`\n${passed}/${results.length} venue store acceptance cases passed.`);
    if (passed !== results.length) {
        for (const item of results.filter(entry => !entry.ok)) {
            console.error(`FAILED: ${item.name}`);
            console.error(String(item.error && item.error.message || item.error));
        }
        process.exitCode = 1;
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    try { sql.close(); } catch (error) { /* ignore */ }
    fs.rmSync(temp, { recursive: true, force: true });
});
