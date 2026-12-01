// 住民名和小伙伴名字的格式规则。和后端 backend/modules/accounts/services/nameRules.js 是同一套，改动两边一起改；
// tests/unit/auth/test-name-rules.mjs 用同一份用例表核对两边（规则说明见后端 modules/accounts/doc/README.md#住民名）。
// 前端只为及时提示，以后端为准。只检查新起或改过的名字，已有的名字原样保留。

export const USERNAME_MAX_LENGTH = 64;
export const COMPANION_NAME_MAX_LENGTH = 12;
// 超过这个长度的原始输入不做 NFKC，直接按太长处理
const RAW_INPUT_LIMIT = 512;

// 汉字、平假名、片假名、韩文、注音、拉丁字母（不收希腊和西里尔字母：和拉丁字母长得一样）
const LETTER = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}\p{Script_Extensions=Latin}]$/u;
const LETTER_CATEGORY = /^\p{L}$/u;
const DIGIT = /^[0-9〇]$/u;
const PUNCTUATION = new Set([' ', '_', '-', '.', '·', '(', ')', '~', "'"]);
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const DISPLAYABLE = /^[\p{L}\p{N}\p{P}\p{S}]$/u;
const PRIVATE_USE = /^\p{Co}$/u;
const VARIANTS = new Map([['・', '·'], ['〜', '~'], ['‘', "'"], ['’', "'"]]);

/** 规范化但不校验：去首尾空白、NFKC、统一变体、连续空格合成一个 */
export function canonicalName(raw) {
    if (typeof raw !== 'string' || raw.length > RAW_INPUT_LIMIT) return '';
    let value = raw.trim().normalize('NFKC');
    value = Array.from(value, (char) => VARIANTS.get(char) || char).join('');
    return value.replace(/ {2,}/g, ' ').trim();
}

function isAllowedChar(char) {
    if (IGNORABLE.test(char)) return false;
    if (PUNCTUATION.has(char) || DIGIT.test(char)) return true;
    return LETTER_CATEGORY.test(char) && LETTER.test(char);
}

function isLetterOrDigit(char) {
    return DIGIT.test(char) || (LETTER_CATEGORY.test(char) && LETTER.test(char) && !IGNORABLE.test(char));
}

/**
 * 返回 { ok: true, value } 或 { ok: false, reason: 'empty' | 'too_long' | 'bad_char' | 'invisible' | 'no_letter', char? }。
 * value 是要提交和保存的规范化结果。
 */
export function normalizeName(raw, { maxLength = USERNAME_MAX_LENGTH } = {}) {
    if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'empty' };
    if (raw.length > RAW_INPUT_LIMIT) return { ok: false, reason: 'too_long' };
    const value = canonicalName(raw);
    if (!value) return { ok: false, reason: 'empty' };
    const chars = Array.from(value);
    const bad = chars.find((char) => !isAllowedChar(char));
    if (bad !== undefined) {
        return DISPLAYABLE.test(bad) && !PRIVATE_USE.test(bad) && !IGNORABLE.test(bad)
            ? { ok: false, reason: 'bad_char', char: bad }
            : { ok: false, reason: 'invisible' };
    }
    if (chars.length > maxLength) return { ok: false, reason: 'too_long' };
    if (!chars.some(isLetterOrDigit)) return { ok: false, reason: 'no_letter' };
    return { ok: true, value };
}

// reason → 文案键的最后一段（auth:username.* 与 companion:naming.errors.* 用同样的键）
const PROBLEM_KEYS = Object.freeze({
    empty: 'empty', too_long: 'tooLong', bad_char: 'badChar', invisible: 'invisible', no_letter: 'noLetter'
});

/** 不合格时给出 { key, values }（key 是上面的文案键），合格时 null */
export function nameProblemKey(problem, maxLength = USERNAME_MAX_LENGTH) {
    if (!problem || problem.ok) return null;
    return { key: PROBLEM_KEYS[problem.reason] || 'invalid', values: { char: problem.char || '', max: maxLength } };
}
