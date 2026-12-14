// 功能第一次打开时的说明（map/featureIntro.js）、原生筛选面板的说明段与文案：
// node --import ./scripts/support/json-modules.mjs --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/unit/map/test-feature-intro.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { filterChromeSheet } from '../../../src/places/filterChromeSheet.js';
import { DEFAULT_PLACE_FILTER, EMPTY_PLACE_FILTER } from '../../../src/places/placeFilter.js';
import { sanitizeSheet } from '../../../src/platform/nativeMapChrome.js';
import { materialIcon, sfSymbol } from '../../../src/platform/iconRegistry.js';

const KEY = 'foodmap.featureIntro';
const INTRO_PATH = new URL('../../../src/map/featureIntro.js', import.meta.url);
let importCount = 0;
/** 每个用例用新的模块实例，避免模块级的“本次会话已看”集合互相影响。 */
const freshIntro = () => import(`${INTRO_PATH.href}?case=${++importCount}`);

const zhMap = JSON.parse(readFileSync(new URL('../../../src/i18n/locales/zh-CN/map.json', import.meta.url), 'utf8'));
const jaMap = JSON.parse(readFileSync(new URL('../../../src/i18n/locales/ja/map.json', import.meta.url), 'utf8'));
const zhText = zhMap.featureIntro;
const jaText = jaMap.featureIntro;

function memoryStorage(initial = {}) {
    const data = new Map(Object.entries(initial));
    let setCalls = 0;
    return {
        getItem(key) { return data.has(key) ? data.get(key) : null; },
        setItem(key, value) { setCalls += 1; data.set(key, String(value)); },
        get setCalls() { return setCalls; },
        get value() { return data.get(KEY); }
    };
}

function withGlobalStorage(descriptor, fn) {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', descriptor);
    return Promise.resolve().then(fn).finally(() => {
        if (original) Object.defineProperty(globalThis, 'localStorage', original);
        else delete globalThis.localStorage;
    });
}

// ---- 文案（zh-CN 原文；ja 对应日文；两种语言都没有顺路吃）----
assert.equal(zhText.filter, '可以按地区、标签和人均筛选地图上的店。搜索时说「人均 50 以内的烧烤」，也会自动筛好。');
assert.equal(zhText.listView, '附近的店按评价排好，可以按距离筛选；点一家回到地图打开店卡。');
for (const [language, copy] of [['zh-CN', zhText], ['ja', jaText]]) {
    assert.ok(!!copy && typeof copy === 'object', `${language} featureIntro exists`);
    assert.deepEqual(Object.keys(copy).sort(), ['filter', 'listView'], `${language} has only filter and listView`);
    assert.equal(Object.hasOwn(copy, 'alongRoute'), false, `${language} has no alongRoute intro`);
    for (const id of ['filter', 'listView']) {
        assert.equal(typeof copy[id], 'string', `${language}.${id} is text`);
        assert.ok(copy[id].length > 0, `${language}.${id} is not empty`);
        assert.ok(copy[id].length <= 200, `${language}.${id} fits the 200-char note row limit`);
        assert.doesNotMatch(copy[id], /\{\{|\}\}/, `${language}.${id} has no interpolation left`);
    }
}
assert.notEqual(jaText.filter, zhText.filter);
assert.notEqual(jaText.listView, zhText.listView);
assert.match(jaText.filter, /[\u3040-\u30ff]/, 'ja filter is written in Japanese');
assert.match(jaText.listView, /[\u3040-\u30ff]/, 'ja listView is written in Japanese');

// ---- peek：只读，不写 storage，不记为看过；未知 id 与 alongRoute 为 null ----
{
    const { FEATURE_INTRO_KEY, peekFeatureIntro, takeFeatureIntro } = await freshIntro();
    assert.equal(FEATURE_INTRO_KEY, KEY);
    const storage = memoryStorage();
    assert.equal(peekFeatureIntro('filter', storage), zhText.filter);
    assert.equal(peekFeatureIntro('listView', storage), zhText.listView);
    assert.equal(peekFeatureIntro('filter', storage), zhText.filter, 'peek can be called repeatedly');
    assert.equal(storage.value, undefined, 'peek does not write storage');
    assert.equal(storage.setCalls, 0, 'peek does not call setItem');
    for (const id of ['alongRoute', 'unknown', '', null, undefined]) {
        assert.equal(peekFeatureIntro(id, storage), null, `peek(${String(id)}) is null`);
        assert.equal(takeFeatureIntro(id, storage), null, `take(${String(id)}) is null`);
    }
    assert.equal(storage.setCalls, 0, 'unknown ids do not write storage');

    // 首次 take：返回文字并记入本次会话与 storage
    assert.equal(takeFeatureIntro('filter', storage), zhText.filter);
    assert.deepEqual(JSON.parse(storage.value), ['filter']);
    assert.equal(peekFeatureIntro('filter', storage), null);
    assert.equal(takeFeatureIntro('filter', storage), null, 'second take returns null');
    assert.deepEqual(JSON.parse(storage.value), ['filter'], 'repeat take does not duplicate the id');

    assert.equal(takeFeatureIntro('listView', storage), zhText.listView);
    assert.deepEqual(JSON.parse(storage.value).sort(), ['filter', 'listView']);
    assert.equal(takeFeatureIntro('listView', storage), null);
}

// ---- 已看过的老用户：storage 里已有的 id 不再显示，也不重写 storage ----
{
    const { peekFeatureIntro, takeFeatureIntro } = await freshIntro();
    const storage = memoryStorage({ [KEY]: JSON.stringify(['listView']) });
    assert.equal(peekFeatureIntro('listView', storage), null);
    assert.equal(takeFeatureIntro('listView', storage), null);
    assert.equal(storage.setCalls, 0, 'already remembered id does not rewrite storage');
    assert.equal(peekFeatureIntro('filter', storage), zhText.filter, 'other features still show once');
    assert.equal(takeFeatureIntro('filter', storage), zhText.filter);
    assert.deepEqual(JSON.parse(storage.value).sort(), ['filter', 'listView'], 'existing record is preserved');
    assert.equal(takeFeatureIntro('filter', storage), null);
}

// ---- 边界：storage 里是损坏 / 非数组的内容时当作没看过；take 写入合法的数组 ----
for (const bad of ['{broken', '"filter"', '{"filter": true}', 'null', '42', '']) {
    const { peekFeatureIntro, takeFeatureIntro } = await freshIntro();
    const storage = memoryStorage({ [KEY]: bad });
    assert.equal(peekFeatureIntro('filter', storage), zhText.filter, `peek treats ${JSON.stringify(bad)} as unseen`);
    assert.equal(storage.value, bad, 'peek leaves malformed storage untouched');
    assert.equal(takeFeatureIntro('filter', storage), zhText.filter, `take shows for ${JSON.stringify(bad)}`);
    assert.deepEqual(JSON.parse(storage.value), ['filter'], `take repairs ${JSON.stringify(bad)}`);
    assert.equal(peekFeatureIntro('filter', storage), null);
    assert.equal(takeFeatureIntro('filter', storage), null);
}

// ---- 错误：storage 读写抛异常时仍显示，并在同一会话内只显示一次 ----
{
    const { peekFeatureIntro, takeFeatureIntro } = await freshIntro();
    const blocked = {
        getItem() { throw new Error('storage blocked'); },
        setItem() { throw new Error('storage blocked'); }
    };
    assert.equal(peekFeatureIntro('filter', blocked), zhText.filter);
    assert.equal(peekFeatureIntro('filter', blocked), zhText.filter);
    assert.doesNotThrow(() => assert.equal(takeFeatureIntro('filter', blocked), zhText.filter));
    assert.equal(peekFeatureIntro('filter', blocked), null, 'not repeated in this session after take');
    assert.equal(takeFeatureIntro('filter', blocked), null);
    assert.equal(takeFeatureIntro('listView', blocked), zhText.listView, 'other feature still shows once');
    assert.equal(takeFeatureIntro('listView', blocked), null);
    // 同一会话换了可用的 storage 也不再重复
    const working = memoryStorage();
    assert.equal(peekFeatureIntro('filter', working), null);
    assert.equal(takeFeatureIntro('filter', working), null);
    assert.equal(working.value, undefined);
    // 只有 setItem 抛异常：仍然返回文字，且本次会话不重复
    const { peekFeatureIntro: peek2, takeFeatureIntro: take2 } = await freshIntro();
    const writeBlocked = { getItem: () => null, setItem() { throw new Error('quota'); } };
    assert.equal(take2('filter', writeBlocked), zhText.filter);
    assert.equal(take2('filter', writeBlocked), null);
    assert.equal(peek2('filter', writeBlocked), null);
    // 只有 getItem 抛异常（setItem 正常）：说明照样显示，并写进 storage
    const { peekFeatureIntro: peek3, takeFeatureIntro: take3 } = await freshIntro();
    const data = new Map();
    const readBlocked = { getItem() { throw new Error('blocked'); }, setItem: (key, value) => data.set(key, String(value)) };
    assert.equal(take3('filter', readBlocked), zhText.filter);
    assert.deepEqual(JSON.parse(data.get(KEY)), ['filter']);
    assert.equal(peek3('filter', readBlocked), null);
}

// ---- storage 参数省略（或为 null）时使用 globalThis.localStorage ----
await withGlobalStorage({ configurable: true, value: memoryStorage() }, async () => {
    const { peekFeatureIntro, takeFeatureIntro } = await freshIntro();
    assert.equal(peekFeatureIntro('filter'), zhText.filter);
    assert.equal(globalThis.localStorage.value, undefined);
    assert.equal(takeFeatureIntro('filter'), zhText.filter);
    assert.deepEqual(JSON.parse(globalThis.localStorage.value), ['filter']);
    const { peekFeatureIntro: peekAgain } = await freshIntro();
    assert.equal(peekAgain('filter'), null, 'a new session reads the stored record');
    assert.equal(peekAgain('listView'), zhText.listView);
});
{
    const { peekFeatureIntro, takeFeatureIntro } = await freshIntro();
    assert.equal(peekFeatureIntro('filter', null), zhText.filter, 'null storage still shows');
    assert.equal(peekFeatureIntro('filter', null), zhText.filter);
    assert.equal(takeFeatureIntro('filter', null), zhText.filter);
    assert.equal(peekFeatureIntro('filter', null), null, 'null storage dedupes in this session');
    assert.equal(takeFeatureIntro('filter', null), null);
}

// ---- 错误：读取 globalThis.localStorage 本身抛异常 ----
await withGlobalStorage({
    configurable: true,
    get() { throw new DOMException('Storage access denied', 'SecurityError'); }
}, async () => {
    const { peekFeatureIntro, takeFeatureIntro } = await freshIntro();
    for (const id of ['filter', 'listView']) {
        let text;
        assert.doesNotThrow(() => { text = peekFeatureIntro(id); }, `${id} peek tolerates blocked localStorage`);
        assert.equal(text, zhText[id]);
        assert.doesNotThrow(() => { text = takeFeatureIntro(id); }, `${id} take tolerates blocked localStorage`);
        assert.equal(text, zhText[id]);
        assert.equal(peekFeatureIntro(id), null, `${id} not repeated this session`);
        assert.equal(takeFeatureIntro(id), null);
    }
});

// ---- 原生筛选面板：最上面一段 intro 提示块（info 语气），不传时没有；三级地区时总段数 ≤ 8 ----
const directory = [{ name: '快餐', is_common: true }, { name: '烧烤', is_common: true }, { name: '粤菜', is_common: false }];
const regions = [{
    name: '广东省', count: 3, bounds: [113, 23, 114, 24], children: [{
        name: '广州市', count: 2, bounds: [113.2, 23.1, 113.4, 23.2], children: [
            { name: '天河区', count: 2, bounds: [113.3, 23.1, 113.4, 23.2] }
        ]
    }]
}];
const districtFilter = { ...EMPTY_PLACE_FILTER, province: '广东省', city: '广州市', district: '天河区' };

assert.equal(materialIcon('hint'), 'info', 'web hint row uses the info icon');
let sheet = filterChromeSheet({ filter: DEFAULT_PLACE_FILTER, categories: directory, intro: zhText.filter });
assert.deepEqual(sheet.sections[0], {
    id: 'intro',
    style: 'note',
    rows: [{ id: 'intro', title: zhText.filter, symbol: sfSymbol('hint'), tone: 'info' }]
});
assert.match(sheet.sections[0].rows[0].symbol, /info/, 'native hint row uses the info symbol');
for (const missing of [undefined, null, '']) {
    const withoutIntro = filterChromeSheet({ filter: DEFAULT_PLACE_FILTER, categories: directory, intro: missing });
    assert.equal(withoutIntro.sections.some((section) => section.id === 'intro'), false, `no intro section for intro=${String(missing)}`);
}
sheet = filterChromeSheet({ filter: districtFilter, categories: directory, regions, intro: zhText.filter });
assert.equal(sheet.sections[0].id, 'intro', 'intro stays the first section');
assert.deepEqual(sheet.sections.slice(0, 4).map((section) => section.id), ['intro', 'region-province', 'region-city', 'region-district']);
assert.ok(sheet.sections.length <= 8, 'filter sheet stays within 8 sections with three region levels and an intro');
const cleaned = sanitizeSheet(sheet);
assert.ok(cleaned.sections.length <= 8, 'sanitized filter sheet keeps at most 8 sections');
assert.equal(cleaned.sections[0].style, 'note');
assert.equal(cleaned.sections[0].rows[0].title, zhText.filter);
assert.equal(cleaned.sections[0].rows[0].tone, 'info');

// ---- 原生面板清洗：tone 白名单含 info；note 段行标题最多 200 字，其他段最多 60 字 ----
{
    const info = sanitizeSheet({
        id: 'filter',
        sections: [{ id: 'intro', style: 'note', rows: [{ id: 'intro', title: 'x'.repeat(250), tone: 'info' }] }]
    }).sections[0].rows[0];
    assert.equal(info.tone, 'info', 'info tone survives sanitizeSheet');
    assert.equal(info.title.length, 200, 'note row title keeps up to 200 chars');

    const exactNote = sanitizeSheet({
        id: 'filter',
        sections: [{ id: 'intro', style: 'note', rows: [{ id: 'a', title: 'a'.repeat(200) }, { id: 'b', title: 'b'.repeat(201) }] }]
    }).sections[0].rows;
    assert.equal(exactNote[0].title.length, 200, '200-char note title is kept whole');
    assert.equal(exactNote[1].title.length, 200, '201-char note title is cut to 200');

    const ordinaryRows = sanitizeSheet({
        id: 'filter',
        sections: [{ id: 'tags', style: 'chips', rows: [{ id: 'a', title: 'a'.repeat(60), tone: 'info' }, { id: 'b', title: 'b'.repeat(61) }] }]
    }).sections[0].rows;
    assert.equal(ordinaryRows[0].title.length, 60, '60-char ordinary title is kept whole');
    assert.equal(ordinaryRows[0].tone, 'info');
    assert.equal(ordinaryRows[1].title.length, 60, '61-char ordinary title is cut to 60');

    const rowTone = sanitizeSheet({ id: 'filter', sections: [{ id: 's', rows: [{ id: 'r', title: 't', tone: 'bogus' }] }] }).sections[0].rows[0];
    assert.equal(rowTone.tone, undefined, 'unknown row tones are still rejected');

    // 日文说明整句保留，不被 200 字上限截断
    const jaSheet = sanitizeSheet(filterChromeSheet({ filter: DEFAULT_PLACE_FILTER, categories: directory, intro: jaText.filter }));
    assert.equal(jaSheet.sections[0].rows[0].title, jaText.filter);
    const jaList = sanitizeSheet(filterChromeSheet({ filter: DEFAULT_PLACE_FILTER, categories: directory, intro: jaText.listView }));
    assert.equal(jaList.sections[0].rows[0].title, jaText.listView);
}

console.log('Feature intro tests passed.');
