// 小伙伴所在城市：先省后市（roomViewModel.js 的两个纯函数）+ 地区树的页面级读取（places/placeRegions.js）。
// 单独运行：
// node --import ./scripts/support/json-modules.mjs --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/unit/companion/test-room-city.mjs
// 用例：省按城市反查、只选省时 missing、城市不在树 / 树没读到、直辖市的省、两栏联动；地区树成功只请求一次、各种失败下次重试。
import assert from 'node:assert/strict';
import { pickRoomProvince, roomCityOptions } from '../../../src/companion/roomViewModel.js';

// 和 GET /places/regions 一样的树：店多的省 / 市在前
const regions = [
    { name: '福建省', count: 9, children: [
        { name: '厦门市', count: 5, children: [] },
        { name: '福州市', count: 3, children: [] },
        { name: '泉州市', count: 1, children: [] }
    ] },
    { name: '北京市', count: 4, children: [{ name: '北京市', count: 4, children: [] }] },
    { name: '广东省', count: 2, children: [{ name: '广州市', count: 1, children: [] }, { name: '深圳市', count: 1, children: [] }] }
];
const provinceNames = ['福建省', '北京市', '广东省'];
const regionsSnapshot = structuredClone(regions);

// 有城市：省按城市反查，传入的省不影响结果
assert.deepEqual(roomCityOptions(regions, { city: '厦门市' }),
    { province: '福建省', provinces: provinceNames, cities: ['厦门市', '福州市', '泉州市'], missing: false });
assert.deepEqual(roomCityOptions(regions, { province: '广东省', city: '厦门市' }), roomCityOptions(regions, { city: '厦门市' }),
    '有城市时按城市查省，传入的省不影响结果');
assert.deepEqual(roomCityOptions(regions, { city: '北京市' }),
    { province: '北京市', provinces: provinceNames, cities: ['北京市'], missing: false }, '直辖市省、市同名');
assert.equal(roomCityOptions(regions, { city: '深圳市' }).province, '广东省', '城市在树的后半也能查到');

// 只有省：显示这个省和它的城市，missing 为 true（还要选市）
assert.deepEqual(roomCityOptions(regions, { province: '福建省' }),
    { province: '福建省', provinces: provinceNames, cities: ['厦门市', '福州市', '泉州市'], missing: true });
assert.deepEqual(roomCityOptions(regions, { province: '广东省', city: '' }), roomCityOptions(regions, { province: '广东省' }),
    '空串城市等于没选市');

// 都没有：省为空串，城市为空，missing 为 false
assert.deepEqual(roomCityOptions(regions, {}), { province: '', provinces: provinceNames, cities: [], missing: false });
assert.deepEqual(roomCityOptions(regions), { province: '', provinces: provinceNames, cities: [], missing: false });

// 城市不在树里：两个下拉都写这个城市（不是“不设”），省选项仍保留树里的省且不重复
{
    const options = roomCityOptions(regions, { city: '杭州市' });
    assert.equal(options.province, '杭州市', '省栏写这个城市');
    assert.deepEqual(options.cities, ['杭州市'], '市栏写这个城市');
    assert.equal(options.missing, false);
    assert.deepEqual(options.provinces.filter((name) => provinceNames.includes(name)), provinceNames, '树里的省按原顺序都在');
    assert.ok(options.provinces.includes('杭州市'));
    assert.equal(new Set(options.provinces).size, options.provinces.length, '省不重复');
}
{
    const tree = [{ name: '香港特别行政区', children: [{ name: '九龙城区', children: [] }] }];
    const options = roomCityOptions(tree, { city: '香港特别行政区' });
    assert.deepEqual(options.provinces, ['香港特别行政区'], '城市名和省名相同时省选项不重复');
    assert.equal(options.province, '香港特别行政区');
}

// 树没读到（null / []）：有城市时两个下拉仍然写城市，不能变成不设
assert.deepEqual(roomCityOptions(null, { city: '厦门市' }), { province: '厦门市', provinces: ['厦门市'], cities: ['厦门市'], missing: false });
assert.deepEqual(roomCityOptions([], { city: '厦门市' }), { province: '厦门市', provinces: ['厦门市'], cities: ['厦门市'], missing: false });
assert.deepEqual(roomCityOptions(null, {}), { province: '', provinces: [], cities: [], missing: false });

// 省在树里但下面没有市：仍算还没选市
assert.deepEqual(roomCityOptions([{ name: '空省', count: 0, children: [] }], { province: '空省' }),
    { province: '空省', provinces: ['空省'], cities: [], missing: true });

// pickRoomProvince：空串不设；唯一的市直接选好；多个市等住民选
assert.deepEqual(pickRoomProvince(regions, ''), { province: null, city: null });
assert.deepEqual(pickRoomProvince(regions, '北京市'), { province: null, city: '北京市' }, '直辖市市名和省名相同');
assert.deepEqual(pickRoomProvince([{ name: '某省', children: [{ name: '某市', children: [] }] }], '某省'),
    { province: null, city: '某市' }, '唯一的市名字不同也直接选好');
assert.deepEqual(pickRoomProvince(regions, '福建省'), { province: '福建省', city: null });
assert.deepEqual(pickRoomProvince(regions, '不在树里的省'), { province: null, city: null });
assert.deepEqual(pickRoomProvince([{ name: '空省', children: [] }], '空省'), { province: null, city: null }, '省下面没有市');
assert.deepEqual(pickRoomProvince(null, '福建省'), { province: null, city: null }, '树没读到');
assert.deepEqual(pickRoomProvince([], '福建省'), { province: null, city: null });

// 两个函数连起来：选省 → 省栏就是刚选的省；再选它的任一城市 → 省不变、missing 变 false
for (const province of regions) {
    const picked = pickRoomProvince(regions, province.name);
    const options = roomCityOptions(regions, picked);
    assert.equal(options.province, province.name, `选了 ${province.name} 后省栏显示它`);
    assert.equal(options.missing, province.children.length > 1, `选了 ${province.name} 后是否还要选市`);
    for (const city of province.children) {
        const leaf = roomCityOptions(regions, { province: null, city: city.name });
        assert.equal(leaf.province, province.name, `选 ${city.name} 后省不变`);
        assert.equal(leaf.missing, false, '选好市后可以提交');
        assert.deepEqual(leaf.cities, province.children.map((item) => item.name), '市下拉仍列出这个省所有的市');
    }
}

// 不修改传入的对象
assert.deepEqual(regions, regionsSnapshot);

// —— places/placeRegions.js：整页只读一次，失败后下次重新请求 ——
// 每个用例换一个带查询串的模块地址拿到新实例（缓存是模块顶层的）；fetch 一律换成假的，不发真实请求。
const REGIONS_MODULE_URL = new URL('../../../src/places/placeRegions.js', import.meta.url).href;
let importCase = 0;
const freshPlaceRegions = () => import(`${REGIONS_MODULE_URL}?case=${importCase++}`);
const realFetch = globalThis.fetch;
let fetchCalls = [];
function stubFetch(handler) {
    fetchCalls = [];
    globalThis.fetch = async (url) => {
        fetchCalls.push(String(url));
        return handler(String(url));
    };
}
const response = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => body });
const sampleTree = [{ name: '福建省', count: 1, children: [{ name: '厦门市', count: 1, children: [] }] }];

try {
    // 成功：整页只请求一次，peek 有值
    {
        const page = await freshPlaceRegions();
        assert.equal(page.peekPlaceRegions(), null, '没读到时 peek 是 null');
        stubFetch(() => response({ regions: sampleTree }));
        const first = page.loadPlaceRegions('https://api.test');
        const second = page.loadPlaceRegions('https://api.test');
        assert.deepEqual(await first, sampleTree);
        assert.deepEqual(await second, sampleTree, '同时调用共用同一个请求');
        assert.equal(fetchCalls.length, 1);
        assert.equal(fetchCalls[0], 'https://api.test/places/regions');
        assert.deepEqual(page.peekPlaceRegions(), sampleTree);
        assert.deepEqual(await page.loadPlaceRegions('https://api.test'), sampleTree);
        assert.equal(fetchCalls.length, 1, '读过后再调用不再请求');
    }

    // 空数组（没有公开地点）也是读到了
    {
        const page = await freshPlaceRegions();
        stubFetch(() => response({ regions: [] }));
        assert.deepEqual(await page.loadPlaceRegions('https://api.test'), []);
        assert.deepEqual(page.peekPlaceRegions(), []);
        assert.deepEqual(await page.loadPlaceRegions('https://api.test'), []);
        assert.equal(fetchCalls.length, 1);
    }

    // 网络错误：抛错、peek 仍是 null、下一次重新请求
    {
        const page = await freshPlaceRegions();
        stubFetch(() => { throw new Error('network down'); });
        await assert.rejects(page.loadPlaceRegions('https://api.test'), /network down/);
        assert.equal(page.peekPlaceRegions(), null);
        stubFetch(() => response({ regions: sampleTree }));
        assert.deepEqual(await page.loadPlaceRegions('https://api.test'), sampleTree, '失败后下一次重新请求');
        assert.equal(fetchCalls.length, 1);
    }

    // 非 2xx：即使响应里有 regions 也抛错，下一次重新请求
    {
        const page = await freshPlaceRegions();
        stubFetch(() => response({ regions: sampleTree }, { ok: false, status: 503 }));
        await assert.rejects(page.loadPlaceRegions('https://api.test'), Error);
        assert.equal(page.peekPlaceRegions(), null);
        stubFetch(() => response({ regions: sampleTree }));
        assert.deepEqual(await page.loadPlaceRegions('https://api.test'), sampleTree);
        assert.equal(fetchCalls.length, 1);
    }

    // 响应不是 { regions: [] }：每种都抛错且下次重新请求
    {
        const page = await freshPlaceRegions();
        for (const body of [null, {}, { regions: 'nope' }, { regions: {} }]) {
            stubFetch(() => response(body));
            await assert.rejects(page.loadPlaceRegions('https://api.test'), Error, `响应 ${JSON.stringify(body)} 不是地区树`);
            assert.equal(fetchCalls.length, 1);
            assert.equal(page.peekPlaceRegions(), null);
        }
        stubFetch(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } }));
        await assert.rejects(page.loadPlaceRegions('https://api.test'), Error, '响应不是 JSON');
        assert.equal(page.peekPlaceRegions(), null);
        stubFetch(() => response({ regions: sampleTree }));
        assert.deepEqual(await page.loadPlaceRegions('https://api.test'), sampleTree, '格式不对后下一次重新请求');
    }
} finally {
    globalThis.fetch = realFetch;
}

console.log('Room city tests passed.');
