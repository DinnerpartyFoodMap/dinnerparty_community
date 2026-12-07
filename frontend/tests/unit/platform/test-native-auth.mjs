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

console.log(`native auth bridge tests passed: ${NATIVE_AUTH_REQUESTS.length} request types, ${labelKeys.length} labels, ${swiftPages.length} pages.`);
