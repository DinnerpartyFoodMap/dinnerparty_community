// 角色资源包的本地缓存补充（src/companion/companionPack.js → platform/cacheStore.js）：
// forget 后重新下载、每个角色各留一个版本、403 只删这个角色、下载失败不写缓存、版本号辅助函数。
import assert from 'node:assert/strict';

globalThis.window = { location: { href: 'https://www.dinnerparty.cc/companion' } };

const BACKEND = 'https://www.dinnerparty.cc/backend';
const GRANT = '/api/skins/packs/access/';
const grantBase = (id) => `${GRANT}grant-${id}/`;
const MANIFEST = { Version: 3, FileReferences: { Moc: 'body.moc3', Textures: ['textures/tex_00.png'] } };
const results = [];

function test(name, fn) {
    return Promise.resolve().then(fn).then(() => {
        results.push({ name, ok: true });
        console.log(`ok ${name}`);
    }, (error) => {
        results.push({ name, ok: false, error });
        console.error(`not ok ${name}\n${error.stack || error}`);
    });
}

function fakeIndexedDb() {
    const disk = new Map();
    const task = (run) => {
        const request = {};
        queueMicrotask(() => { request.result = run(); request.onsuccess?.(); });
        return request;
    };
    globalThis.indexedDB = {
        open: () => task(() => ({
            objectStoreNames: { contains: () => true },
            transaction: () => {
                const transaction = { objectStore: () => ({
                    get: (key) => ({ result: structuredClone(disk.get(key)) }),
                    put: (value, key) => { disk.set(key, structuredClone(value)); return {}; },
                    delete: (key) => { disk.delete(key); return {}; }
                }) };
                setTimeout(() => transaction.oncomplete());
                return transaction;
            }
        }))
    };
    return disk;
}

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

/** 假后端：每个角色一个当前版本；mode 控制授权 / 文件下载的失败方式 */
function serve(roles) {
    const requests = [];
    const state = { mode: 'ok' };
    globalThis.fetch = async (url) => {
        const { href } = new URL(url, window.location.href);
        if (href.includes('/companions/stick-figure/')) return Response.json({});
        requests.push(href);
        if (href.endsWith('/companions/')) return new Response('{}');
        const grant = href.match(/\/api\/skins\/packs\/companion\/([^/]+)$/);
        if (grant) {
            const role = roles[grant[1]];
            if (!role) return Response.json({ error: '找不到资源包' }, { status: 404 });
            if (state.mode === 'lost') return Response.json({ error: '请先解锁这个资源包' }, { status: 403 });
            return Response.json({ base: grantBase(grant[1]), entry: role.entry, version: role.version, images: [] });
        }
        const file = href.match(/\/api\/skins\/packs\/access\/grant-([^/]+)\/(.+)$/);
        if (file) {
            const role = roles[file[1]];
            const relative = decodeURIComponent(file[2]);
            const version = role?.version ?? '?';
            if (state.mode === 'broken') return new Response('', { status: 404 });
            if (relative.endsWith('.model3.json')) return Response.json(MANIFEST);
            return new Response(`v${version} ${relative.split('/').at(-1)}`, { headers: { 'Content-Type': 'application/octet-stream' } });
        }
        return new Response('', { status: 404 });
    };
    return { requests, state };
}

const roles = {
    fox: { entry: 'fox.model3.json', version: '1' },
    owl: { entry: 'owl.model3.json', version: '3' }
};
const disk = fakeIndexedDb();
const packRequests = (requests) => requests.filter((href) => href.includes('/api/skins/packs/'));
const again = async () => import(`../../../src/companion/companionPack.js?launch=${Math.random()}`);
const texture = async (files) => files.find((file) => file.name === 'tex_00.png').text();

async function main() {
    await test('forgetCompanionPack：丢掉内存和本机的缓存，下次重新下载', async () => {
        const { requests } = serve(roles);
        const { loadCompanionPack, forgetCompanionPack } = await again();
        const first = await loadCompanionPack(BACKEND, 'token', 'fox', { version: '1' });
        assert.equal(await texture(first), 'v1 tex_00.png');
        await wait();
        assert.deepEqual([...disk.keys()], ['companion-pack:fox']);
        const grantsBefore = packRequests(requests).filter((href) => href.endsWith('/companion/fox')).length;

        forgetCompanionPack('fox');
        await wait();
        assert.equal(disk.size, 0, '本机缓存丢掉');
        const second = await loadCompanionPack(BACKEND, 'token', 'fox', { version: '1' });
        assert.equal(await texture(second), 'v1 tex_00.png');
        assert.equal(packRequests(requests).filter((href) => href.endsWith('/companion/fox')).length,
            grantsBefore + 1, '内存里的也丢了，重新取授权');
        await wait();
        assert.equal(disk.get('companion-pack:fox').version, '1');
    });

    await test('每个角色各留一个版本；forget 一个不影响另一个', async () => {
        disk.clear();
        const { requests } = serve(roles);
        const first = await again();
        const [foxFiles, owlFiles] = await Promise.all([
            first.loadCompanionPack(BACKEND, 'token', 'fox', { version: '1' }),
            first.loadCompanionPack(BACKEND, 'token', 'owl', { version: '3' })
        ]);
        assert.equal(await texture(foxFiles), 'v1 tex_00.png');
        assert.equal(await texture(owlFiles), 'v3 tex_00.png');
        await wait();
        assert.deepEqual([...disk.keys()].sort(), ['companion-pack:fox', 'companion-pack:owl']);
        assert.deepEqual([...disk.values()].map(({ version }) => version).sort(), ['1', '3']);
        await first.loadCompanionPack(BACKEND, 'token', 'owl', { version: '2' });
        await wait();
        assert.equal(disk.size, 2, '换成新版本也只留一个');
        assert.equal(disk.get('companion-pack:owl').version, '3', '服务端还是 3 时沿用本机 3');

        first.forgetCompanionPack('fox');
        await wait();
        assert.deepEqual([...disk.keys()], ['companion-pack:owl'], '只丢 fox');

        requests.length = 0;
        const relaunched = await again();
        const cached = await relaunched.loadCompanionPack(BACKEND, 'token', 'owl', { version: '3' });
        assert.equal(await texture(cached), 'v3 tex_00.png');
        assert.deepEqual(packRequests(requests), [], 'owl 版本没变，一个请求都不发');
    });

    await test('403：删掉这个角色本机的包并抛错，不动别的角色', async () => {
        disk.clear();
        const { state, requests } = serve(roles);
        const first = await again();
        await first.loadCompanionPack(BACKEND, 'token', 'fox', { version: '1' });
        await wait();
        state.mode = 'lost';
        await assert.rejects(first.loadCompanionPack(BACKEND, 'token', 'owl', { version: '3' }),
            (error) => error.status === 403);
        await wait();
        assert.deepEqual([...disk.keys()], ['companion-pack:fox'], 'owl 没有本机包，fox 保留');
        assert.ok(packRequests(requests).some((href) => href.endsWith('/companion/owl')));
        state.mode = 'ok';
        assert.equal(await texture(await first.loadCompanionPack(BACKEND, 'token', 'owl', { version: '3' })), 'v3 tex_00.png',
            '权限恢复后可以重新下载');
        await wait();
        assert.deepEqual([...disk.keys()].sort(), ['companion-pack:fox', 'companion-pack:owl']);
    });

    await test('同一个角色同时只取一次（不知道版本时）', async () => {
        disk.clear();
        const { requests } = serve(roles);
        const first = await again();
        const [left, right] = await Promise.all([
            first.loadCompanionPack(BACKEND, 'token', 'fox'),
            first.loadCompanionPack(BACKEND, 'token', 'fox')
        ]);
        assert.equal(left, right, '共用同一个下载');
        assert.equal(packRequests(requests).filter((href) => href.endsWith('/companion/fox')).length, 1);
        assert.equal(await texture(left), 'v1 tex_00.png');
    });

    await test('下载失败且没有本机包时抛错、不写缓存；之后重试成功', async () => {
        disk.clear();
        const { state } = serve(roles);
        const first = await again();
        state.mode = 'broken';
        await assert.rejects(first.loadCompanionPack(BACKEND, 'token', 'fox', { version: '1' }));
        await wait();
        assert.equal(disk.size, 0, '失败不写半个版本');
        state.mode = 'ok';
        const retried = await first.loadCompanionPack(BACKEND, 'token', 'fox', { version: '1' });
        assert.equal(await texture(retried), 'v1 tex_00.png');
        await wait();
        assert.equal(disk.get('companion-pack:fox').version, '1');
    });

    await test('companionVersion：当前额外角色在 owned 里的版本，内置 / 没有时为 null', async () => {
        const { companionVersion } = await again();
        const owned = [{ id: 'fox', version: '2' }, { id: 'owl', version: '1' }];
        assert.equal(companionVersion({ active: 'fox', owned }), '2');
        assert.equal(companionVersion({ active: 'owl', owned }), '1');
        assert.equal(companionVersion({ active: 'stick-figure', owned }), null);
        assert.equal(companionVersion({ active: 'fox', owned: [] }), null);
        assert.equal(companionVersion({ active: 'fox' }), null);
        assert.equal(companionVersion(null), null);
    });

    await test('返回文件列表：清单在前，引用文件带相对路径和文件名', async () => {
        disk.clear();
        serve(roles);
        const files = await (await again()).loadCompanionPack(BACKEND, 'token', 'fox', { version: '1' });
        assert.deepEqual(files.map((file) => file.webkitRelativePath),
            ['fox.model3.json', 'body.moc3', 'textures/tex_00.png']);
        assert.deepEqual(files.map((file) => file.name), ['fox.model3.json', 'body.moc3', 'tex_00.png']);
        assert.ok(files.every((file) => file instanceof File));
        const manifest = JSON.parse(await files[0].text());
        assert.equal(manifest.Version, 3);
        assert.equal(manifest.FileReferences.Moc, 'body.moc3');
    });

    const failed = results.filter((result) => !result.ok);
    console.log(`Companion pack cache: ${results.length - failed.length}/${results.length} cases passed.`);
    if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
