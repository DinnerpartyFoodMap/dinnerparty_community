// 文案检查：npm run test:i18n
// 1. 代码里的 t('命名空间:键') / tx(...) 必须在 zh-CN 文案里存在，文案用到的插值参数都要传；
// 2. 代码里不应再出现硬编码中文（console 输出和下面登记的数据值除外）；
// 3. 其他语言的键和插值参数必须与 zh-CN 一致，缺键、多键都算失败（规则见 src/i18n/doc/README.md「改文案的规则」）；
// 4. 日文里不应残留简体字（LITERAL_CHINESE 登记的是要照原样输入或点击的中文）；
// 5. 语言匹配、语言名称，以及兴趣标签的分隔符拼接后能原样拆回。
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parse } from '@babel/parser';
import { LANGUAGE_NAMES, SUPPORTED_LANGUAGES, matchLanguage } from '../../../src/i18n/index.js';
import { parseCommunityTags } from '../../../src/profile/communityViewModel.js';

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SRC = join(ROOT, 'src');
const LOCALES = join(SRC, 'i18n', 'locales');
const BASE_LANGUAGE = 'zh-CN';
const HAN = /[㐀-鿿]/;

// 这些中文是数据而不是界面文案：提交给后端或与后端、高德约定的取值，按原样保留
const DATA_STRINGS = {
    "src/admin/AdminDashboard.jsx": ['用户管理', '操作日志', '标记点管理', '场馆', '标签管理', '评论管理', 'QQ白名单管理', '公告发布', '普通用户管理', '皮肤兑换码', '住民反馈'],
    // 后端未登录报错的匹配词
    'src/admin/AdminComments.jsx': ['未登录'],
    // iOS 原生底图坐标校准：交给苹果地点搜索的地标名称（搜索词，不是界面文案）
    'src/map/nativeMapFrames.js': ['天安门', '东方明珠广播电视塔', '国际金融中心二期', '香港会议展览中心', '大三巴牌坊', '澳门旅游塔', '台北101', '台北车站'],
    'src/admin/AdminGeneralUsers.jsx': ['未登录'],
    'src/admin/AdminPlaces.jsx': ['未登录'],
    'src/admin/AdminUsers.jsx': ['未登录'],
    // 首图风格、分享平台与文风的取值（会提交给日记 AI）
    'src/journey/cover.js': ['主站', '奶油', '薄荷', '夜色'],
    'src/journey/JourneyShare.jsx': ['小红书', '朋友圈', '手账', '日记', '自然', '活泼', '简洁', '文艺', '主站', '奶油', '薄荷', '夜色'],
    // 未选店站点的占位名，存在草稿数据里
    'src/journey/JourneyStopCard.jsx': ['待选店'],
    'src/journey/reviewUtils.js': ['待选店'],
    // 高德接口参数与 POI 分类
    "src/discovery/alongRoute.js": ['全国'],
    'src/journey/maps.jsx': ['全国'],
    'src/map/utils.js': ['中餐厅', '外国餐厅'],
    // 分类名（“避雷”标签：没人评价的地点按它显示避雷图标，添加地点时据此预选评价）
    "src/places/rating.js": ['避雷', '待探索'],
    "src/places/placeFilter.js": ['连锁店']
};

// 日文文案里照原样保留的中文：QQ 群名、QQ 机器人的昵称和指令、QQ 群官网与 ESA 控制台上的按钮名、双语写的语言入口
const LITERAL_CHINESE = ['东方project饭联2群', '超级饭桶', '/绑定', '一键加群', '刷新缓存', '忽略参数', '语言'];

// JIS 汉字表（Shift_JIS 双字节区）：不在表里的汉字不是日文用字，多半是漏译的简体字
const JIS_KANJI = (() => {
    const decoder = new TextDecoder('shift_jis');
    const chars = new Set();
    for (let lead = 0x81; lead <= 0xfc; lead++) {
        if (lead > 0x9f && lead < 0xe0) continue;
        for (let trail = 0x40; trail <= 0xfc; trail++) {
            const char = decoder.decode(new Uint8Array([lead, trail]));
            if (char.length === 1) chars.add(char);
        }
    }
    return chars;
})();

function flatten(object, prefix, out) {
    for (const [key, value] of Object.entries(object)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (value && typeof value === 'object') flatten(value, path, out);
        else out.set(path, value);
    }
    return out;
}

function loadLanguage(language) {
    const dir = join(LOCALES, language);
    const messages = new Map();
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
        const ns = file.replace(/\.json$/, '');
        for (const [key, value] of flatten(JSON.parse(readFileSync(join(dir, file), 'utf8')), '', new Map())) {
            messages.set(`${ns}:${key}`, value);
        }
    }
    return messages;
}

function listSources(dir) {
    const files = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            if (path !== join(SRC, 'i18n')) files.push(...listSources(path));
        } else if (/\.(jsx?|mjs)$/.test(entry.name)) files.push(path);
    }
    return files;
}

const placeholders = (message) => [...String(message).matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1].split('.')[0]);

const base = loadLanguage(BASE_LANGUAGE);
const usedKeys = new Set();
const errors = [];
let callSites = 0;

for (const abs of listSources(SRC)) {
    const file = relative(ROOT, abs).split(sep).join('/');
    const code = readFileSync(abs, 'utf8');
    const ast = parse(code, { sourceType: 'module', plugins: ['jsx'] });
    const translators = new Set();
    for (const node of ast.program.body) {
        if (node.type === 'ImportDeclaration' && /\/i18n\/index\.js$/.test(node.source.value)) {
            for (const spec of node.specifiers) {
                if (spec.type === 'ImportSpecifier' && ['t', 'tx'].includes(spec.imported.name)) translators.add(spec.local.name);
            }
        }
    }
    const allowed = new Set(DATA_STRINGS[file] || []);
    const report = (node, text) => {
        if (allowed.has(text)) return;
        errors.push(`${file}:${node.loc.start.line} 硬编码中文：${JSON.stringify(text.trim().slice(0, 60))}`);
    };

    (function walk(node, inConsole) {
        if (!node || typeof node.type !== 'string') return;
        if (node.type === 'CallExpression') {
            const callee = node.callee;
            if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'console') {
                inConsole = true;
            } else if (callee.type === 'Identifier' && translators.has(callee.name)) {
                callSites++;
                const [keyArg, valuesArg] = node.arguments;
                if (!keyArg || keyArg.type !== 'StringLiteral') {
                    errors.push(`${file}:${node.loc.start.line} ${callee.name}() 的键必须是字符串字面量，检查才能覆盖`);
                } else if (!base.has(keyArg.value)) {
                    errors.push(`${file}:${node.loc.start.line} 缺少文案：${keyArg.value}`);
                } else {
                    usedKeys.add(keyArg.value);
                    if (!valuesArg || valuesArg.type === 'ObjectExpression') {
                        const given = new Set((valuesArg?.properties || []).map((p) => p.key?.name ?? p.key?.value));
                        for (const name of placeholders(base.get(keyArg.value))) {
                            if (!given.has(name)) errors.push(`${file}:${node.loc.start.line} ${keyArg.value} 缺少插值参数 ${name}`);
                        }
                    }
                }
            }
        }
        if (!inConsole) {
            if (node.type === 'StringLiteral' && HAN.test(node.value)) report(node, node.value);
            else if (node.type === 'TemplateElement' && HAN.test(node.value.cooked)) report(node, node.value.cooked);
            else if (node.type === 'JSXText' && HAN.test(node.value)) report(node, node.value);
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') continue;
            const value = node[key];
            if (Array.isArray(value)) value.forEach((child) => walk(child, inConsole));
            else if (value && typeof value.type === 'string') walk(value, inConsole);
        }
    })(ast.program, false);
}

const unused = [...base.keys()].filter((key) => !usedKeys.has(key));
if (unused.length) console.log(`提示：${unused.length} 条文案没有被代码引用：${unused.slice(0, 10).join('、')}${unused.length > 10 ? ' …' : ''}`);

for (const language of readdirSync(LOCALES).filter((name) => name !== BASE_LANGUAGE)) {
    const messages = loadLanguage(language);
    const missing = [...base.keys()].filter((key) => !messages.has(key));
    for (const key of missing) errors.push(`${language} 缺少文案：${key}`);
    for (const [key, message] of messages) {
        if (!base.has(key)) { errors.push(`${language} 多出文案：${key}`); continue; }
        const expected = [...new Set(placeholders(base.get(key)))].sort().join(', ');
        const actual = [...new Set(placeholders(message))].sort().join(', ');
        if (expected !== actual) errors.push(`${language} ${key} 的插值参数不一致：应为 [${expected}]，实际 [${actual}]`);
        if (language === 'ja') {
            const text = LITERAL_CHINESE.reduce((rest, literal) => rest.replaceAll(literal, ''), String(message));
            const foreign = [...text].filter((char) => HAN.test(char) && !JIS_KANJI.has(char));
            if (foreign.length) errors.push(`ja ${key} 里有日文不用的汉字：${foreign.join('')}`);
        }
    }
    // 兴趣标签：输入框里用文案中的分隔符拼接，保存时再拆开
    assert.deepEqual(parseCommunityTags(['拉面', '咖啡'].join(messages.get('journey:community.tagSeparator'))), ['拉面', '咖啡'], `${language} 的兴趣标签分隔符拆不回来`);
}
assert.deepEqual(parseCommunityTags('ラーメン、カフェ，寿司,餃子'), ['ラーメン', 'カフェ', '寿司', '餃子']);

assert.deepEqual([...SUPPORTED_LANGUAGES].sort(), readdirSync(LOCALES).sort(), '每个语言目录都要在 i18n/index.js 注册');
for (const language of SUPPORTED_LANGUAGES) assert.ok(LANGUAGE_NAMES[language], `LANGUAGE_NAMES 缺少 ${language}`);
assert.equal(matchLanguage(['ja-JP', 'zh-CN']), 'ja');
assert.equal(matchLanguage(['zh-CN', 'ja']), 'zh-CN');
assert.equal(matchLanguage(['zh-TW']), 'zh-CN');
assert.equal(matchLanguage(['en-US']), 'zh-CN');
assert.equal(matchLanguage(['zh-CN', 'ja-JP']), 'zh-CN', '保存的选择排在浏览器语言前面');

if (errors.length) {
    console.error(errors.join('\n'));
    console.error(`i18n check failed: ${errors.length} problem(s)`);
    process.exit(1);
}
console.log(`i18n tests passed (${base.size} keys, ${callSites} call sites)`);
