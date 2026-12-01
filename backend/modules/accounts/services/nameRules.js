// 住民名和小伙伴名字的格式规则（见 ../doc/README.md#住民名）。
// 前端 frontend/src/auth/nameRules.js 是同一套规则，改动两边一起改；
// tests/accounts/test_name_rules.js 和前端 tests/unit/auth/test-name-rules.mjs 用同一份用例表核对。
// 只在新注册、改名、新起或改小伙伴名字时检查，已有的名字原样保留。

const USERNAME_MAX_LENGTH = 64;
// 小伙伴名字的上限见 rooms/services/roomNames.js 的 NAME_MAX
// 超过这个长度的原始输入不做 NFKC，直接按太长处理（防止超长文本拖慢服务）
const RAW_INPUT_LIMIT = 512;

// 允许的字母：汉字、平假名、片假名、韩文、注音、拉丁字母（按 Script_Extensions，ー、々 也算）。
// 不收希腊和西里尔字母：它们和拉丁字母长得几乎一样，能拿来冒充别人。
const LETTER = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}\p{Script_Extensions=Latin}]$/u;
const LETTER_CATEGORY = /^\p{L}$/u;
const DIGIT = /^[0-9〇]$/u;
const PUNCTUATION = new Set([' ', '_', '-', '.', '·', '(', ')', '~', "'"]);
// 韩文填充字等看不见的字符，NFKC 后仍属于字母类，单独排除
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
// 能在提示里原样显示的字符（其余按“看不见或无法显示”提示）
const DISPLAYABLE = /^[\p{L}\p{N}\p{P}\p{S}]$/u;
const PRIVATE_USE = /^\p{Co}$/u;

// NFKC 之后再统一几个输入法常给出的变体：片假名中点 → 间隔号，波浪线 → ~，弯撇号 → '
const VARIANTS = new Map([['・', '·'], ['〜', '~'], ['‘', "'"], ['’', "'"]]);

/** 规范化但不校验：去首尾空白、NFKC、统一变体、连续空格合成一个。登录回退和查重也用它 */
function canonicalName(raw) {
    if (typeof raw !== 'string' || raw.length > RAW_INPUT_LIMIT) return '';
    let value = raw.trim().normalize('NFKC');
    value = Array.from(value, (char) => VARIANTS.get(char) || char).join('');
    return value.replace(/ {2,}/g, ' ').trim();
}

/** 查重用的键：规范化后再转小写，ＹＵＹＵＫＯ、YUYUKO、yuyuko 算同一个名字 */
function nameKey(raw) {
    return canonicalName(raw).toLowerCase();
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
 * 校验并规范化一个名字。返回 { ok: true, value } 或
 * { ok: false, reason: 'empty' | 'too_long' | 'bad_char' | 'invisible' | 'no_letter', char? }。
 * bad_char 带上第一个不能用的字符（能显示的才带）。
 */
function normalizeName(raw, { maxLength = USERNAME_MAX_LENGTH } = {}) {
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

const ALLOWED_TEXT = "汉字、假名、韩文、字母、数字、空格和 _ - . · ( ) ~ '";

/** 后端错误文案（data.error 只有中文）。label：住民名 / 名字 */
function nameProblemMessage(problem, { label = '住民名', maxLength = USERNAME_MAX_LENGTH } = {}) {
    switch (problem?.reason) {
    case 'empty': return `请输入${label}`;
    case 'too_long': return `${label}不能超过 ${maxLength} 个字`;
    case 'bad_char': return `${label}不能使用「${problem.char}」，只能用${ALLOWED_TEXT}`;
    case 'invisible': return `${label}里有看不见或无法显示的字符，请删掉后再试`;
    case 'no_letter': return `${label}至少要有一个文字或数字`;
    default: return `${label}格式不对`;
    }
}

/** 找一个规范化后和 name 相同（不分大小写、全半角）的住民，exceptUserId 是自己 */
function findUsernameConflict(database, name, exceptUserId = null) {
    const key = nameKey(name);
    if (!key) return null;
    for (const row of database.prepare('SELECT id, username FROM User WHERE username IS NOT NULL').iterate()) {
        if (String(row.id) !== String(exceptUserId) && nameKey(row.username) === key) return row;
    }
    return null;
}

module.exports = {
    USERNAME_MAX_LENGTH,
    RAW_INPUT_LIMIT,
    canonicalName,
    nameKey,
    normalizeName,
    nameProblemMessage,
    findUsernameConflict
};
