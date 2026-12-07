// iOS 原生登录 / 注册 / 找回密码桥接的网页侧会话（platform/nativeAuth.js），以及 Swift 与网页的源码一致性。
// 运行：npm run test:auth
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createNativeAuthSession, NATIVE_AUTH_REQUESTS } from '../../../src/platform/nativeAuth.js';
import { REGISTER_STEPS } from '../../../src/auth/registerFlow.js';

// ---- 源码比对：Swift 插件和网页下发的内容必须一一对应 ----
const swiftUrl = new URL('../../../ios/App/App/NativeAuthPlugin.swift', import.meta.url);
const swift = readFileSync(swiftUrl, 'utf8');

assert.deepEqual([...NATIVE_AUTH_REQUESTS], ['login', 'checkUsername', 'startQQ', 'sendPhoneCode', 'verifyPhone', 'register', 'resetPassword']);
const swiftRequests = [...new Set([...swift.matchAll(/\brequest\("([^"]+)"/g)].map((match) => match[1]))].sort();
assert.deepEqual(swiftRequests, [...NATIVE_AUTH_REQUESTS].sort(), 'NativeAuthPlugin.swift 的 request("…") 类型都在 NATIVE_AUTH_REQUESTS 里');

// 原生页的文案都由网页的 buildLabels() 下发；两边不能多也不能少
const useNativeUrl = new URL('../../../src/auth/useNativeAuth.js', import.meta.url);
const useNative = readFileSync(useNativeUrl, 'utf8');
const labelsStart = useNative.indexOf('function buildLabels()');
assert.ok(labelsStart > 0, 'useNativeAuth.js 有 buildLabels()');
const labelsBlock = useNative.slice(labelsStart, useNative.indexOf('\n}', labelsStart));
const labelKeys = [...new Set([...labelsBlock.matchAll(/\b([A-Za-z][A-Za-z0-9]*): t\(/g)].map((match) => match[1]))].sort();
const swiftTextKeys = [...new Set([...swift.matchAll(/\b(?:model\.)?text\("([^"]+)"/g)].map((match) => match[1]))].sort();
assert.deepEqual(swiftTextKeys.filter((key) => !labelKeys.includes(key)), [], 'Swift 用到的文案键都在 buildLabels()');
assert.deepEqual(labelKeys.filter((key) => !swiftTextKeys.includes(key)), [], 'buildLabels() 里没有 Swift 不用的键');

// 注册五页顺序与 REGISTER_STEPS 相同
const pagesMatch = swift.match(/static let registerPages: \[Page\] = \[([^\]]+)\]/);
assert.ok(pagesMatch, 'Swift 有 registerPages');
const swiftPages = [...pagesMatch[1].matchAll(/\.([a-z]+)/g)].map((match) => match[1]);
assert.deepEqual(swiftPages, [...REGISTER_STEPS], 'Swift 注册页序与 REGISTER_STEPS 一致');

// 注册页的群由网页下发：快照和 update 里都有 group；Swift 不再用 groupName 这个文案键
assert.equal(labelKeys.includes('groupName'), false, 'buildLabels() 不再下发群名文案');
assert.equal(swift.includes('text("groupName"'), false, 'Swift 不再用 groupName 文案键');
for (const needle of [
    'call.getObject("group")',
    'value["name"] as? String',
    'value["number"] as? String',
    'value["joinURL"]',
    'value["qrLight"]',
    'value["qrDark"]',
    'Self.joinURL(value["joinURL"])',
    'QRCode.remote',
    'base64Encoded',
    'model.community.name',
    'model.community.number',
    'UIApplication.shared.open(url)'
]) {
    assert.ok(swift.includes(needle), `Swift 群配置：${needle}`);
}
assert.ok(useNative.includes('group: groupState(currentQQGroup())'), '原生快照带上群');
assert.ok(useNative.includes('native.update({ group: groupState(group) })'), '读到后端配置后 update 群');
assert.ok(useNative.includes('loadQQGroup(backendUrl)'), '打开原生页时读后端配置的群');

// 插件的方法名、事件名和网页侧一致
for (const method of ['open', 'close', 'respond', 'update']) {
    assert.ok(swift.includes(`CAPPluginMethod(name: "${method}"`), `Swift 实现 ${method}`);
}
assert.ok(swift.includes('notifyListeners("authEvent"'), 'Swift 事件名 authEvent');

const bridge = readFileSync(new URL('../../../ios/App/App/FoodMapBridgeViewController.swift', import.meta.url), 'utf8');
assert.ok(bridge.includes('registerPluginInstance(NativeAuthPlugin())'), 'NativeAuthPlugin 已登记在 FoodMapBridgeViewController.swift');
const project = readFileSync(new URL('../../../ios/App/App.xcodeproj/project.pbxproj', import.meta.url), 'utf8');
assert.ok(project.includes('/* NativeAuthPlugin.swift in Sources */,'), 'NativeAuthPlugin.swift 加入 Xcode 工程的 Sources');
const patch = readFileSync(new URL('../../../scripts/patch-native-projects.mjs', import.meta.url), 'utf8');
assert.ok(patch.includes("'NativeAuthPlugin.swift'"), 'NativeAuthPlugin.swift 登记在 patch-native-projects.mjs');
// open 关闭时返回本次 id 和 cancel 动作
assert.ok(swift.includes('"action": "cancel"'), 'open 关闭时返回 cancel 动作');

// ---- 源码比对：Swift 每个 request("类型", …) 的键 = nativeAuth.js 的白名单 ----
const phoneValuesBlock = swift.match(/private var phoneValues: \[String: Any\] \{\s*\[([^\]]+)\]/);
assert.ok(phoneValuesBlock, 'Swift 有 phoneValues');
const phoneValueKeys = [...phoneValuesBlock[1].matchAll(/"([A-Za-z][A-Za-z0-9]*)"/g)].map((match) => match[1]);
const registerValuesBlock = swift.match(/let values = phoneValues\.merging\(\[([\s\S]*?)\]\) \{ \$1 \}/);
assert.ok(registerValuesBlock, 'Swift 注册提交把 phoneValues 和其余字段合并');
const literalKeys = (text) => [...text.matchAll(/"([A-Za-z][A-Za-z0-9]*)"\s*:/g)].map((match) => match[1]);
const swiftRequestKeys = {};
for (const type of NATIVE_AUTH_REQUESTS) {
    const call = swift.match(new RegExp(`request\\("${type}"\\s*,\\s*([^\\n]+)`));
    assert.ok(call, `Swift 发出 request("${type}")`);
    const argument = call[1];
    let keys;
    if (/\bphoneValues\b/.test(argument)) keys = [...phoneValueKeys, ...literalKeys(argument)];
    else if (/^values\b/.test(argument.trim())) keys = [...phoneValueKeys, ...literalKeys(registerValuesBlock[1])];
    else keys = literalKeys(argument);
    assert.ok(keys.length, `${type} 的键可从 Swift 源码读出`);
    swiftRequestKeys[type] = [...new Set(keys)].sort();
}
const nativeSource = readFileSync(new URL('../../../src/platform/nativeAuth.js', import.meta.url), 'utf8');
const phoneLine = nativeSource.match(/const PHONE = \{([^}]+)\}/);
assert.ok(phoneLine, 'nativeAuth.js 有 PHONE 白名单');
const phoneKeys = [...phoneLine[1].matchAll(/(\w+):\s*\d+/g)].map((match) => match[1]);
const requestsBlock = nativeSource.slice(nativeSource.indexOf('const REQUESTS'), nativeSource.indexOf('export const NATIVE_AUTH_REQUESTS'));
const whitelist = {};
for (const line of requestsBlock.split('\n')) {
    const entry = line.match(/^\s*(\w+):\s*(.+?),?\s*$/);
    if (!entry || !NATIVE_AUTH_REQUESTS.includes(entry[1])) continue;
    const keys = [...(entry[2].includes('PHONE') ? phoneKeys : []), ...[...entry[2].matchAll(/(\w+):\s*\d+/g)].map((match) => match[1])];
    whitelist[entry[1]] = [...new Set(keys)].sort();
}
assert.deepEqual(swiftRequestKeys, whitelist, 'Swift 每个 request 的键与 nativeAuth.js 白名单一致');

// ---- 源码比对：加群先开 QQ 群资料卡（Info.plist / patch 登记 mqqapi），摇动公式与网页相同 ----
const plist = readFileSync(new URL('../../../ios/App/App/Info.plist', import.meta.url), 'utf8');
assert.match(plist, /<key>LSApplicationQueriesSchemes<\/key>\s*<array>[\s\S]*?<string>mqqapi<\/string>[\s\S]*?<\/array>/, 'Info.plist 登记 mqqapi');
assert.ok(patch.includes('mqqapi'), 'patch-native-projects.mjs 登记 mqqapi');
assert.ok(swift.includes('mqqapi://card/show_pslcard'), 'Swift 用 mqqapi 打开群资料卡');
const canOpen = swift.indexOf('canOpenURL(card)');
const joinURL = swift.indexOf('community.joinURL');
assert.ok(canOpen > 0 && joinURL > 0, 'Swift 先 canOpenURL 群资料卡，再退回 joinURL');
assert.ok(canOpen < joinURL, 'Swift 先试群资料卡，不行才开 joinURL');

const useNativeSource = readFileSync(new URL('../../../src/auth/useNativeAuth.js', import.meta.url), 'utf8');
const authFields = readFileSync(new URL('../../../src/auth/components/AuthFields.jsx', import.meta.url), 'utf8');
assert.equal(useNativeSource.includes("t('auth:page.field.hidePassword')"), false, 'buildLabels() 不再下发 hidePassword');
assert.equal(swift.includes('text("hidePassword"'), false, 'Swift 不再使用 hidePassword 文案键');
assert.match(plist, /<key>LSApplicationQueriesSchemes<\/key>/, 'Info.plist 有可查询的 App 列表');
const webShake = authFields.match(/12\s*\*\s*Math\.exp\(\s*-4\s*\*\s*time\s*\)\s*\*\s*Math\.sin\(\s*6\s*\*\s*Math\.PI\s*\*\s*time\s*\)/);
const swiftShake = swift.match(/12\s*\*\s*exp\(\s*-4\s*\*\s*time\s*\)\s*\*\s*sin\(\s*6\s*\*\s*CGFloat\.pi\s*\*\s*time\s*\)/);
assert.ok(webShake, 'AuthFields.jsx 的 SHAKE 公式');
assert.ok(swiftShake, 'Swift AuthShake 的公式');
assert.ok(/duration:\s*500/.test(authFields), 'AuthFields.jsx 抖动 500ms');
assert.ok(/withAnimation\(\.linear\(duration:\s*0\.5\)\)/.test(swift), 'Swift 抖动 0.5 秒');
assert.ok(swift.includes('AuthShake(progress: shake)'), 'Swift 勾选那一行套用 AuthShake');

// ---- 假插件 ----
function harness(openImpl, onRequest = async () => ({ ok: true })) {
    const snapshots = [], responses = [], updates = [], closed = [], finished = [], errors = [], requests = [];
    let listener = null;
    let removals = 0;
    const plugin = {
        addListener: async (name, handler) => {
            assert.equal(name, 'authEvent');
            listener = handler;
            return {
                remove() {
                    removals += 1;
                    if (listener === handler) listener = null;
                }
            };
        },
        open: (snapshot) => {
            snapshots.push(snapshot);
            return Promise.resolve(openImpl(snapshot));
        },
        close: async (payload) => { closed.push(payload); },
        respond: async (payload) => { responses.push(payload); },
        update: async (payload) => { updates.push(payload); }
    };
    const session = createNativeAuthSession(plugin, {
        dark: true,
        draft: { username: '草稿住民', qq: '123456789' },
        group: { name: '内置群', number: '1053910367', joinURL: 'https://qm.qq.com/q/JOuaMrJ6Q8', qrLight: 'aGk=', qrDark: '' }
    }, {
        retryDelay: 0,
        onRequest: async (type, values) => { requests.push([type, values]); return onRequest(type, values); },
        onDropQQ: () => finished.push('dropQQ'),
        onCancelRequest: () => finished.push('cancelRequest'),
        onClose: () => finished.push('close'),
        onError: (error) => errors.push(error)
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    return {
        session, plugin, snapshots, responses, updates, closed, finished, errors, requests,
        removals: () => removals,
        listener: () => listener,
        emit: async (event) => { listener(event); await settle(); },
        emitSync: (event) => listener(event)
    };
}

const cancelOpen = (snapshot) => ({ id: snapshot.id, action: 'cancel' });

// ---- 打开 / 关闭：只接受本次会话的结束动作 ----
{
    const h = harness(cancelOpen);
    await h.session.start();
    assert.equal(h.finished[0], 'close');
    assert.equal(h.errors.length, 0);
    assert.equal(h.snapshots.length, 1);
    assert.equal(h.snapshots[0].dark, true);
    assert.equal(h.snapshots[0].draft.username, '草稿住民');
    assert.deepEqual(h.snapshots[0].group, {
        name: '内置群', number: '1053910367', joinURL: 'https://qm.qq.com/q/JOuaMrJ6Q8', qrLight: 'aGk=', qrDark: ''
    });
    assert.equal(typeof h.snapshots[0].id, 'string');
    assert.equal(h.removals(), 1, '呈现结束后移除监听');
    assert.equal(h.responses.length, 0);
}

// ---- update 原样转发群配置（后端换群后原生页刷新名字 / 群号 / 链接 / 二维码） ----
{
    const h = harness(() => new Promise(() => { }));
    h.session.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const group = {
        name: '新饭联群', number: '7654321', joinURL: 'https://qm.qq.com/q/Custom',
        qrLight: 'https://cdn.example.com/light.png', qrDark: ''
    };
    h.session.update({ group });
    assert.deepEqual(h.updates.at(-1), { id: h.snapshots[0].id, group });
    await h.session.stop();
}
for (const response of [
    (snapshot) => ({ id: 'auth-old', action: 'cancel' }),
    (snapshot) => ({ id: snapshot.id, action: 'submitted' }),
    (snapshot) => ({ id: snapshot.id, action: 'eval' }),
    () => ({ action: 'cancel' })
]) {
    const h = harness(response);
    await h.session.start();
    assert.equal(h.finished.length, 0, '不是本次会话的结束动作不算关闭');
    assert.equal(h.errors.length, 1);
}

// ---- BUSY 重试；其他错误直接交给 onError ----
{
    let calls = 0;
    const h = harness((snapshot) => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('transition'), { code: 'BUSY' });
        return cancelOpen(snapshot);
    });
    await h.session.start();
    assert.equal(calls, 3);
    assert.equal(new Set(h.snapshots.map((snapshot) => snapshot.id)).size, 1, '重试仍是同一个会话 id');
    assert.equal(h.finished[0], 'close');

    const busy = harness(() => { throw Object.assign(new Error('busy'), { code: 'BUSY' }); });
    await busy.session.start();
    assert.equal(busy.snapshots.length, 16, 'BUSY 重试有上限');
    assert.equal(busy.errors.length, 1);
    assert.equal(busy.finished.length, 0);

    const failed = harness(() => { throw new Error('present failed'); });
    await failed.session.start();
    assert.equal(failed.snapshots.length, 1, '其他错误不重试');
    assert.equal(failed.errors.length, 1);
    assert.equal(failed.finished.length, 0);
}

// ---- 事件：只认本次 id 和白名单类型 / 字段；回执不带用户对象和通行凭证 ----
{
    const seen = [];
    const h = harness(() => new Promise(() => { }), async (type, values) => {
        seen.push([type, values]);
        if (type === 'login') {
            return {
                ok: true, cancelled: false, message: '', fields: [], retryAfter: 0,
                user: { id: 'u-1', username: '住民' }, token: 'jwt-secret', requestId: 'server-request-id',
                username: '住民'
            };
        }
        if (type === 'sendPhoneCode') {
            return { ok: true, message: '', fields: [], retryAfter: 0, phone: '+86 13900000000', masked: '139****0000', minutes: 5, resendAfter: 60 };
        }
        throw new Error('模型检查失败');
    });
    h.session.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const id = h.snapshots[0].id;

    // 其他会话、未知事件、缺 requestId：都不处理
    await h.emit({ id: 'auth-old', type: 'login', requestId: 'r0', values: { username: '旧页面', password: 'x' } });
    await h.emit({ id, type: 'eval', requestId: 'r0', values: { username: '未知事件' } });
    await h.emit({ id, type: 'login', values: { username: '缺 requestId', password: 'x' } });
    await h.emit({ id: 'auth-old', type: 'cancel' });
    assert.equal(seen.length, 0);
    assert.equal(h.responses.length, 0);

    // dropQQ / cancel 只有回调，没有回执
    await h.emit({ id, type: 'dropQQ' });
    await h.emit({ id, type: 'cancel', values: { ignored: true } });
    assert.deepEqual(h.finished, ['dropQQ', 'cancelRequest']);
    assert.equal(h.responses.length, 0);

    // 白名单字段以外的输入丢掉，超长截断，非字符串变空串
    await h.emit({ id, type: 'login', requestId: 'r1', values: { username: '居'.repeat(600), password: 42, extra: '不要', user: 'x' } });
    assert.deepEqual(seen[0], ['login', { username: '居'.repeat(512), password: '' }]);
    await h.emit({ id, type: 'startQQ', requestId: 'r2', values: { qq: '1'.repeat(40), purpose: 'register', username: '名'.repeat(600), token: 'x' } });
    assert.deepEqual(seen[1], ['startQQ', { qq: '1'.repeat(32), purpose: 'register', username: '名'.repeat(512) }]);
    await h.emit({ id, type: 'sendPhoneCode', requestId: 'r3', values: { qq: '123456789', code: '123456', countryCode: '86', phone: '13900000000', extra: 1 } });
    assert.deepEqual(seen[2], ['sendPhoneCode', { qq: '123456789', code: '123456', countryCode: '86', phone: '13900000000' }]);
    await h.emit({ id, type: 'verifyPhone', requestId: 'r4', values: { qq: '123456789', code: '123456', countryCode: '86', phone: '13900000000', phoneCode: '654321', extra: 1 } });
    assert.deepEqual(seen[3], ['verifyPhone', { qq: '123456789', code: '123456', countryCode: '86', phone: '13900000000', phoneCode: '654321' }]);
    await h.emit({ id, type: 'register', requestId: 'r5', values: { qq: '123456789', code: '123456', countryCode: '86', phone: '13900000000', phoneCode: '654321', username: '住民', password: 'secret-1', confirmPassword: 'secret-1' } });
    await h.emit({ id, type: 'resetPassword', requestId: 'r6', values: { qq: '123456789', code: '123456', password: 'new-secret', confirmPassword: 'new-secret' } });
    await h.emit({ id, type: 'checkUsername', requestId: 'r7', values: { username: '住民', password: '不要' } });
    assert.deepEqual(seen[6], ['checkUsername', { username: '住民' }]);

    // 回执：按 requestId 回传，用户对象和通行凭证不下发
    const loginReply = h.responses.find((response) => response.requestId === 'r1');
    assert.equal(loginReply.ok, true);
    assert.equal(loginReply.username, '住民');
    assert.equal(loginReply.user, undefined, '不回传用户对象');
    assert.equal(loginReply.token, undefined, '不回传通行凭证');
    assert.equal(loginReply.requestId, 'r1');
    assert.equal(loginReply.id, id);
    assert.ok(!JSON.stringify(loginReply).includes('jwt-secret'));
    assert.ok(!JSON.stringify(loginReply).includes('server-request-id'));
    assert.equal(loginReply.message, '');
    assert.deepEqual(loginReply.fields, []);
    assert.equal(loginReply.retryAfter, 0);
    assert.equal(loginReply.sent, undefined);

    // 私信验证码结果回传 sent（只含两个数字）
    const sentReply = h.responses.find((response) => response.requestId === 'r3');
    assert.deepEqual(sentReply.sent, { minutes: 5, resendAfter: 60 });
    assert.equal(sentReply.ok, true);

    // 网页没回应 / 抛异常：回执失败，不崩
    const registerReply = h.responses.find((response) => response.requestId === 'r5');
    assert.equal(registerReply.ok, false);
    assert.equal(registerReply.message, '模型检查失败');
    assert.deepEqual(registerReply.fields, []);
}

// ---- 失败结果的字段：message 截断、retryAfter、fields；没有 username 时不带该键 ----
{
    const h = harness(() => new Promise(() => { }), async () => ({
        ok: false, message: 'x'.repeat(400), fields: ['qq'], retryAfter: 30
    }));
    h.session.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.emit({ id: h.snapshots[0].id, type: 'login', requestId: 'rf', values: {} });
    assert.equal(h.responses.length, 1);
    const reply = h.responses[0];
    assert.equal(reply.message.length, 300);
    assert.deepEqual(reply.fields, ['qq']);
    assert.equal(reply.retryAfter, 30);
    assert.equal('username' in reply, false);
    assert.equal('sent' in reply, false);
}

// ---- stop：关闭后的事件与结果都不回执；update 只在打开后下发 ----
{
    let resolveOpen;
    let resolveRequest;
    const requestDone = new Promise((resolve) => { resolveRequest = resolve; });
    const h = harness(() => new Promise((resolve) => { resolveOpen = resolve; }), () => requestDone);
    const started = h.session.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const id = h.snapshots[0].id;

    h.session.update({ dark: false, challenge: { qq: '123456789', status: 'waiting' } });
    assert.deepEqual(h.updates.at(-1), { id, dark: false, challenge: { qq: '123456789', status: 'waiting' } });

    // 提交还没回来时关闭：late 结果不回执，也不再回调关闭
    const listener = h.listener();
    h.emitSync({ id, type: 'login', requestId: 'late', values: { username: '住民', password: 'secret-1' } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.session.stop({ animated: true });
    assert.deepEqual(h.closed, [{ id, animated: true }]);
    resolveRequest({ ok: true, user: { id: 'u-1' }, token: 'late-token' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.responses.length, 0, 'stop 之后到的结果不回执');

    // 关闭后的事件直接忽略（原生页已经收起时还可能收到迟到的 dropQQ）
    listener({ id, type: 'dropQQ' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(h.finished, []);

    // stop 后 update 不再下发；打开的 Promise 结束后也不回调
    h.session.update({ dark: true });
    assert.equal(h.updates.length, 1);
    resolveOpen({ id, action: 'cancel' });
    await started;
    assert.equal(h.finished.length, 0);
    assert.equal(h.errors.length, 0);
    assert.equal(h.removals(), 1);

    // 未打开前 update 被忽略；关闭失败不影响调用方
    const early = harness(() => new Promise(() => { }));
    early.session.update({ dark: false });
    assert.equal(early.updates.length, 0);
    early.plugin.close = async () => { throw new Error('already gone'); };
    await assert.doesNotReject(() => early.session.stop());
    assert.equal(early.closed.length, 0);
}

// ---- 未打开完就 stop：open 的结果不再回调 ----
{
    let resolveOpen;
    const h = harness(() => new Promise((resolve) => { resolveOpen = resolve; }));
    const started = h.session.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const id = h.snapshots[0].id;
    await h.session.stop();
    resolveOpen({ id, action: 'cancel' });
    await started;
    assert.equal(h.finished.length, 0);
    assert.equal(h.errors.length, 0);
    assert.equal(h.removals(), 1);
}

// ---- 打开的 Promise 被拒绝（不是 BUSY）：onError ----
{
    const h = harness(() => Promise.reject(new Error('present failed')));
    await h.session.start();
    assert.equal(h.errors.length, 1);
    assert.equal(h.finished.length, 0);
}

// ---- 桥接 → 真 session：Swift 实际发的 values（键从 NativeAuthPlugin.swift 抄）走完 web 请求 ----
{
    const makeStorage = () => {
        const map = new Map();
        return {
            getItem: (key) => (map.has(key) ? map.get(key) : null),
            setItem: (key, value) => { map.set(key, String(value)); },
            removeItem: (key) => { map.delete(key); },
            clear: () => map.clear()
        };
    };
    globalThis.window = {
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (id) => clearInterval(id),
        sessionStorage: makeStorage(),
        localStorage: makeStorage(),
        dispatchEvent() { }
    };
    globalThis.document = {
        visibilityState: 'visible',
        addEventListener() { },
        removeEventListener() { }
    };
    const calls = [];
    const polls = { code: '777777' };
    globalThis.fetch = async (input, options = {}) => {
        const url = String(input);
        const headers = options.headers || {};
        const call = { url, method: String(options.method || 'GET').toUpperCase(), headers, body: null };
        const raw = options.body;
        if (typeof raw === 'string' && raw) {
            const type = String(headers['Content-Type'] || headers['content-type'] || '');
            call.body = type.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
        }
        calls.push(call);
        const path = new URL(url).pathname;
        let status = 200;
        let body = {};
        if (path === '/diagnostics/client-auth') {
            status = 204;
            body = '';
        } else if (path === '/users/login') {
            body = { user: { id: 'u-native', username: '原生住民' }, token: 'native-jwt' };
        } else if (path === '/users/username-check') {
            body = { ok: true, username: 'YUYUKO' };
        } else if (path === '/users/qq-challenge' && call.method === 'POST') {
            const seq = calls.filter((item) => new URL(item.url).pathname === '/users/qq-challenge').length;
            body = {
                challengeId: `native-challenge-${seq}`, pollToken: 'native-poll-token',
                command: call.body.purpose === 'reset_password' ? '/找回密码 123456' : '/验证 123456',
                expiresIn: 600, groupLabel: '饭联测试群'
            };
        } else if (path.startsWith('/users/qq-challenge/')) {
            body = { status: 'verified', expiresIn: 1800, verificationCode: polls.code };
        } else if (path === '/users/phone-code') {
            body = { success: true, phone: '139****0000', expires_in: 300, resend_after: 60 };
        } else if (path === '/users/phone-code/verify') {
            body = { ok: true };
        } else if (path === '/users/register') {
            body = { user: { id: 'u-native', username: 'YUYUKO' }, token: 'native-jwt' };
        } else if (path === '/users/password-reset') {
            body = { user: { id: 'u-native', username: '原生住民' }, token: 'native-jwt' };
        }
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        return {
            ok: status >= 200 && status < 300,
            status,
            headers: { get: () => null },
            text: async () => text
        };
    };

    const { createAuthSession } = await import('../../../src/auth/services/authSession.js');
    const real = createAuthSession({ backendUrl: 'http://api.test', onChange: () => { } });
    const seen = [];
    const h = harness(() => new Promise(() => { }), async (type, values) => {
        seen.push([type, values]);
        // useNativeAuth.js 的桥接就是这一行：原生交回的 values 直接给 session 的同名方法
        return real[type](values);
    });
    h.session.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const id = h.snapshots[0].id;
    const send = async (type, values, requestId) => {
        await h.emit({ id, type, requestId, values });
        for (let attempt = 0; attempt < 200; attempt += 1) {
            const reply = h.responses.find((response) => response.requestId === requestId);
            if (reply) return reply;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.fail(`没有等到 ${type} 的回执`);
    };
    const backendCalls = (path) => calls.filter((call) => new URL(call.url).pathname === path);

    // 七种请求各发一次；键和值按 Swift 源码（swiftRequestKeys）构造
    const samples = {
        login: { username: '原生住民', password: 'secret-1' },
        checkUsername: { username: 'ＹＵＹＵＫＯ' },
        startQQ: { qq: '123456789', purpose: 'register', username: 'YUYUKO' },
        sendPhoneCode: { qq: '123456789', code: '', countryCode: '86', phone: '13900000000' },
        verifyPhone: { qq: '123456789', code: '', countryCode: '86', phone: '13900000000', phoneCode: '123456' },
        register: {
            qq: '123456789', code: '', countryCode: '86', phone: '13900000000', phoneCode: '123456',
            username: 'YUYUKO', password: 'secret-1', confirmPassword: 'secret-1'
        },
        resetPassword: { qq: '123456789', code: '', password: 'new-secret', confirmPassword: 'new-secret' }
    };
    const valuesOf = (type) => Object.fromEntries(swiftRequestKeys[type].map((key) => [key, samples[type][key]]));

    let reply = await send('login', valuesOf('login'), 'r-login');
    assert.equal(reply.ok, true);
    assert.equal(reply.token, undefined, '登录凭证不回到原生');
    const loginBody = backendCalls('/users/login').at(-1).body;
    assert.equal(loginBody.username, '原生住民');
    assert.equal(loginBody.password, 'secret-1');

    // checkUsername：Swift 传对象 { username }，web session 必须把它当成名字而不是空
    reply = await send('checkUsername', valuesOf('checkUsername'), 'r-name');
    assert.equal(reply.ok, true, '桥接的 checkUsername 成功');
    assert.equal(reply.username, 'YUYUKO', '回执带规范化后的住民名');
    const nameBody = backendCalls('/users/username-check').at(-1).body;
    assert.deepEqual(nameBody, { username: 'YUYUKO' }, '住民名真的发到了后端（旧 bug 会发空或直接失败）');

    reply = await send('startQQ', valuesOf('startQQ'), 'r-qq');
    assert.equal(reply.ok, true);
    assert.deepEqual(backendCalls('/users/qq-challenge').at(-1).body, { qq: '123456789', purpose: 'register' });
    // 群内验证每 2 秒轮询一次；等它把 challenge 标成 verified 后再发短信
    await new Promise((resolve) => setTimeout(resolve, 2100));

    reply = await send('sendPhoneCode', valuesOf('sendPhoneCode'), 'r-sms');
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.sent, { minutes: 5, resendAfter: 60 }, '回执带私信 / 短信两个数字');
    assert.deepEqual(backendCalls('/users/phone-code').at(-1).body, {
        qq: '123456789', verificationCode: '777777', countryCode: '86', phone: '13900000000'
    });

    polls.code = '888888';
    reply = await send('verifyPhone', valuesOf('verifyPhone'), 'r-verify');
    assert.equal(reply.ok, true);
    assert.equal(backendCalls('/users/phone-code/verify').at(-1).body.verificationCode, '888888', '核对用刚轮询到的最新码');
    assert.equal(backendCalls('/users/phone-code/verify').at(-1).body.phoneCode, '123456');

    polls.code = '999999';
    reply = await send('register', valuesOf('register'), 'r-register');
    assert.equal(reply.ok, true);
    assert.equal(reply.token, undefined, '通行凭证不回到原生');
    assert.equal(Object.hasOwn(reply, 'user'), false, '用户对象不回到原生');
    const registerBody = backendCalls('/users/register').at(-1).body;
    assert.equal(registerBody.username, 'YUYUKO');
    assert.equal(registerBody.verificationCode, '999999');
    assert.equal(registerBody.phoneCode, '123456');
    assert.equal(registerBody.password, 'secret-1');

    // 找回密码：Swift 在 resetQQ 页传 purpose=reset_password 和空住民名
    reply = await send('startQQ', { ...valuesOf('startQQ'), purpose: 'reset_password', username: '' }, 'r-qq-reset');
    assert.equal(reply.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 2100));
    polls.code = '444444';
    reply = await send('resetPassword', valuesOf('resetPassword'), 'r-reset');
    assert.equal(reply.ok, true);
    assert.equal(reply.token, undefined);
    assert.equal(backendCalls('/users/password-reset').at(-1).body.verificationCode, '444444');
    assert.equal(backendCalls('/users/password-reset').at(-1).body.newPassword, 'new-secret');

    // 原生交回的 values 被白名单过滤后，键正好是 Swift 发的那些
    for (const [type, keys] of Object.entries(swiftRequestKeys)) {
        const entry = seen.find(([seenType]) => seenType === type);
        assert.ok(entry, `桥接处理了 ${type}`);
        assert.deepEqual(Object.keys(entry[1]).sort(), keys, `${type} 交给 session 的键与 Swift 一致`);
    }

    await h.session.stop();
    real.dispose();
}

console.log(`native auth bridge tests passed: ${NATIVE_AUTH_REQUESTS.length} request types, ${labelKeys.length} labels, ${swiftPages.length} pages.`);
