const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'foodmap-skins-'));
process.env.DB_FILE = path.join(temp, 'test.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
process.env.RESOURCE_PACK_DIR = path.join(temp, 'packs');
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const skins = require('../../modules/skins/services/skinService');
const { feedCompanionSync } = require('../../modules/skins/services/companionState');
const { avatarUrl, findPack, previewUrl, readAvatarGrant } = require('../../modules/skins/services/resourcePacks');
let server;

function testImageWindows(pack) {
    const twelveHoursMs = 12 * 60 * 60 * 1000;
    const realNow = Date.now;
    const start = Math.floor(realNow() / twelveHoursMs) * twelveHoursMs;
    let now;
    Date.now = () => now;
    try {
        for (const imageUrl of [avatarUrl, previewUrl]) {
            now = start;
            const first = imageUrl(pack);
            assert.ok(first);
            const token = first.split('/').at(-1);
            now = start + twelveHoursMs - 1;
            assert.equal(imageUrl(pack), first);
            const { iat, exp } = jwt.decode(token);
            assert.equal(iat, start / 1000);
            assert.equal(exp, (start + 2 * twelveHoursMs) / 1000);
            assert.ok(exp * 1000 - now >= twelveHoursMs);
            assert.equal(readAvatarGrant(token).exp, exp);
            now += 1;
            assert.notEqual(imageUrl(pack), first);
            now = start + 2 * twelveHoursMs;
            assert.equal(readAvatarGrant(token), null);
        }
    } finally {
        Date.now = realNow;
    }
}

async function main() {
    // A database from before skins: the legacy InviteCode table already holds registration codes.
    db._raw.exec(`CREATE TABLE InviteCode (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, max_uses INTEGER DEFAULT 1,
        current_uses INTEGER DEFAULT 0, created_time DATETIME DEFAULT CURRENT_TIMESTAMP);
        INSERT INTO InviteCode (code, max_uses, current_uses) VALUES ('LEGACYCODE01', 5, 0);`);
    init();
    init(); // Initializing twice keeps codes and unlocks.
    const legacy = db._raw.prepare("SELECT * FROM InviteCode WHERE code = 'LEGACYCODE01'").get();
    assert.equal(legacy.skin_id, null, '旧注册邀请码保留，且不是皮肤兑换码');
    assert.equal(legacy.revoked, 0);
    assert.ok(db._raw.prepare("PRAGMA table_info('User')").all().some(column => column.name === 'active_skin'));
    assert.throws(() => skins.setCatalogForTesting([{ id: 'default', name: '默认' }]), /Invalid skin catalog entry/);
    assert.throws(() => skins.setCatalogForTesting([{ id: 'Bad Id', name: 'x' }]), /Invalid skin catalog entry/);
    skins.setCatalogForTesting([{ id: 'sakura', name: '樱花' }, { id: 'night', name: '夜色' }]);

    const users = {};
    const ids = {};
    for (const level of ['YUYUKO', 'YOUMU', 'KOMACHI', 'alice', 'bob', 'carol']) {
        const id = randomUUID();
        const admin = ['YUYUKO', 'YOUMU', 'KOMACHI'].includes(level) ? level : null;
        db._raw.prepare('INSERT INTO User (id, username, password, admin_level) VALUES (?, ?, ?, ?)').run(id, level, 'unused', admin);
        ids[level] = id;
        users[level] = jwt.sign({ id }, process.env.JWT_SECRET || 'yuyuko_secret_key');
    }
    const app = express();
    app.use(express.json());
    app.use('/api/skins', require('../../modules/skins/routes/skins'));
    app.use('/admin/skin-codes', require('../../modules/accounts/middleware/auth').requireAuth, require('../../modules/admin/routes/adminSkinCodes'));
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    async function request(url, method = 'GET', body, who) {
        const res = await fetch(base + url, { method, headers: {
            'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${users[who]}` } : {})
        }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: res.status, body: await res.json() };
    }

    // 权限：独立 manage_skin_codes，仅 YUYUKO 能管理兑换码。
    for (const [who, status] of [[undefined, 401], ['alice', 403], ['YOUMU', 403], ['KOMACHI', 403]]) {
        assert.equal((await request('/admin/skin-codes', 'GET', null, who)).status, status);
        assert.equal((await request('/admin/skin-codes', 'POST', { skin_id: 'sakura' }, who)).status, status);
    }
    const listed = await request('/admin/skin-codes', 'GET', null, 'YUYUKO');
    assert.deepEqual(listed.body.catalog.map(skin => skin.id), ['sakura', 'night']);
    assert.deepEqual(listed.body.codes, [], '旧邀请码不出现在皮肤兑换码列表里');
    for (const bad of [{ skin_id: 'unknown' }, { skin_id: 'default' }, { skin_id: 'sakura', count: 0 }, { skin_id: 'sakura', count: 201 },
        { skin_id: 'sakura', max_uses: 0 }, { skin_id: 'sakura', max_uses: 1.5 }, { skin_id: 'sakura', expires_days: 0 },
        { skin_id: 'sakura', expires_days: 'soon' }, { skin_id: 'sakura', note: 'x'.repeat(101) }]) {
        assert.equal((await request('/admin/skin-codes', 'POST', bad, 'YUYUKO')).status, 400, JSON.stringify(bad));
    }
    const batch = await request('/admin/skin-codes', 'POST', { skin_id: 'sakura', count: 3, max_uses: 2, note: ' 秋季活动 ' }, 'YUYUKO');
    assert.equal(batch.status, 200);
    assert.equal(batch.body.codes.length, 3);
    for (const code of batch.body.codes) {
        assert.match(code.code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
        assert.deepEqual([code.skin_id, code.skin_name, code.max_uses, code.current_uses, code.status, code.note, code.created_by],
            ['sakura', '樱花', 2, 0, 'active', '秋季活动', 'YUYUKO']);
    }
    assert.equal(new Set(batch.body.codes.map(code => code.code)).size, 3);
    assert.equal(db._raw.prepare("SELECT COUNT(*) AS n FROM AdminAudit WHERE action = 'create-skin-codes'").get().n, 1);
    const [shared, single, revoked] = batch.body.codes;

    // 住民：默认样式、格式错误、旧邀请码不能兑换
    assert.equal((await request('/api/skins/me')).status, 401);
    assert.deepEqual((await request('/api/skins/me', 'GET', null, 'alice')).body, { active: 'default', owned: [] });
    assert.equal((await request('/api/skins/redeem', 'POST', { code: '??' }, 'alice')).status, 400);
    assert.equal((await request('/api/skins/redeem', 'POST', { code: 'LEGACYCODE01' }, 'alice')).status, 404);
    assert.equal((await request('/api/skins/active', 'PUT', { skin_id: 'sakura' }, 'alice')).status, 403, '没解锁不能换上');
    assert.equal((await request('/api/skins/active', 'PUT', { skin_id: 'nope' }, 'alice')).status, 400);

    // 兑换成功：忽略大小写、空格与连字符，并默认立即换上
    const messy = ` ${shared.code.toLowerCase().replace(/-/g, ' ')} `;
    const redeemed = await request('/api/skins/redeem', 'POST', { code: messy }, 'alice');
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.body.active, 'sakura');
    assert.deepEqual(redeemed.body.unlocked, { id: 'sakura', name: '樱花' });
    assert.equal(redeemed.body.already_owned, false);
    assert.deepEqual(redeemed.body.owned.map(skin => skin.id), ['sakura']);
    // 已经拥有时不消耗次数
    const again = await request('/api/skins/redeem', 'POST', { code: shared.code }, 'alice');
    assert.equal(again.body.already_owned, true);
    assert.equal(db._raw.prepare('SELECT current_uses FROM InviteCode WHERE id = ?').get(shared.id).current_uses, 1);
    // 第二位住民用完次数，第三位被拒
    assert.equal((await request('/api/skins/redeem', 'POST', { code: shared.code, activate: false }, 'bob')).body.active, 'default', 'activate: false 只解锁');
    const exhausted = await request('/api/skins/redeem', 'POST', { code: shared.code }, 'carol');
    assert.deepEqual([exhausted.status, exhausted.body.reason], [410, 'exhausted']);
    const adminView = (await request('/admin/skin-codes?skin_id=sakura', 'GET', null, 'YUYUKO')).body.codes.find(code => code.id === shared.id);
    assert.deepEqual([adminView.current_uses, adminView.status], [2, 'exhausted']);

    // 切换：默认 ↔ 已解锁
    assert.equal((await request('/api/skins/active', 'PUT', { skin_id: 'default' }, 'alice')).body.active, 'default');
    assert.equal((await request('/api/skins/active', 'PUT', { skin_id: 'sakura' }, 'alice')).body.active, 'sakura');
    assert.equal((await request('/api/skins/active', 'PUT', { skin_id: 'night' }, 'alice')).status, 403);

    // 作废：之后不能兑换，已解锁的人保留
    assert.equal((await request(`/admin/skin-codes/${revoked.id}`, 'DELETE', null, 'alice')).status, 403);
    const revokedView = await request(`/admin/skin-codes/${revoked.id}`, 'DELETE', null, 'YUYUKO');
    assert.equal(revokedView.body.code.status, 'revoked');
    assert.equal((await request(`/admin/skin-codes/${revoked.id}`, 'DELETE', null, 'YUYUKO')).status, 200, '重复作废是幂等的');
    assert.equal(db._raw.prepare("SELECT COUNT(*) AS n FROM AdminAudit WHERE action = 'revoke-skin-code'").get().n, 1);
    assert.equal((await request('/admin/skin-codes/999999', 'DELETE', null, 'YUYUKO')).status, 404);
    assert.equal((await request(`/admin/skin-codes/${legacy.id}`, 'DELETE', null, 'YUYUKO')).status, 404, '旧邀请码不受皮肤管理影响');
    const revokedTry = await request('/api/skins/redeem', 'POST', { code: revoked.code }, 'carol');
    assert.deepEqual([revokedTry.status, revokedTry.body.reason], [410, 'revoked']);

    // 过期
    const expiring = skins.createCodes(ids.YUYUKO, { skin_id: 'night', expires_days: 1 }, { now: new Date('2026-01-01T00:00:00Z') })[0];
    assert.throws(() => skins.redeemCode(ids.carol, expiring.code, { now: new Date('2026-01-02T00:00:01Z') }), error => error.reason === 'expired');
    assert.equal(skins.redeemCode(ids.carol, expiring.code, { now: new Date('2026-01-01T12:00:00Z') }).state.active, 'night');

    // 皮肤下架后：不再出现在已解锁列表，正在使用时回到默认；它的兑换码也不能再兑换
    const delisted = skins.createCodes(ids.YUYUKO, { skin_id: 'night' })[0];
    skins.setCatalogForTesting([{ id: 'sakura', name: '樱花' }]);
    assert.deepEqual(skins.getSkinState(ids.carol), { active: 'default', owned: [] });
    const unavailable = await request('/api/skins/redeem', 'POST', { code: delisted.code }, 'bob');
    assert.deepEqual([unavailable.status, unavailable.body.reason], [410, 'unavailable']);
    skins.setCatalogForTesting([{ id: 'sakura', name: '樱花' }, { id: 'night', name: '夜色' }]);
    assert.equal(skins.getSkinState(ids.carol).active, 'night');

    // 输错次数限制（只算失败）
    skins.resetFailuresForTesting();

    const companionFolder = path.join(process.env.RESOURCE_PACK_DIR, 'companion', 'fox', '1');
    fs.mkdirSync(companionFolder, { recursive: true });
    const companionCatalogPath = path.join(process.env.RESOURCE_PACK_DIR, 'catalog.json');
    const fox = { id: 'fox', name: '小狐狸', version: '1', entry: 'fox.model3.json',
        avatar: 'avatar.png', preview: 'preview.png', preset: { tags: ['爱看书'] } };
    const catalog = (companions) => fs.writeFileSync(companionCatalogPath, JSON.stringify({ companions }));
    catalog([fox]);
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    for (const filename of [fox.avatar, fox.preview, 'replacement.png']) {
        fs.writeFileSync(path.join(companionFolder, filename), image);
    }
    testImageWindows(findPack('companion', 'fox'));
    fs.writeFileSync(path.join(companionFolder, 'fox.model3.json'), '{"Version":3}');
    const getCompanion = () => request('/api/skins/companions/me', 'GET', null, 'alice');
    const select = (companion_id) => request('/api/skins/companions/active', 'PUT', { companion_id }, 'alice');
    const switches = () => db._raw.prepare(`SELECT from_companion_id, to_companion_id FROM CompanionSwitch
        WHERE user_id = ? ORDER BY id`).all(ids.alice);
    const initialCompanion = await getCompanion();
    assert.equal(initialCompanion.status, 200);
    assert.equal(initialCompanion.body.active, 'stick-figure');
    assert.equal(initialCompanion.body.preview, null);
    assert.equal((await select('fox')).status, 403);
    assert.deepEqual(switches(), []);
    assert.equal((await request('/api/skins/packs/companion/fox', 'GET', null, 'alice')).status, 403);
    const roleCode = await request('/admin/skin-codes', 'POST', { companion_id: 'fox' }, 'YUYUKO');
    assert.equal(roleCode.status, 200);
    assert.equal(roleCode.body.codes[0].companion_id, 'fox');
    const code = roleCode.body.codes[0].code;
    assert.equal((await request('/api/skins/redeem', 'POST', { code }, 'alice')).status, 404);
    const role = await request('/api/skins/redeem-resource', 'POST', { code }, 'alice');
    assert.deepEqual([role.status, role.body.type, role.body.unlocked.id], [200, 'companion', 'fox']);
    assert.equal(role.body.state.owned[0].version, fox.version);
    assert.equal((await request('/api/skins/redeem-resource', 'POST', { code }, 'alice')).body.already_owned, true);
    assert.equal((await request('/api/skins/redeem-resource', 'POST', { code }, 'bob')).body.reason, 'exhausted');
    const selected = await select('fox');
    assert.deepEqual(switches(), [{ from_companion_id: 'stick-figure', to_companion_id: 'fox' }]);
    assert.equal((await select('fox')).status, 200);
    assert.equal(switches().length, 1);
    assert.equal(selected.body.active, 'fox');
    assert.equal(selected.body.owned[0].version, fox.version);
    const preview = selected.body.preview;
    const previewToken = preview.split('/').at(-1);
    assert.match(preview, /^\/api\/skins\/packs\/avatar\//);
    const fileFor = (url) => jwt.decode(url.split('/').at(-1)).file;
    const active = await getCompanion();
    assert.equal(fileFor(active.body.preview), fox.preview);
    assert.equal(active.body.owned[0].version, fox.version);
    const repeatedRedemption = await request('/api/skins/redeem-resource', 'POST', { code }, 'alice');
    assert.equal(fileFor(repeatedRedemption.body.state.preview), fox.preview);
    assert.deepEqual(repeatedRedemption.body.unlocked, { id: fox.id, name: fox.name });
    assert.ok(!JSON.stringify(repeatedRedemption.body).includes('preset'));
    const requestedAt = Math.ceil(Date.now() / 1000);
    const previewImage = await fetch(base + preview);
    assert.equal(previewImage.status, 200);
    assert.match(previewImage.headers.get('content-type'), /image\/png/);
    assert.deepEqual(Buffer.from(await previewImage.arrayBuffer()), image);
    const cacheAge = Number(previewImage.headers.get('cache-control').match(/^private, max-age=(\d+)$/)[1]);
    const { exp } = jwt.decode(previewToken);
    assert.ok(cacheAge >= exp - Math.ceil(Date.now() / 1000) && cacheAge <= exp - requestedAt);
    assert.equal((await select('stick-figure')).body.preview, null);
    assert.equal(fileFor((await select('fox')).body.preview), fox.preview);
    assert.equal((await request(`/api/skins/packs/access/${previewToken}/fox.model3.json`)).status, 403);
    const avatar = avatarUrl(findPack('companion', 'fox'));
    for (const unavailable of [undefined, 'missing.png', 'fox.model3.json', '../preview.png']) {
        catalog([{ ...fox, preview: unavailable }]);
        const current = await getCompanion();
        assert.equal(current.status, 200);
        assert.equal(current.body.preview, null);
    }
    catalog([{ ...fox, preview: 'replacement.png' }]);
    assert.equal((await fetch(base + preview)).status, 403);
    assert.equal((await fetch(base + avatar)).status, 200);
    const replacement = (await getCompanion()).body.preview;
    assert.equal((await fetch(base + replacement)).status, 200);
    const nextVersion = { ...fox, version: '2', preview: 'replacement.png' };
    const nextFolder = path.join(process.env.RESOURCE_PACK_DIR, 'companion', 'fox', nextVersion.version);
    fs.mkdirSync(nextFolder);
    for (const filename of [nextVersion.preview, nextVersion.avatar]) fs.writeFileSync(path.join(nextFolder, filename), image);
    catalog([nextVersion]);
    const updated = await getCompanion();
    assert.equal(updated.body.owned[0].version, nextVersion.version);
    assert.equal((await fetch(base + updated.body.preview)).status, 200);
    assert.equal((await fetch(base + replacement)).status, 403);
    assert.equal((await fetch(base + avatar)).status, 403);
    catalog([fox]);
    const grant = await request('/api/skins/packs/companion/fox', 'GET', null, 'alice');
    assert.equal(grant.status, 200);
    assert.equal(grant.body.version, '1');
    assert.match(require('../../http/middleware/requestLogger').sanitizeUrl(`${grant.body.base}fox.model3.json`),
        /^\/api\/skins\/packs\/access\/\[REDACTED\]\/fox\.model3\.json$/);
    assert.equal((await request(`${grant.body.base}fox.model3.json`)).body.Version, 3);
    assert.equal((await request(`${grant.body.base}missing.model3.json`)).status, 404);
    assert.equal((await request('/api/skins/packs/access/bogus/fox.model3.json')).status, 403);

    assert.deepEqual(feedCompanionSync(ids.alice), { active: 'fox', satiety: 1 });
    catalog([]);
    const retired = await request('/api/skins/companions/me', 'GET', null, 'alice');
    assert.equal(retired.status, 200);
    const { adopted_at: retiredAdopted, ...retiredState } = retired.body;
    assert.deepEqual(retiredState, { active: 'stick-figure', satiety: 0, fed_at: null, owned: [], preview: null });
    assert.match(retiredAdopted, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(feedCompanionSync(ids.alice), { active: 'stick-figure', satiety: 1 });
    catalog([fox]);
    const restored = await request('/api/skins/companions/me', 'GET', null, 'alice');
    assert.equal(restored.body.active, 'fox');
    assert.equal(restored.body.satiety, 1);
    assert.deepEqual(feedCompanionSync(ids.alice), { active: 'fox', satiety: 2 });
    db._raw.prepare('DELETE FROM UserCompanion WHERE user_id=? AND companion_id=?').run(ids.alice, 'fox');
    const unowned = await request('/api/skins/companions/me', 'GET', null, 'alice');
    assert.deepEqual([unowned.body.active, unowned.body.satiety, unowned.body.owned], ['stick-figure', 1, []]);
    assert.match(unowned.body.fed_at, /^\d{4}-\d{2}-\d{2}T/, '喂过的角色带上次投喂时间');
    assert.deepEqual(feedCompanionSync(ids.alice), { active: 'stick-figure', satiety: 2 });

    skins.resetFailuresForTesting();
    for (let i = 0; i < 10; i++) assert.equal((await request('/api/skins/redeem', 'POST', { code: 'WRONGCODE' + i }, 'bob')).status, 404);
    const limited = await request('/api/skins/redeem', 'POST', { code: single.code }, 'bob');
    assert.deepEqual([limited.status, limited.body.reason], [429, 'rate_limited'], '正确的码也要等限制解除');
    assert.equal((await request('/api/skins/redeem', 'POST', { code: single.code }, 'carol')).status, 200, '限制按住民计算');
    skins.resetFailuresForTesting();

    // 注销账号：解锁记录随住民删除，兑换码的计数保留
    assert.equal(switches().length, 3);
    db._raw.prepare('DELETE FROM User WHERE id = ?').run(ids.alice);
    assert.deepEqual(switches(), []);
    assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM UserSkin WHERE user_id = ?').get(ids.alice).n, 0);
    assert.equal(db._raw.prepare('SELECT current_uses FROM InviteCode WHERE id = ?').get(shared.id).current_uses, 2);

    // 生成与审计同一事务：审计写入失败时一个码也不留下
    const before = db._raw.prepare('SELECT COUNT(*) AS n FROM InviteCode').get().n;
    db._raw.exec("CREATE TRIGGER fail_skin_audit BEFORE INSERT ON AdminAudit BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.equal((await request('/admin/skin-codes', 'POST', { skin_id: 'sakura', count: 5 }, 'YUYUKO')).status, 500);
    assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM InviteCode').get().n, before);
    db._raw.exec('DROP TRIGGER fail_skin_audit');
    console.log('Skins: legacy invite migration, permissions, code generation, redemption, activation, revoke, expiry, rate limit and audit rollback passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    db._raw.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
