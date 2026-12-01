'use strict';

// 住民名 / 小伙伴名字的格式规则（modules/accounts/services/nameRules.js）。
// 用例表 name_rules_cases.json 和前端 tests/unit/auth/test-name-rules.mjs 共用，
// 两边对同一份输入必须给出完全相同的结果。纯函数，不需要数据库和网络。
const assert = require('assert/strict');
const path = require('path');
const {
    USERNAME_MAX_LENGTH, RAW_INPUT_LIMIT, canonicalName, nameKey, normalizeName, nameProblemMessage
} = require('../../modules/accounts/services/nameRules');

const cases = require('./name_rules_cases.json');

assert.equal(USERNAME_MAX_LENGTH, 64);
assert.equal(RAW_INPUT_LIMIT, 512);

for (const { input, maxLength, expect } of cases) {
    const actual = maxLength === undefined ? normalizeName(input) : normalizeName(input, { maxLength });
    assert.deepEqual(actual, expect, `用例 ${JSON.stringify(input)}（maxLength ${maxLength ?? 64}）`);
}

// 规范化：去首尾空白 → NFKC → 统一变体 → 连续空格合成一个
assert.equal(canonicalName('  ＹＵＹＵＫＯ  '), 'YUYUKO');
assert.equal(canonicalName('灵梦・博丽'), '灵梦·博丽');
assert.equal(canonicalName('A〜B'), 'A~B');
assert.equal(canonicalName('‘quote’'), "'quote'");
assert.equal(canonicalName('a   b'), 'a b');
assert.equal(canonicalName('　全角　空格　'), '全角 空格');
assert.equal(canonicalName(null), '');
assert.equal(canonicalName({}), '');
assert.equal(canonicalName('x'.repeat(RAW_INPUT_LIMIT + 1)), '', '超过原始输入上限不做 NFKC');

// 查重键：规范化后再小写，全角 / 半角、大小写算同一个名字
assert.equal(nameKey('ＹＵＹＵＫＯ'), 'yuyuko');
assert.equal(nameKey(' yuyuko '), 'yuyuko');
assert.equal(nameKey('Yuyuko'), 'yuyuko');
assert.equal(nameKey('灵梦・博丽'), nameKey('灵梦·博丽'));
assert.equal(nameKey('x'.repeat(RAW_INPUT_LIMIT + 1)), '');

// 长度按规范化之后的码点计
assert.deepEqual(normalizeName('汉'.repeat(64)), { ok: true, value: '汉'.repeat(64) });
assert.deepEqual(normalizeName('汉'.repeat(65)), { ok: false, reason: 'too_long' });
assert.deepEqual(normalizeName('㍿'.repeat(17)), { ok: false, reason: 'too_long' }, '17 个 ㍿ 展开成 68 个字');
assert.deepEqual(normalizeName('x'.repeat(600)), { ok: false, reason: 'too_long' });
assert.deepEqual(normalizeName('x'.repeat(512)), { ok: false, reason: 'too_long' }, '512 个码元没有超过原始上限，但超过 64 字');
assert.deepEqual(normalizeName('x'.repeat(513)), { ok: false, reason: 'too_long' });
assert.deepEqual(normalizeName('😀'.repeat(300)), { ok: false, reason: 'too_long' }, '原始输入按 UTF-16 码元计');
assert.deepEqual(normalizeName('𠮷'.repeat(64)), { ok: true, value: '𠮷'.repeat(64) }, '补充平面的汉字算一个码点');
assert.deepEqual(normalizeName('𠮷'.repeat(65)), { ok: false, reason: 'too_long' });
assert.deepEqual(normalizeName('汤'.repeat(12), { maxLength: 12 }), { ok: true, value: '汤'.repeat(12) });
assert.deepEqual(normalizeName('汤'.repeat(13), { maxLength: 12 }), { ok: false, reason: 'too_long' });

// 先报第一个不能用的字符；看不见的字符只给 invisible
assert.deepEqual(normalizeName('幽幽子♪😀'), { ok: false, reason: 'bad_char', char: '♪' });
assert.deepEqual(normalizeName('a\u200b♪'), { ok: false, reason: 'invisible' });
assert.deepEqual(normalizeName('\uD800x'), { ok: false, reason: 'invisible' }, '孤立代理项无法显示');

// 错误文案：住民名 / 名字两种标签
const allowed = "汉字、假名、韩文、字母、数字、空格和 _ - . · ( ) ~ '";
assert.equal(nameProblemMessage({ reason: 'empty' }), '请输入住民名');
assert.equal(nameProblemMessage({ ok: false, reason: 'too_long' }), '住民名不能超过 64 个字');
assert.equal(nameProblemMessage({ ok: false, reason: 'bad_char', char: '♪' }), `住民名不能使用「♪」，只能用${allowed}`);
assert.equal(nameProblemMessage({ ok: false, reason: 'invisible' }), '住民名里有看不见或无法显示的字符，请删掉后再试');
assert.equal(nameProblemMessage({ ok: false, reason: 'no_letter' }), '住民名至少要有一个文字或数字');
assert.equal(nameProblemMessage({ ok: false, reason: 'other' }), '住民名格式不对');
assert.equal(nameProblemMessage({ ok: false, reason: 'too_long' }, { label: '名字', maxLength: 12 }), '名字不能超过 12 个字');
assert.equal(nameProblemMessage({ ok: false, reason: 'bad_char', char: '🍜' }, { label: '名字', maxLength: 12 }),
    `名字不能使用「🍜」，只能用${allowed}`);

console.log(`name rules tests passed: ${cases.length} shared cases, boundaries, canonicalName/nameKey, messages.`);
