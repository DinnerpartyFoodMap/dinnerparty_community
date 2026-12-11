// 打卡定位的验收用例（2026-12-11）：100 米距离、50 米精度、sent_at 新鲜度、重放不校验。
// 只通过公开入口 createCheckIn（以及 HTTP 路由）观察行为，不改业务代码；用例先按验收标准设计，失败如实保留。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'foodmap-check-in-freshness-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'), LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false',
    SILICONFLOW_API_KEY: '', DEEPSEEK_API_KEY: '', RESOURCE_PACK_DIR: path.join(temp, 'packs')
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');

const NOW = Date.parse('2026-12-11T03:00:00Z');
const EARTH_RADIUS_M = 6371000;
const PLACE_LAT = 0;
const PLACE_LNG = 110;
const radians = meters => meters / EARTH_RADIUS_M * 180 / Math.PI;

async function main() {
    init();
    const checkIns = require('../../modules/places/services/placeCheckIns');
    // 每个成功用例换一个用户：每人每天同一家店只能打一次、最多 5 家
    const users = Array.from({ length: 40 }, (_, index) => `fresh-u${index}`);
    const addUser = db._raw.prepare("INSERT INTO User(id, username, password) VALUES(?, ?, 'x')");
    for (const user of users) addUser.run(user, user);
    addUser.run('fresh-b', 'fresh-b');
    let nextUserIndex = 0;
    const nextUser = () => users[nextUserIndex++];
    const addPlace = db._raw.prepare("INSERT INTO Place(id, name, latitude, longitude, moderation_status) VALUES(?, '店', ?, ?, 'visible')");
    let nextPlaceId = 1;
    const addPlaceAt = (meters = 0) => {
        const id = nextPlaceId++;
        addPlace.run(id, PLACE_LAT + radians(meters), PLACE_LNG);
        return id;
    };
    for (let i = 0; i < 80; i++) addPlaceAt(0);
    let nextRequest = 0;
    const requestId = (label) => {
        const safe = String(label).replace(/[^A-Za-z0-9_-]/g, '-');
        return `freshness-${safe}-${nextRequest++}`.padEnd(20, '0');
    };
    // 距离地点 meters 米（正北）的定位；默认取“现在”，精度 5 米
    const fixAt = (meters, overrides = {}) => ({
        lat: PLACE_LAT + radians(meters), lng: PLACE_LNG, source: 'browser',
        coordSystem: 'GCJ-02', accuracy: 5, timestamp: NOW, ...overrides
    });
    const submit = (label, placeId, body = {}, time = NOW, user = nextUser()) => checkIns.createCheckIn(user, placeId,
        { request_id: requestId(label), fix: fixAt(0), ...body }, time);
    const expectRejected = (fn, { status, code, message }, note) => {
        assert.throws(fn, (error) => {
            assert.equal(error.status, status, `${note}：HTTP 状态`);
            assert.equal(error.code, code, `${note}：错误码`);
            assert.equal(error.publicMessage, message, `${note}：错误文字`);
            return true;
        }, note);
    };
    const expectLocationInvalid = (fn, note) => expectRejected(fn,
        { status: 400, code: 'CHECK_IN_LOCATION_INVALID', message: '请重新获取当前精确位置后再打卡' }, note);
    const expectTooFar = (fn, note) => expectRejected(fn,
        { status: 403, code: 'CHECK_IN_TOO_FAR', message: '距离地点需小于 100 米才可打卡' }, note);

    // ---- 距离：严格小于 100 米 ----
    {
        const place = db._raw.prepare('SELECT * FROM Place WHERE id=?').get(1);
        assert.ok(checkIns.distanceMeters(place, fixAt(99.99)) < 100, '99.99 米在半径内');
        assert.ok(checkIns.distanceMeters(place, fixAt(100.01)) >= 100, '100.01 米在半径外');
        const justInside = addPlaceAt(99.99);
        const inside = submit('distance-inside', justInside);
        assert.ok(inside.id, '99.99 米可以打卡');
        expectTooFar(() => submit('distance-outside', addPlaceAt(100.01)), '100.01 米不算“小于 100 米”');
        expectTooFar(() => submit('distance-far', addPlaceAt(150)), '150 米');
        // 地点坐标本身在 0/0 之外（0,110）：贴近地点也不受“未设置坐标”影响
        assert.ok(submit('distance-zero', addPlaceAt(0)).id, '与地点同一坐标成功率最高');
    }

    // ---- 精度：必须 > 0 且 <= 50 ----
    {
        assert.ok(submit('accuracy-exact', addPlaceAt(0), { fix: fixAt(0, { accuracy: 50 }) }).id, '精度正好 50 米可以打卡');
        for (const [label, accuracy] of [
            ['accuracy-over', 50.0001], ['accuracy-zero', 0], ['accuracy-negative', -1],
            ['accuracy-nan', Number.NaN], ['accuracy-infinite', Infinity], ['accuracy-null', null],
            ['accuracy-missing', undefined], ['accuracy-string', '30']
        ]) {
            expectLocationInvalid(() => submit(label, addPlaceAt(0), { fix: fixAt(0, { accuracy }) }), `精度 ${String(accuracy)}`);
        }
    }

    // ---- 没有 sent_at：仍按服务器收到的 now 判断 ----
    {
        assert.ok(submit('legacy-age-exact', addPlaceAt(0), { fix: fixAt(0, { timestamp: NOW - 15000 }) }).id, '定位正好 15 秒前有效');
        expectLocationInvalid(() => submit('legacy-age-over', addPlaceAt(0), { fix: fixAt(0, { timestamp: NOW - 15000.5 }) }), '定位超过 15 秒');
        expectLocationInvalid(() => submit('legacy-age-16s', addPlaceAt(0), { fix: fixAt(0, { timestamp: NOW - 16000 }) }), '定位 16 秒前');
        expectLocationInvalid(() => submit('legacy-future', addPlaceAt(0), { fix: fixAt(0, { timestamp: NOW + 1 }) }), '定位时间晚于服务器时间');
        // 手机钟快 30 秒但没有 sent_at：旧规则仍会拒绝
        expectLocationInvalid(() => submit('legacy-phone-ahead', addPlaceAt(0), { fix: fixAt(0, { timestamp: NOW + 30000 }) }), '没有 sent_at 时手机钟快');
        // 显式 null 与不传相同
        assert.ok(submit('null-age-exact', addPlaceAt(0), { sent_at: null, fix: fixAt(0, { timestamp: NOW - 15000 }) }).id, 'sent_at 为 null 按旧规则且正好 15 秒前有效');
        expectLocationInvalid(() => submit('null-age-over', addPlaceAt(0), { sent_at: null, fix: fixAt(0, { timestamp: NOW - 15001 }) }), 'sent_at 为 null 超过 15 秒');
    }

    // ---- 带 sent_at：使用同一台手机的 sent_at 与 fix.timestamp ----
    {
        const phoneAhead = NOW + 30000;
        const ahead = submit('sent-at-phone-ahead', addPlaceAt(0), {
            sent_at: phoneAhead, fix: fixAt(0, { timestamp: phoneAhead - 1000 })
        });
        assert.ok(ahead.id, '手机钟比服务器快 30 秒、定位比 sent_at 早 1 秒应当成功');

        const maxSkew = NOW + 120000;
        assert.ok(submit('sent-at-skew-exact', addPlaceAt(0), {
            sent_at: maxSkew, fix: fixAt(0, { timestamp: maxSkew - 15000 })
        }).id, 'sent_at 与服务器正好相差 120000 毫秒仍有效');
        assert.ok(submit('sent-at-skew-behind', addPlaceAt(0), {
            sent_at: NOW - 120000, fix: fixAt(0, { timestamp: NOW - 121000 })
        }).id, 'sent_at 比服务器慢 120000 毫秒仍有效，旧定位时间不再按服务器时间算');
        assert.ok(submit('sent-at-age-exact', addPlaceAt(0), {
            sent_at: NOW, fix: fixAt(0, { timestamp: NOW - 15000 })
        }).id, 'sent_at 与定位正好相差 15000 毫秒有效');

        expectLocationInvalid(() => submit('sent-at-skew-over-ahead', addPlaceAt(0), {
            sent_at: NOW + 120001, fix: fixAt(0, { timestamp: NOW + 120000 })
        }), 'sent_at 比服务器快超过 120000 毫秒');
        expectLocationInvalid(() => submit('sent-at-skew-over-behind', addPlaceAt(0), {
            sent_at: NOW - 120001, fix: fixAt(0, { timestamp: NOW - 121000 })
        }), 'sent_at 比服务器慢超过 120000 毫秒');
        expectLocationInvalid(() => submit('sent-at-nonnumber', addPlaceAt(0), {
            sent_at: '1780000000000', fix: fixAt(0)
        }), 'sent_at 是字符串');
        expectLocationInvalid(() => submit('sent-at-nan', addPlaceAt(0), {
            sent_at: Number.NaN, fix: fixAt(0)
        }), 'sent_at 是 NaN');
        expectLocationInvalid(() => submit('sent-at-infinite', addPlaceAt(0), {
            sent_at: Infinity, fix: fixAt(0)
        }), 'sent_at 是 Infinity');
        expectLocationInvalid(() => submit('sent-at-fix-future', addPlaceAt(0), {
            sent_at: NOW + 30000, fix: fixAt(0, { timestamp: NOW + 30001 })
        }), '定位时间晚于 sent_at');
        expectLocationInvalid(() => submit('sent-at-gap-over', addPlaceAt(0), {
            sent_at: NOW + 30000, fix: fixAt(0, { timestamp: NOW + 30000 - 15001 })
        }), 'sent_at 与定位相差 15001 毫秒');
        // sent_at 与定位相差 30 秒：即使定位时间不超过服务器 now，也要按 sent_at 判断
        expectLocationInvalid(() => submit('sent-at-old-fix', addPlaceAt(0), {
            sent_at: NOW + 30000, fix: fixAt(0, { timestamp: NOW })
        }), '定位时间相对 sent_at 已过 30 秒');
    }

    // ---- 重放：已提交的 request_id 不校验 sent_at / fix ----
    {
        const place = addPlaceAt(0);
        const user = nextUser();
        const id = requestId('replay');
        const created = checkIns.createCheckIn(user, place, {
            request_id: id, sent_at: NOW + 30000, fix: fixAt(0, { timestamp: NOW + 29000 })
        }, NOW);
        assert.ok(created.id, '首次打卡成功');
        const replay = checkIns.createCheckIn(user, place, {
            request_id: id, fix: null, sent_at: NOW + 99999999
        }, NOW + 99999999);
        assert.equal(replay.id, created.id, '不带 fix、带无效 sent_at 的重放返回原回执');
        assert.equal(replay.satiety, created.satiety, '回执内容一致');
        const replayWithoutBody = checkIns.createCheckIn(user, place, { request_id: id }, NOW);
        assert.equal(replayWithoutBody.id, created.id, '只有 request_id 的重放也返回原回执');
        assert.throws(() => checkIns.createCheckIn(user, place, {
            request_id: id, fix: fixAt(0), score: 3
        }, NOW), { status: 409, code: 'CHECK_IN_REQUEST_REUSED' }, '同一 request_id 换内容仍是 409');
    }

    // ---- HTTP 路由：错误文字与 sent_at 原样传递 ----
    {
        const app = express();
        app.use(express.json());
        app.use('/places', require('../../modules/places/routes/placeCheckIns'));
        const server = await new Promise(resolve => {
            const active = app.listen(0, '127.0.0.1', () => resolve(active));
        });
        try {
            const base = `http://127.0.0.1:${server.address().port}`;
            const auth = { Authorization: `Bearer ${jwt.sign({ id: 'fresh-b' }, process.env.JWT_SECRET || 'yuyuko_secret_key')}` };
            const post = (placeId, body) => fetch(`${base}/places/${placeId}/check-ins`, {
                method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
            const phoneAhead = Date.now() + 30000;
            const okPlace = addPlaceAt(0);
            const okResponse = await post(okPlace, {
                request_id: requestId('http-ok'), sent_at: phoneAhead,
                fix: { ...fixAt(0), timestamp: phoneAhead - 1000 }
            });
            assert.equal(okResponse.status, 200, 'HTTP：手机钟快 30 秒仍能打卡');
            const far = await post(addPlaceAt(100.01), {
                request_id: requestId('http-far'), fix: { ...fixAt(0), timestamp: Date.now() }
            });
            assert.equal(far.status, 403);
            assert.deepEqual(await far.json(), { code: 'CHECK_IN_TOO_FAR', error: '距离地点需小于 100 米才可打卡' });
            const inaccurate = await post(addPlaceAt(0), {
                request_id: requestId('http-accuracy'), fix: { ...fixAt(0), accuracy: 60, timestamp: Date.now() }
            });
            assert.equal(inaccurate.status, 400);
            assert.deepEqual(await inaccurate.json(), { code: 'CHECK_IN_LOCATION_INVALID', error: '请重新获取当前精确位置后再打卡' });
            const future = await post(addPlaceAt(0), {
                request_id: requestId('http-future-sent-at'), sent_at: Date.now() + 200000,
                fix: { ...fixAt(0), timestamp: Date.now() + 199000 }
            });
            assert.equal(future.status, 400, 'HTTP：sent_at 偏差过大');
        } finally {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    }
    console.log('Check-in freshness, 100 m radius, 50 m accuracy, sent_at and replay passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
    db._raw.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
