// 分步注册的页序（auth/registerFlow.js）和注册草稿（auth/services/registerDraft.js）。
// 草稿只保存住民名、QQ 号和这次群内验证；过期、缺字段时回到空表单，密码 / 手机号 / 验证码不落地。
// 运行：npm run test:auth
import assert from 'node:assert/strict';
import { REGISTER_STEPS, stepForFields } from '../../../src/auth/registerFlow.js';
import { saveRegisterDraft, clearRegisterDraft, loadRegisterDraft } from '../../../src/auth/services/registerDraft.js';
import { currentQQGroup, loadQQGroup, usesBuiltInQR } from '../../../src/auth/qqCommunityGroup.js';

const DRAFT_KEY = 'foodmap.registerDraft';

// ---- 页序 ----
assert.deepEqual([...REGISTER_STEPS], ['group', 'name', 'qq', 'phone', 'password']);
assert.equal(Object.isFrozen(REGISTER_STEPS), true);

// ---- 提交失败按字段回到哪一页 ----
assert.equal(stepForFields([], 'phone'), 'phone', '没有对应字段留在原页');
assert.equal(stepForFields(undefined, 'qq'), 'qq');
assert.equal(stepForFields(null, 'password'), 'password');
assert.equal(stepForFields(['username'], 'password'), 'name');
assert.equal(stepForFields(['qq'], 'phone'), 'qq');
assert.equal(stepForFields(['code'], 'phone'), 'qq');
assert.equal(stepForFields(['phone'], 'qq'), 'phone');
assert.equal(stepForFields(['phoneCode'], 'password'), 'phone');
assert.equal(stepForFields(['password'], 'phone'), 'password');
assert.equal(stepForFields(['confirmPassword'], 'name'), 'password');
// 多个字段都错时回到最前面的一页
assert.equal(stepForFields(['password', 'username'], 'password'), 'name');
assert.equal(stepForFields(['phone', 'qq'], 'password'), 'qq');
assert.equal(stepForFields(['confirmPassword', 'phoneCode'], 'qq'), 'phone');
// 不认识的字段不影响；只有不认识的字段时留在原页
assert.equal(stepForFields(['terms', 'username'], 'phone'), 'name');
assert.equal(stepForFields(['terms'], 'name'), 'name');
assert.equal(stepForFields(['USERNAME'], 'name'), 'name', '字段名区分大小写');

// ---- 假存储 ----
function makeStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        map,
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)); },
        removeItem: (key) => { map.delete(key); },
        clear: () => map.clear()
    };
}
function installWindow({ native = false, session = makeStorage(), local = makeStorage() } = {}) {
    globalThis.window = {
        Capacitor: { isNativePlatform: () => native },
        sessionStorage: session,
        localStorage: local
    };
    return { session, local };
}

const challenge = {
    id: 'ch-1',
    pollToken: 'poll-token-1',
    qq: '123456789',
    command: '/验证 482913',
    groupLabel: '东方project饭联2群',
    status: 'waiting',
    purpose: 'reset_password', // 不被保存：草稿只用于注册
    userId: 'u-1', // 不在白名单
    expiresIn: 600 // 不随草稿保存
};

// ---- 网页：浏览器用 sessionStorage ----
{
    const { session, local } = installWindow();
    saveRegisterDraft({ username: '幽幽子', challenge, expiresAt: 1_900_000_000_000 });
    assert.equal(local.map.size, 0, '网页不写 localStorage');
    const stored = JSON.parse(session.map.get(DRAFT_KEY));
    assert.deepEqual(stored, {
        username: '幽幽子',
        challenge: {
            id: 'ch-1', pollToken: 'poll-token-1', qq: '123456789',
            command: '/验证 482913', groupLabel: '东方project饭联2群', status: 'waiting'
        },
        expiresAt: 1_900_000_000_000
    });
    assert.equal('purpose' in stored.challenge, false);
    assert.equal('expiresIn' in stored.challenge, false);
    const raw = session.map.get(DRAFT_KEY);
    assert.equal(/password|phone|verificationCode|code/i.test(raw), false, '草稿里没有通行词汇');

    const loaded = loadRegisterDraft(1_800_000_000_000);
    assert.deepEqual(loaded, {
        username: '幽幽子',
        challenge: { ...stored.challenge, purpose: 'register' },
        expiresAt: 1_900_000_000_000
    });
    assert.equal(loaded.challenge.purpose, 'register', '恢复时用途固定为注册');

    clearRegisterDraft();
    assert.equal(session.map.has(DRAFT_KEY), false);
    assert.equal(loadRegisterDraft(), null);
}

// ---- App：原生壳用 localStorage（WebView 被回收后还在） ----
{
    const { session, local } = installWindow({ native: true });
    saveRegisterDraft({ username: '妖梦', challenge, expiresAt: 1_900_000_000_000 });
    assert.equal(session.map.size, 0, 'App 不写 sessionStorage');
    assert.equal(local.map.has(DRAFT_KEY), true);
    assert.equal(loadRegisterDraft(1_800_000_000_000).username, '妖梦');
    clearRegisterDraft();
    assert.equal(local.map.has(DRAFT_KEY), false);
}

// ---- 过期：到期时间之前有效，等于或早于当前时间回到空表单并删除 ----
{
    const { session } = installWindow();
    saveRegisterDraft({ username: '过期住民', challenge, expiresAt: 1000 });
    assert.equal(loadRegisterDraft(999).username, '过期住民', '到期前一毫秒仍有效');
    assert.equal(loadRegisterDraft(1000), null, '到期时间等于当前时间算过期');
    assert.equal(session.map.has(DRAFT_KEY), false, '过期草稿删除');
    saveRegisterDraft({ username: '过期住民', challenge, expiresAt: 500 });
    assert.equal(loadRegisterDraft(1000), null);
    assert.equal(session.map.has(DRAFT_KEY), false);
}

// ---- 缺字段 / 缺存储时按没有草稿处理 ----
{
    const { session } = installWindow();
    const base = { username: '住民', challenge: { ...challenge }, expiresAt: Date.now() + 60_000 };
    for (const [label, draft] of [
        ['没有 id', { ...base, challenge: { ...base.challenge, id: '' } }],
        ['没有 pollToken', { ...base, challenge: { ...base.challenge, pollToken: '' } }],
        ['没有 qq', { ...base, challenge: { ...base.challenge, qq: '' } }],
        ['没有住民名', { ...base, username: '' }],
        ['没有到期时间', { ...base, expiresAt: undefined }]
    ]) {
        session.map.set(DRAFT_KEY, JSON.stringify(draft));
        assert.equal(loadRegisterDraft(), null, label);
        assert.equal(session.map.has(DRAFT_KEY), false, `${label}时删除草稿`);
    }

    // JSON 损坏：按没有草稿处理，不能把整个注册流程卡住（不强制删除，等下次覆盖）
    session.map.set(DRAFT_KEY, '{"username":');
    assert.equal(loadRegisterDraft(), null);

    // 空存储 / 存储不存在 / 读取抛异常
    session.map.delete(DRAFT_KEY);
    assert.equal(loadRegisterDraft(), null);
    const { session: broken } = installWindow();
    broken.getItem = () => { throw new Error('SecurityError'); };
    assert.equal(loadRegisterDraft(), null, '读取被拒时按没有草稿处理');
    globalThis.window = { Capacitor: { isNativePlatform: () => false } };
    assert.equal(loadRegisterDraft(), null, '没有 sessionStorage 时按没有草稿处理');
    assert.doesNotThrow(() => saveRegisterDraft({ username: '住民', challenge, expiresAt: Date.now() + 1000 }), '存不了不影响注册');
    assert.doesNotThrow(() => clearRegisterDraft());
}

// ---- 写入失败 / 值不是字符串时不抛出 ----
{
    const { session } = installWindow();
    session.setItem = () => { throw new Error('QuotaExceededError'); };
    assert.doesNotThrow(() => saveRegisterDraft({ username: '住民', challenge, expiresAt: Date.now() + 1000 }), '存储写不进去时不影响注册');
    session.removeItem = () => { throw new Error('SecurityError'); };
    assert.doesNotThrow(() => clearRegisterDraft());

    // 缺字段的 challenge 存成空串，读回来时因为不完整被删掉
    const { session: fresh } = installWindow();
    saveRegisterDraft({ username: '住民', challenge: { id: 'ch-1' }, expiresAt: Date.now() + 60_000 });
    const stored = JSON.parse(fresh.map.get(DRAFT_KEY));
    assert.equal(stored.challenge.pollToken, '');
    assert.equal(stored.challenge.qq, '');
    assert.equal(loadRegisterDraft(), null);
    assert.equal(fresh.map.has(DRAFT_KEY), false);
}

// ---- 注册页的群：后端配置优先，读不到时用内置的群 ----
const BUILT_IN = {
    name: '东方project饭联2群',
    number: '1053910367',
    joinUrl: 'https://qm.qq.com/q/JOuaMrJ6Q8'
};
{
    assert.deepEqual(currentQQGroup(), BUILT_IN, '还没读到后端配置时用内置的群');
    assert.equal(usesBuiltInQR(BUILT_IN), true);
    assert.equal(usesBuiltInQR({ ...BUILT_IN, name: '换个名字' }), true, '群链接相同就用内置二维码');
    assert.equal(usesBuiltInQR({ ...BUILT_IN, joinUrl: 'https://qm.qq.com/q/other' }), false, '换了群不能用内置二维码');

    const originalFetch = globalThis.fetch;
    const calls = [];
    let reply = { ok: true, status: 200, body: { group: null } };
    globalThis.fetch = async (url, options) => {
        calls.push({ url, options });
        if (reply.network) throw new TypeError('offline');
        return {
            ok: reply.ok ?? (reply.status >= 200 && reply.status < 300),
            status: reply.status,
            json: async () => {
                if (reply.badJson) throw new SyntaxError('Unexpected token');
                return reply.body;
            }
        };
    };
    try {
        // 后端换群：群名、群号、加群链接和二维码地址都跟着变
        reply = {
            status: 200,
            body: {
                group: {
                    name: '新饭联群', number: '7654321', join_url: 'https://qm.qq.com/q/Custom',
                    qr_light: 'https://cdn.example.com/light.png', qr_dark: null
                }
            }
        };
        let group = await loadQQGroup('http://api.test');
        assert.deepEqual(group, {
            name: '新饭联群', number: '7654321', joinUrl: 'https://qm.qq.com/q/Custom',
            qrLight: 'https://cdn.example.com/light.png', qrDark: null
        });
        assert.equal(calls[0].url, 'http://api.test/users/register-group');
        assert.equal(calls[0].options.cache, 'no-store');
        assert.deepEqual(currentQQGroup(), group);

        // 404 / 断网 / 非 JSON：保留最近一次读到的群，不把界面清空
        for (const failure of [{ status: 404, body: {} }, { network: true }, { status: 200, badJson: true }]) {
            reply = failure;
            assert.deepEqual(await loadQQGroup('http://api.test'), group, JSON.stringify(failure));
        }

        // group: null 或无效内容：回到内置的群
        reply = { status: 200, body: { group: null } };
        assert.deepEqual(await loadQQGroup('http://api.test'), BUILT_IN);
        reply = { status: 200, body: {} };
        assert.deepEqual(await loadQQGroup('http://api.test'), BUILT_IN);
    } finally {
        globalThis.fetch = originalFetch;
    }
}

console.log('register flow and draft tests passed: page order, field-to-step mapping, draft storage, configured group fallback.');
