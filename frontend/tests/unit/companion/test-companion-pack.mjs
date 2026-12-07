// 角色资源包下载（src/companion/companionPack.js）：后端地址带不带路径前缀都能取到文件，清单引用目录外的文件时拒绝。
import assert from 'node:assert/strict';

globalThis.window = { location: { href: 'https://www.dinnerparty.cc/companion' } };
const { loadCompanionPack } = await import('../../../src/companion/companionPack.js');

const GRANT = '/api/skins/packs/access/grant/';
const references = { Moc: 'fox.moc3', Textures: ['fox.1024/texture_00.png'], Physics: 'fox.physics3.json', Motions: { Idle: [{ File: 'motion/idle.motion3.json' }] } };

/** 假后端：只认 backendUrl 下面的地址，返回请求过的地址 */
function serve(backendUrl, { entry = 'fox.model3.json', refs = references } = {}) {
    const requests = [];
    globalThis.fetch = async (url) => {
        const { href } = new URL(url, window.location.href);
        requests.push(href);
        if (href === `${backendUrl}/api/skins/packs/companion/fox`) return Response.json({ base: GRANT, entry, version: backendUrl + entry, images: [] });
        if (href === `${backendUrl}${GRANT}${entry}`) return Response.json({ Version: 3, FileReferences: refs });
        return href.startsWith(`${backendUrl}${GRANT}`) ? new Response('file') : new Response('', { status: 404 });
    };
    return requests;
}

for (const backendUrl of ['http://127.0.0.1:7000', 'https://www.dinnerparty.cc/backend']) {
    const requests = serve(backendUrl);
    const files = await loadCompanionPack(backendUrl, 'token', 'fox');
    const paths = files.map((file) => file.webkitRelativePath);
    assert.deepEqual(paths.slice(0, 5), ['fox.model3.json', 'fox.moc3', 'fox.1024/texture_00.png', 'fox.physics3.json', 'motion/idle.motion3.json'], backendUrl);
    assert.ok(requests.includes(`${backendUrl}${GRANT}fox.moc3`), '从后端地址下面取文件');

    // 清单放在子目录里，引用上一层仍在包内的文件
    serve(backendUrl, { entry: 'model/fox.model3.json', refs: { Moc: '../fox.moc3', Textures: ['a.png'] } });
    assert.deepEqual((await loadCompanionPack(backendUrl, 'token', 'fox')).slice(0, 3).map((file) => file.webkitRelativePath), ['model/fox.model3.json', 'fox.moc3', 'model/a.png']);

    for (const [index, outside] of ['../other/fox.moc3', '/fox.moc3', 'https://example.com/fox.moc3'].entries()) {
        const asked = serve(backendUrl, { entry: `outside${index}.model3.json`, refs: { ...references, Moc: outside } });
        await assert.rejects(loadCompanionPack(backendUrl, 'token', 'fox'), undefined, `${outside} 在包外`);
        assert.ok(!asked.includes(new URL(outside, `${backendUrl}${GRANT}`).href), '不请求包外的地址');
    }
}

console.log('companion pack ok');
