// 住民名 / 小伙伴名字：前端 nameRules 与后端 modules/accounts/services/nameRules.js 对同一份用例表
// （backend/tests/accounts/name_rules_cases.json）给出完全相同的结果；再测小伙伴名字的本地提示（G）
// 和保存住民名（settings/accountSettings.js 的 saveUsername）。
// 运行：node --import ./scripts/support/json-modules.mjs tests/unit/auth/test-name-rules.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import {
    USERNAME_MAX_LENGTH, COMPANION_NAME_MAX_LENGTH, canonicalName, normalizeName
} from '../../../src/auth/nameRules.js';
import { roomNameError, roomNameProblem } from '../../../src/companion/roomViewModel.js';
import { saveUsername } from '../../../src/settings/accountSettings.js';

const require = createRequire(import.meta.url);
const backend = require('../../../../backend/modules/accounts/services/nameRules.js');
const cases = JSON.parse(readFileSync(new URL('../../../../backend/tests/accounts/name_rules_cases.json', import.meta.url), 'utf8'));

// ---- 同一份用例表：两边结果必须完全一致，并且符合接口约定 ----
assert.equal(backend.USERNAME_MAX_LENGTH, USERNAME_MAX_LENGTH);
assert.equal(USERNAME_MAX_LENGTH, 64);
assert.equal(COMPANION_NAME_MAX_LENGTH, 12);
let compared = 0;
for (const { input, maxLength, expect } of cases) {
    const options = maxLength === undefined ? undefined : { maxLength };
    const front = options ? normalizeName(input, options) : normalizeName(input);
    const back = options ? backend.normalizeName(input, options) : backend.normalizeName(input);
    assert.deepEqual(front, expect, `前端用例 ${JSON.stringify(input)}（maxLength ${maxLength ?? 64}）`);
    assert.deepEqual(back, expect, `后端用例 ${JSON.stringify(input)}（maxLength ${maxLength ?? 64}）`);
    assert.deepEqual(front, back, `前后端应一致：${JSON.stringify(input)}`);
    compared += 1;
}

// 边界：长度按规范化之后的码点计，原始输入超过 512 个 UTF-16 码元直接 too_long
const generated = [
    ['x'.repeat(64), undefined, { ok: true, value: 'x'.repeat(64) }],
    ['x'.repeat(65), undefined, { ok: false, reason: 'too_long' }],
    ['汉'.repeat(64), undefined, { ok: true, value: '汉'.repeat(64) }],
    ['汉'.repeat(65), undefined, { ok: false, reason: 'too_long' }],
    ['㍿'.repeat(17), undefined, { ok: false, reason: 'too_long' }],
    ['x'.repeat(512), undefined, { ok: false, reason: 'too_long' }],
    ['x'.repeat(513), undefined, { ok: false, reason: 'too_long' }],
    ['x'.repeat(600), undefined, { ok: false, reason: 'too_long' }],
    ['😀'.repeat(300), undefined, { ok: false, reason: 'too_long' }],
    ['𠮷'.repeat(64), undefined, { ok: true, value: '𠮷'.repeat(64) }],
    ['𠮷'.repeat(65), undefined, { ok: false, reason: 'too_long' }],
    ['汤'.repeat(12), 12, { ok: true, value: '汤'.repeat(12) }],
    ['汤'.repeat(13), 12, { ok: false, reason: 'too_long' }],
    ['汤圆😀', 12, { ok: false, reason: 'bad_char', char: '😀' }]
];
for (const [input, maxLength, expect] of generated) {
    const options = maxLength === undefined ? undefined : { maxLength };
    const front = options ? normalizeName(input, options) : normalizeName(input);
    const back = options ? backend.normalizeName(input, options) : backend.normalizeName(input);
    assert.deepEqual(front, expect, `前端边界 ${JSON.stringify(input).slice(0, 24)}…`);
    assert.deepEqual(back, expect, `后端边界 ${JSON.stringify(input).slice(0, 24)}…`);
    assert.deepEqual(front, back);
    compared += 1;
}

// canonicalName 两边也一致
for (const input of ['  ＹＵＹＵＫＯ  ', '灵梦・博丽', 'A〜B', '‘quote’', 'a   b', '　全角　空格　', null, 'x'.repeat(513)]) {
    assert.deepEqual(canonicalName(input), backend.canonicalName(input), JSON.stringify(input));
}

// ---- G. 小伙伴名字的本地检查：新名字按 A 的规则，没改的旧名字只按旧规则 ----
assert.deepEqual(roomNameError('🍜汤圆', '饭桶'), { key: 'badChar', values: { char: '🍜', max: 12 } });
assert.deepEqual(roomNameError('小满♪', '饭桶'), { key: 'badChar', values: { char: '♪', max: 12 } });
assert.deepEqual(roomNameError('---', '饭桶'), { key: 'noLetter', values: { char: '', max: 12 } });
assert.deepEqual(roomNameError('小\u200b满', '饭桶'), { key: 'invisible', values: { char: '', max: 12 } });
assert.deepEqual(roomNameError('汤'.repeat(13), '饭桶'), { key: 'long', values: { char: '', max: 12 } });
assert.deepEqual(roomNameError('   ', '饭桶'), { key: 'empty', values: {} });
assert.deepEqual(roomNameError('饭桶', '饭桶'), { key: 'default', values: {} });
assert.deepEqual(roomNameError('a.com', '饭桶'), { key: 'link', values: {} });
assert.equal(roomNameError('Ｒｉｃｅ' + '团'.repeat(8), '饭桶'), null, '全角字母按半角计数');
assert.equal(roomNameError('小满', '饭桶'), null);
assert.equal(roomNameProblem('🍜汤圆', '饭桶'), 'badChar');
assert.equal(roomNameProblem('小满', '饭桶'), null);

// 没改的旧名字（previousName 相同）：以前起的带表情的名字照样能保存；全是标点仍然不行
assert.equal(roomNameError('😀🍞', '饭桶', '😀🍞'), null);
assert.equal(roomNameError(' 😀🍞 ', '饭桶', '😀🍞'), null, '两端空白不算改名');
assert.deepEqual(roomNameError('……！', '饭桶', '……！'), { key: 'symbols', values: {} });
assert.deepEqual(roomNameError('小满♪', '饭桶', '小满'), { key: 'badChar', values: { char: '♪', max: 12 } }, '改了就用新规则');

// ---- G. 保存住民名：原名不请求；格式不对不发请求；规范化后保存并提示存成了什么 ----
const originalFetch = globalThis.fetch;
const requests = [];
let reply = { status: 200, body: { user: { username: 'TestName' }, token: 'new-token' } };
globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        text: async () => JSON.stringify(reply.body)
    };
};
try {
    let result = await saveUsername({ backendUrl: 'http://api', token: 'token-1', username: '旧名字', currentUsername: '旧名字' });
    assert.equal(result.ok, true);
    assert.equal(requests.length, 0, '原样提交不发请求');

    result = await saveUsername({ backendUrl: 'http://api', token: 'token-1', username: 'ＹＵＹＵＫＯ', currentUsername: 'YUYUKO' });
    assert.equal(result.ok, true);
    assert.equal(requests.length, 0, '规范化后相同也不发请求');

    result = await saveUsername({ backendUrl: 'http://api', token: 'token-1', username: '幽幽子♪', currentUsername: '旧名字' });
    assert.equal(result.ok, false);
    assert.match(result.message, /「♪」/);
    assert.equal(requests.length, 0, '格式不对不发请求');

    result = await saveUsername({ backendUrl: 'http://api', token: 'token-1', username: '   ', currentUsername: '旧名字' });
    assert.equal(result.ok, false);
    assert.equal(result.message, '住民名不能为空');
    assert.equal(requests.length, 0);

    result = await saveUsername({ backendUrl: 'http://api', token: 'token-1', username: 'ＴｅｓｔＮａｍｅ', currentUsername: 'OldName' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://api/users/me');
    assert.equal(requests[0].options.method, 'PATCH');
    assert.equal(requests[0].options.headers.Authorization, 'Bearer token-1');
    assert.deepEqual(JSON.parse(requests[0].options.body), { username: 'TestName' }, '提交规范化后的名字');
    assert.equal(result.message, '住民名已保存为「TestName」');
    assert.deepEqual(result.user, { username: 'TestName' });
    assert.equal(result.token, 'new-token');

    reply = { status: 200, body: { user: { username: 'SameName' }, token: 'token-2' } };
    result = await saveUsername({ backendUrl: 'http://api', token: 'token-2', username: 'SameName', currentUsername: 'Other' });
    assert.equal(result.ok, true);
    assert.equal(result.message, '住民名已更新');

    reply = { status: 409, body: { error: '住民名已被使用', field: 'username', code: 'username_exists' } };
    result = await saveUsername({ backendUrl: 'http://api', token: 'token-3', username: 'Taken', currentUsername: 'Other' });
    assert.equal(result.ok, false);
    assert.equal(result.message, '住民名已被使用');

    reply = { status: 200, body: {} };
    result = await saveUsername({ backendUrl: '', token: '', username: 'AnyName', currentUsername: 'Other' });
    assert.equal(result.ok, false);
    assert.equal(result.message, '未提供后端地址或通行凭证无效');
    assert.equal(requests.length, 3, '没有 backendUrl / token 时不发请求');
} finally {
    globalThis.fetch = originalFetch;
}

console.log(`name rules frontend tests passed: ${compared} backend/frontend comparisons, room name hints, saveUsername.`);
