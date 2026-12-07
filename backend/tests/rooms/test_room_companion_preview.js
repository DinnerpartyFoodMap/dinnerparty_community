// 小伙伴的全身静态图（preview）和角色状态里的版本号：test_skins.js 之外的接口补充。
// 临时 SQLite + 临时 RESOURCE_PACK_DIR，本地 express；图片只从临时目录取，不发外部请求。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-companion-preview-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'),
    RESOURCE_PACK_DIR: path.join(temp, 'packs'),
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const { findPack, avatarUrl } = require('../../modules/skins/services/resourcePacks');
const sql = db._raw;
const SECRET = process.env.JWT_SECRET || 'yuyuko_secret_key';
const WINDOW = 12 * 60 * 60;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x18, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(12)]);

const fox = { id: 'fox', name: '小狐狸', version: '1', entry: 'fox.model3.json', avatar: 'avatar.png', preview: 'preview.png' };
const owl = { id: 'owl', name: '猫头鹰', version: '2', entry: 'owl.model3.json', avatar: 'avatar.webp', preview: 'still.webp' };
const same = { id: 'same', name: '同图', version: '1', entry: 'same.model3.json', avatar: 'portrait.png', preview: 'portrait.png' };
const jpg = { id: 'jpg', name: 'JPG', version: '1', entry: 'jpg.model3.json', preview: 'still.jpg' };
const nested = { id: 'nested', name: '子目录', version: '1', entry: 'nested.model3.json', preview: 'art/preview.png' };

const results = [];
let server;

function catalog(...companions) {
    fs.writeFileSync(path.join(process.env.RESOURCE_PACK_DIR, 'catalog.json'), JSON.stringify({ companions }));
}

function writePack(pack, files) {
    const folder = path.join(process.env.RESOURCE_PACK_DIR, 'companion', pack.id, pack.version);
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(folder, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
}

function addUser(id, companions = []) {
    sql.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(id, id, 'unused');
    for (const companion of companions) {
        sql.prepare('INSERT INTO UserCompanion (user_id, companion_id, unlocked_time) VALUES (?, ?, ?)')
            .run(id, companion, new Date().toISOString());
    }
    return jwt.sign({ id }, SECRET);
}

async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`ok ${name}`);
    } catch (error) {
        results.push({ name, ok: false, error });
        console.error(`not ok ${name}`);
        console.error(error.stack || error);
    }
}

async function main() {
    init();
    for (const pack of [fox, owl, same, jpg, nested]) {
        writePack(pack, {
            [pack.entry]: '{"Version":3}',
            ...(pack.avatar ? { [pack.avatar]: pack.avatar.endsWith('.webp') ? WEBP : PNG } : {}),
            ...(pack.preview ? { [pack.preview]: pack.preview.endsWith('.webp') ? WEBP : PNG } : {})
        });
    }
    catalog(fox, owl, same, jpg, nested);
    const alice = addUser('alice', [fox.id, owl.id, same.id, jpg.id, nested.id]);
    const bob = addUser('bob');

    const app = express();
    app.use(express.json());
    app.use('/api/skins', require('../../modules/skins/routes/skins'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    async function api(url, { method = 'GET', token = alice, body } = {}) {
        const response = await fetch(base + url, {
            method,
            headers: {
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {})
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        });
        const text = await response.text();
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        return { status: response.status, body: parsed, headers: response.headers };
    }
    const companions = (token = alice) => api('/api/skins/companions/me', { token });
    const select = (id, token = alice) => api('/api/skins/companions/active', { method: 'PUT', token, body: { companion_id: id } });
    const grantPayload = (url) => jwt.decode(url.split('/').at(-1));
    const imageOf = (url, token = null) => fetch(base + url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

    await test('角色状态：需要登录，内置角色 preview 为 null，owned 带版本', async () => {
        assert.equal((await api('/api/skins/companions/me', { token: null })).status, 401);
        const res = await companions();
        assert.equal(res.status, 200);
        assert.deepEqual([res.body.active, res.body.preview], ['stick-figure', null]);
        const versions = Object.fromEntries(res.body.owned.map(({ id, version }) => [id, version]));
        assert.deepEqual(versions, { fox: '1', owl: '2', same: '1', jpg: '1', nested: '1' });
        assert.ok(res.body.owned.every(({ id, name, version, unlocked_time }) => typeof id === 'string'
            && typeof name === 'string' && typeof version === 'string' && typeof unlocked_time === 'string'));
        assert.ok(res.body.owned.every((entry) => Object.keys(entry).sort().join(',') === 'id,name,unlocked_time,version'));
        assert.equal(JSON.stringify(res.body).includes('preset'), false, '角色状态不泄露预设');
        assert.equal(JSON.stringify(res.body).includes('entry'), false, '角色状态不泄露包文件');
    });

    await test('切换角色：preview 是当前角色的授权地址，同一时段地址相同，至少还有 12 小时', async () => {
        const selected = await select('fox');
        assert.equal(selected.status, 200);
        assert.equal(selected.body.active, 'fox');
        const preview = selected.body.preview;
        assert.match(preview, /^\/api\/skins\/packs\/avatar\//);
        assert.equal(selected.body.owned.find(({ id }) => id === 'owl').version, '2');
        const grant = grantPayload(preview);
        assert.deepEqual([grant.id, grant.version, grant.file], ['fox', '1', 'preview.png']);
        assert.equal(grant.iat % WINDOW, 0);
        assert.equal(grant.exp - grant.iat, 2 * WINDOW);
        assert.ok(grant.exp * 1000 - Date.now() >= WINDOW * 1000, '地址至少还有 12 小时有效');
        assert.equal((await companions()).body.preview, preview, '同一 12 小时时段内地址相同');
    });

    await test('不用登录就能取图：内容、缓存时间和授权到期一致', async () => {
        const preview = (await companions()).body.preview;
        const image = await imageOf(preview);
        assert.equal(image.status, 200);
        assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);
        assert.match(image.headers.get('content-type'), /^image\/png/);
        const grant = grantPayload(preview);
        const maxAge = Number(image.headers.get('cache-control').match(/^private, max-age=(\d+)$/)[1]);
        const remaining = grant.exp - Math.ceil(Date.now() / 1000);
        assert.ok(maxAge >= WINDOW * 1000 / 1000 - 2, '至少 12 小时');
        assert.ok(maxAge <= 24 * 60 * 60 && maxAge >= remaining - 2 && maxAge <= remaining + 1);
    });

    await test('静态图支持 PNG/WebP/子目录；JPG 不当作静态图', async () => {
        const webpState = await select('owl');
        assert.equal(webpState.status, 200);
        assert.equal(grantPayload(webpState.body.preview).file, 'still.webp');
        const webp = await imageOf(webpState.body.preview);
        assert.equal(webp.status, 200);
        assert.match(webp.headers.get('content-type'), /^image\/webp/);

        const nestedState = await select('nested');
        assert.equal(grantPayload(nestedState.body.preview).file, 'art/preview.png');
        assert.equal((await imageOf(nestedState.body.preview)).status, 200);

        const jpgState = await select('jpg');
        assert.equal(jpgState.status, 200);
        assert.equal(jpgState.body.preview, null, 'JPG 不进 preview');
    });

    await test('同一文件兼作 avatar 和 preview 时地址相同', async () => {
        const selected = await select('same');
        assert.equal(selected.status, 200);
        assert.equal(grantPayload(selected.body.preview).file, 'portrait.png');
        assert.equal(avatarUrl(findPack('companion', 'same')), selected.body.preview);
        assert.equal((await imageOf(selected.body.preview)).status, 200);
    });

    await test('清单换文件名：旧 preview 403，新文件可用；换版本后旧 preview 和旧 avatar 都 403', async () => {
        await select('fox');
        const oldPreview = (await companions()).body.preview;
        const oldAvatar = avatarUrl(findPack('companion', 'fox'));
        writePack(fox, { 'replacement.png': PNG });
        catalog({ ...fox, preview: 'replacement.png' }, owl, same, jpg, nested);
        const renamed = await companions();
        const newPreview = renamed.body.preview;
        assert.notEqual(newPreview, oldPreview);
        assert.equal(grantPayload(newPreview).file, 'replacement.png');
        assert.equal((await imageOf(oldPreview)).status, 403, '清单换文件名后旧地址失效');
        assert.equal((await imageOf(newPreview)).status, 200);
        assert.equal((await imageOf(oldAvatar)).status, 200, '没换的大头照地址仍可用');

        const next = { ...fox, version: '2', preview: 'replacement.png' };
        writePack(next, { [next.entry]: '{"Version":3}', [next.avatar]: PNG, [next.preview]: PNG });
        catalog(next, owl, same, jpg, nested);
        const bumped = await companions();
        assert.equal(bumped.body.owned.find(({ id }) => id === 'fox').version, '2');
        assert.equal(grantPayload(bumped.body.preview).version, '2');
        assert.equal((await imageOf(oldPreview)).status, 403, '换版本后旧 preview 失效');
        assert.equal((await imageOf(oldAvatar)).status, 403, '换版本后旧 avatar 也失效');
        assert.equal((await imageOf(bumped.body.preview)).status, 200);
        assert.equal((await imageOf(avatarUrl(findPack('companion', 'fox')))).status, 200);
    });

    await test('静态图授权不能取模型文件，模型授权也不能取图', async () => {
        const preview = (await companions()).body.preview;
        const holder = grantPayload(preview);
        assert.equal((await api(`/api/skins/packs/access/${preview.split('/').at(-1)}/fox.model3.json`,
            { token: null })).status, 403);
        const model = await api('/api/skins/packs/companion/fox');
        assert.equal(model.status, 200);
        assert.deepEqual(Object.keys(model.body).sort(), ['base', 'entry', 'images', 'version']);
        assert.deepEqual([model.body.entry, model.body.version], ['fox.model3.json', '2']);
        const access = model.body.base.split('/').at(-2);
        assert.equal((await api(`/api/skins/packs/avatar/${access}`, { token: null })).status, 403, '模型授权不能当图片授权');
        assert.equal((await imageOf(model.body.base + 'fox.model3.json', alice)).status, 200, '模型文件仍用账号权益下载');
        assert.equal(holder.id, 'fox');
    });

    await test('三个角色的状态接口都带 preview 和 owned[].version；兑换接口按当前角色给 preview', async () => {
        sql.prepare('INSERT INTO InviteCode (code, max_uses, current_uses, companion_id) VALUES (?, 1, 0, ?)')
            .run('OWLCODE1', 'owl');
        await select('fox');
        const ownedBefore = await api('/api/skins/redeem-resource', { method: 'POST', body: { code: 'OWLCODE1' } });
        assert.equal(ownedBefore.status, 200);
        assert.equal(ownedBefore.body.type, 'companion');
        assert.equal(ownedBefore.body.state.preview, (await companions()).body.preview);
        assert.equal(ownedBefore.body.state.owned.find(({ id }) => id === 'owl').version, '2');
        assert.equal(JSON.stringify(ownedBefore.body).includes('preset'), false);

        const redeemed = await api('/api/skins/redeem-resource', { method: 'POST', token: bob, body: { code: 'OWLCODE1' } });
        assert.equal(redeemed.status, 200);
        assert.equal(redeemed.body.already_owned, false);
        assert.deepEqual([redeemed.body.state.active, redeemed.body.state.preview], ['stick-figure', null]);
        assert.deepEqual(redeemed.body.state.owned.map(({ id, version }) => [id, version]), [['owl', '2']]);
        const changed = await select('owl', bob);
        assert.equal(changed.status, 200);
        assert.equal(grantPayload(changed.body.preview).file, 'still.webp');
        assert.equal(changed.body.owned.at(-1).version, '2');
    });

    await test('权限：未登录不能下载模型包，未拥有不能下载或切换', async () => {
        assert.equal((await api('/api/skins/packs/companion/fox', { token: null })).status, 401);
        const carol = addUser('carol');
        assert.equal((await api('/api/skins/packs/companion/fox', { token: carol })).status, 403);
        const missing = 'no-such-role';
        assert.equal((await select(missing, carol)).status, 403);
        assert.equal((await select('fox', carol)).status, 403);
        const empty = await api('/api/skins/companions/active', { method: 'PUT', token: carol, body: {} });
        assert.equal(empty.status, 403);
    });

    const failed = results.filter((result) => !result.ok);
    console.log(`Room companion preview: ${results.length - failed.length}/${results.length} cases passed.`);
    if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    server?.close();
    db._raw.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
