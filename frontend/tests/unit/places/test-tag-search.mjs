// 标签搜索与标签结果（places/categoryMatch.js、filterChromeSheet 的搜索框、places/tagSaveTips.js、admin/adminTagsModel.js）：
// npm run test:place-filter
import assert from 'node:assert/strict';
import { findTagAlias, getMatchScore, matchTagNames, tagSearchView } from '../../../src/places/categoryMatch.js';
import { TAG_QUERY_FIELD, applyFilterSheetInput, filterChromeSheet } from '../../../src/places/filterChromeSheet.js';
import { tagSaveTip } from '../../../src/places/tagSaveTips.js';
import { TAG_STATUS_TABS, decisionsFor, previewText, tagSubtitle, tagTabTitle } from '../../../src/admin/adminTagsModel.js';

// 匹配分数：完全相同 < 前缀 < 包含 < 差一个字；不匹配为 Infinity
assert.equal(getMatchScore('火锅店', '火锅店'), 0);
assert.equal(getMatchScore('火锅店', '火锅'), 1);
assert.equal(getMatchScore('重庆火锅', '火锅'), 2);
assert.equal(getMatchScore('火锅店', '火锅点'), 4, 'one character off still matches');
assert.equal(getMatchScore('咖啡厅', '烧烤'), Number.POSITIVE_INFINITY);
assert.equal(getMatchScore('粤菜', ' 粤 菜 '), 0, 'whitespace is ignored');
assert.deepEqual(matchTagNames(['重庆火锅', '火锅店', '烧烤'], '火锅'), ['火锅店', '重庆火锅']);

// 已并入的旧词：按归一化后完全相同找，找不到为 null
const aliases = [{ name: '火锅', target: '火锅店' }, { name: '吉拉朵', target: '冰淇淋' }];
assert.deepEqual(findTagAlias(aliases, ' 火锅 '), { name: '火锅', target: '火锅店' });
assert.equal(findTagAlias(aliases, '火'), null);
assert.equal(findTagAlias(aliases, ''), null);

const categories = [
    { name: '快餐', is_common: true },
    { name: '烧烤', is_common: true },
    { name: '火锅店', is_common: false },
    { name: '冰淇淋', is_common: false },
    { name: '粉面', is_common: false }
];

// 不搜索：常用 + 已选；展开时全部
let view = tagSearchView({ categories, picked: ['粉面'] });
assert.deepEqual(view.shown, ['快餐', '烧烤', '粉面']);
assert.equal(view.searching, false);
assert.equal(view.othersCount, 3);
assert.deepEqual(tagSearchView({ categories, showAll: true }).shown, ['快餐', '烧烤', '火锅店', '冰淇淋', '粉面']);

// 搜索：已选的固定在前（不管匹不匹配），后面是匹配的标签（含不常用的）
view = tagSearchView({ categories, picked: ['快餐'], query: '火锅', aliases });
assert.deepEqual(view.shown, ['快餐', '火锅店']);
assert.equal(view.searching, true);
assert.equal(view.matchCount, 1);
assert.deepEqual(view.alias, { name: '火锅', target: '火锅店' }, 'an exact old word shows where it went');

// 旧词的目标不在目录里时不提示；没有匹配时 matchCount 为 0
assert.equal(tagSearchView({ categories, query: '火锅', aliases: [{ name: '火锅', target: '不存在' }] }).alias, null);
view = tagSearchView({ categories, query: '咖啡' });
assert.equal(view.matchCount, 0);
assert.deepEqual(view.shown, []);

// iOS 原生筛选面板：标签上方是单行搜索框（style "input"，field.singleLine），值只作初始值
let sheet = filterChromeSheet({ filter: { tags: ['快餐'] }, categories, tagQuery: '火锅', aliases });
const search = sheet.sections.find((section) => section.id === 'tagSearch');
assert.equal(search.style, 'input');
assert.equal(search.field.id, TAG_QUERY_FIELD);
assert.equal(search.field.value, '火锅');
assert.equal(search.field.singleLine, true);
assert.ok(search.field.maxLength <= 16);
const tagSection = sheet.sections.find((section) => section.id === 'tags');
assert.deepEqual(tagSection.rows.filter((row) => row.tone !== 'link').map((row) => row.id), ['tag:快餐', 'tag:火锅店']);
assert.ok(!tagSection.rows.some((row) => row.id === 'tags:more'), 'no expand link while searching');
assert.ok(sheet.sections.length <= 8, 'native sheets take at most 8 sections');

// 旧词：无边框链接，点了选目标标签；目标已经显示在列表里时不重复
sheet = filterChromeSheet({ filter: {}, categories, tagQuery: '吉拉朵', aliases });
const aliasRow = sheet.sections.find((section) => section.id === 'tags').rows.find((row) => row.tone === 'link');
assert.equal(aliasRow.id, 'tag:冰淇淋');

// 搜不到：没有标签行，脚注说明
sheet = filterChromeSheet({ filter: {}, categories, tagQuery: '咖啡' });
const empty = sheet.sections.find((section) => section.id === 'tags');
assert.equal(empty.rows.length, 0);
assert.ok(empty.footer && empty.footer !== sheet.sections.find((section) => section.id === 'tags').title);

// 没有目录（还在加载）时不出搜索框
assert.ok(!filterChromeSheet({ filter: {}, categories: [] }).sections.some((section) => section.id === 'tagSearch'));

// 搜索框的输入事件：只认这个输入框，截断到 16 个字符
assert.equal(applyFilterSheetInput(TAG_QUERY_FIELD, '烧烤'), '烧烤');
assert.equal(applyFilterSheetInput(TAG_QUERY_FIELD, 'x'.repeat(40)).length, 16);
assert.equal(applyFilterSheetInput('description', '烧烤'), null);

// 保存地点后的标签结果：没有特殊词时为空；几种结果合成一条提示
assert.equal(tagSaveTip({ id: 1, name: '店' }), '');
assert.equal(tagSaveTip(null), '');
const tip = tagSaveTip({ tag_pending: ['新词'], tag_terms: ['蹄花', '锅贴'], tag_blocked: ['网吧'], tag_overflow: ['多余'] });
for (const word of ['新词', '蹄花', '锅贴', '网吧', '多余']) assert.ok(tip.includes(word), `tip mentions ${word}`);
assert.ok(tagSaveTip({ tag_pending: [3, '', '新词'] }).includes('新词'), 'non-string entries are ignored');

// 管理页：五个状态分栏；每种状态能做的决定；系统标签什么都不能做
assert.deepEqual(TAG_STATUS_TABS, ['pending', 'public', 'search', 'merged', 'blocked']);
assert.ok(tagTabTitle('pending', { pending: 3 }).includes('3'));
assert.deepEqual(decisionsFor({ status: 'pending' }).map((item) => item.status), ['public', 'search', 'blocked']);
assert.deepEqual(decisionsFor({ status: 'public' }).map((item) => item.status), ['search', 'blocked']);
assert.deepEqual(decisionsFor({ status: 'merged' }).map((item) => item.status), ['public']);
assert.deepEqual(decisionsFor({ status: 'blocked' }).map((item) => item.status), ['public', 'search']);
assert.deepEqual(decisionsFor({ status: 'public', system: true }), []);
assert.ok(decisionsFor({ status: 'public' }).find((item) => item.status === 'blocked').destructive);

// 副标题与预览文字带上数量
assert.ok(tagSubtitle({ status: 'public', count: 12, samples: [{ name: '甲店' }], axes: null }).includes('12'));
assert.ok(tagSubtitle({ status: 'merged', merge_target: { name: '火锅店' }, keep_as_term: true }).includes('火锅店'));
const text = previewText({ name: '蹄花' }, { status: 'search' }, { affected_places: 4, axes_changed_places: 1, profile_reextract_places: 3, overflow_places: 2 });
for (const value of ['蹄花', '4', '1', '3', '2']) assert.ok(text.includes(value), `preview mentions ${value}`);

console.log('tag search tests passed');
