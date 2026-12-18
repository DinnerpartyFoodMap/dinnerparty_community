import assert from 'node:assert/strict';
import {
    pickNativeProfileValues,
    createNativeProfileSession
} from '../../../src/platform/nativeProfile.js';
import { buildOtherRoomNativeModel, buildRoomNativeModel } from '../../../src/companion/roomNativeModel.js';
import { PROFILE_ACTIONS, PROFILE_EVENTS, RESPONSE_MODELS } from '../../../src/platform/nativeProfile.js';
import { readFileSync } from 'node:fs';
import {
    buildProfileViewModel,
    profileSelfLevels,
    profileWidgetOptions
} from '../../../src/profile/profileViewModel.js';
import {
    buildCommunityPeople,
    COMMUNITY_MAP_RINGS,
    COMMUNITY_MAP_SEPARATION,
    layoutCommunityMap,
    buildCommunitySettings,
    buildCompanionViewModel,
    communityEmptyState,
    parseCommunityTags
} from '../../../src/profile/communityViewModel.js';

class FakePlugin {
    constructor() {
        this.listeners = new Map();
        this.responded = [];
        this.closed = [];
        this.openResolve = null;
        this.openReject = null;
    }

    async addListener(name, callback) {
        this.listeners.set(name, callback);
        return { remove: () => this.listeners.delete(name) };
    }

    open() {
        return new Promise((resolve, reject) => {
            this.openResolve = resolve;
            this.openReject = reject;
        });
    }

    async respond(payload) { this.responded.push(payload); }
    async close(payload) { this.closed.push(payload); }
    emit(name, data) { this.listeners.get(name)?.(data); }
}

assert.deepEqual(pickNativeProfileValues('likeProfile', {}), {});
assert.deepEqual(pickNativeProfileValues('likeProfile', { userId: 'other-user', ignored: true }), { userId: 'other-user' });
assert.equal(pickNativeProfileValues('likeProfile', { userId: '' }), null);
assert.ok(PROFILE_EVENTS.includes('likeProfile'));
{
    const profile = { user: { id: 'target' }, likes: { count: 12, mine: 3, can_like: true } };
    const liked = buildProfileViewModel(profile, { currentUser: { id: 'viewer' }, tokenPresent: true });
    assert.equal(liked.likeCount, 12);
    assert.equal(liked.myLikes, 3);
    assert.equal(liked.likeSymbol, 'hand.thumbsup.fill');
    assert.equal(liked.canLike, true);
    const own = buildProfileViewModel(profile, { currentUser: { id: 'target' }, tokenPresent: true });
    assert.equal(own.canLike, false);
    assert.equal(own.myLikes, 0);
    assert.equal(own.likeSymbol, 'hand.thumbsup');
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// 原生只接受白名单字段
{
    assert.deepEqual(pickNativeProfileValues('setTasteLevel', { key: 'noodles', level: 3 }), { key: 'noodles', level: 3 });
    assert.deepEqual(pickNativeProfileValues('setTasteLevel', { key: 'noodles', level: null }), { key: 'noodles', level: null });
    assert.equal(pickNativeProfileValues('setTasteLevel', { key: 'unknown', level: 3 }), null);
    assert.equal(pickNativeProfileValues('setTasteLevel', { key: 'noodles', level: 9 }), null);
    assert.deepEqual(pickNativeProfileValues('saveWidgets', { widgets: ['recent', 'favorite'] }), { widgets: ['recent', 'favorite'] });
    assert.deepEqual(pickNativeProfileValues('saveWidgets', { widgets: ['recent', 'bad', 'recent'] }), { widgets: ['recent', 'recent'] });
    assert.deepEqual(pickNativeProfileValues('saveWidgets', { widgets: ['recent'], hiddenWidgets: ['favorite', 'favorite'] }),
        { widgets: ['recent'], hiddenWidgets: ['favorite'] });
    assert.equal(pickNativeProfileValues('saveWidgets', { widgets: ['recent'], hiddenWidgets: ['collection'] }), null);
    // “我创建的地点”不能关闭：旧安装包发来的 recent 被丢掉
    assert.deepEqual(pickNativeProfileValues('saveWidgets', { widgets: ['recent'], hiddenWidgets: ['recent', 'favorite'] }),
        { widgets: ['recent'], hiddenWidgets: ['favorite'] });
    assert.equal(pickNativeProfileValues('saveWidgets', { widgets: [] }), null);
    assert.deepEqual(pickNativeProfileValues('setBlocked', { blocked: true }), { blocked: true });
    assert.equal(pickNativeProfileValues('setBlocked', { blocked: 'yes' }), null);
    assert.deepEqual(pickNativeProfileValues('setCollectionVisibility', { isPublic: false }), { isPublic: false });
    assert.equal(pickNativeProfileValues('setCollectionVisibility', { isPublic: 'false' }), null);
    assert.equal(pickNativeProfileValues('other', {}), null);
    // 页面栈：同好里点开的住民、同好页与小伙伴
    assert.deepEqual(pickNativeProfileValues('setBlocked', { blocked: false, userId: 'u-2' }), { blocked: false, userId: 'u-2' });
    assert.equal(pickNativeProfileValues('setBlocked', { blocked: true, userId: '' }), null);
    assert.deepEqual(pickNativeProfileValues('loadProfile', { userId: 'u-2', extra: 1 }), { userId: 'u-2' });
    assert.equal(pickNativeProfileValues('loadProfile', {}), null);
    assert.deepEqual(pickNativeProfileValues('saveCommunitySettings', { discovery: true, feedback: false, research: true, tags: '面食，火锅', researchChoice: true, extra: 1 }),
        { discovery: true, feedback: false, research: false, tags: '面食，火锅', researchChoice: true }, 'research needs feedback');
    assert.equal(pickNativeProfileValues('saveCommunitySettings', { discovery: 'yes', feedback: true, research: true }), null);
    assert.equal(pickNativeProfileValues('saveCommunitySettings', { discovery: true, feedback: true, research: true, tags: 3 }), null);
    assert.equal(pickNativeProfileValues('saveCommunitySettings', { discovery: true, feedback: true, research: true, tags: 'x'.repeat(900) }).tags.length, 500);
    assert.deepEqual(pickNativeProfileValues('setCompanionEnabled', { enabled: false }), { enabled: false });
    assert.equal(pickNativeProfileValues('setCompanionEnabled', { enabled: 0 }), null);
    assert.deepEqual(pickNativeProfileValues('chooseCompanion', { id: 'reimu' }), { id: 'reimu' });
    assert.equal(pickNativeProfileValues('chooseCompanion', { id: '' }), null);
    for (const type of ['loadCommunity', 'loadCommunitySettings', 'clearInteractions', 'loadCompanion', 'openSettings']) {
        assert.deepEqual(pickNativeProfileValues(type, { anything: true }), {}, type);
    }
}

// 同好与小伙伴的视图模型（网页同好页与原生二级页共用）
{
    const many = Array.from({ length: 25 }, (_, index) => ({
        id: `u${index}`, username: `同好${index}`, similarity: 0.9 - index / 100, confidence: '参考数据较多',
        shared: index ? [] : ['共同标签：面食'], x: index === 1 ? 3 : 0.5, y: -0.2,
        has_avatar: index === 2, avatar_url: index === 2 ? 'https://oss.example.com/a.webp' : null
    }));
    const people = buildCommunityPeople({ neighbors: many }, { backendUrl: 'https://api.example.com' });
    assert.equal(people.length, 20, 'at most 20 residents, no paging');
    assert.equal(people[0].name, '同好0');
    assert.match(people[0].meta, /90%/);
    assert.match(people[0].meta, /共同标签：面食/);
    assert.ok(people.every((person) => Math.hypot(person.x, person.y) <= 1 + 1e-3), 'coordinates stay inside the map');
    assert.equal(people[2].avatarURL, 'https://oss.example.com/a.webp');
    assert.equal(people[0].avatarURL, 'https://api.example.com/users/u0/avatar?fallback=default', 'no avatar → server default');
    assert.match(people[0].accessible, /同好0/);
    assert.equal(communityEmptyState({ profile_status: 'disabled' }).action, 'settings');
    assert.equal(communityEmptyState({ profile_status: 'ready' }).action, '');
    assert.ok(communityEmptyState({ profile_status: 'empty' }).title.length > 0);
    // 星图：后端坐标全挤在中心附近（大家都很相似）时，也要按排名分三圈、两两分开，20 个头像都能单独点到
    for (let count = 1; count <= 20; count += 1) {
        const crowded = Array.from({ length: count }, (_, index) => {
            const angle = index * 0.07;
            return { x: Math.cos(angle) * 0.18, y: Math.sin(angle) * 0.18 };
        });
        const layout = layoutCommunityMap(crowded);
        assert.equal(layout.length, count);
        const radii = layout.map(({ x, y }) => Math.hypot(x, y));
        radii.forEach((radius) => {
            assert.ok(COMMUNITY_MAP_RINGS.some((ring) => Math.abs(ring - radius) < 1e-3), `${count}: every resident sits on a ring`);
        });
        for (let rank = 1; rank < count; rank += 1) {
            assert.ok(radii[rank] >= radii[rank - 1] - 1e-3, `${count}: more similar residents are never farther out`);
        }
        for (let a = 0; a < count; a += 1) {
            for (let b = a + 1; b < count; b += 1) {
                const gap = Math.hypot(layout[a].x - layout[b].x, layout[a].y - layout[b].y);
                assert.ok(gap >= COMMUNITY_MAP_SEPARATION - 1e-3, `${count}: residents ${a} and ${b} are ${gap.toFixed(3)} apart`);
            }
        }
        assert.deepEqual(layoutCommunityMap(crowded), layout, 'the same residents keep the same places');
    }
    assert.ok(Math.hypot(people[0].x, people[0].y) <= COMMUNITY_MAP_RINGS[0] + 1e-3, 'the most similar resident is on the inner ring');
    assert.deepEqual(layoutCommunityMap([{ x: 0, y: 0 }, {}]).length, 2, 'missing backend coordinates still get a place');
    assert.deepEqual(parseCommunityTags(' 面食，火锅,, 甜品 '), ['面食', '火锅', '甜品']);
    assert.equal(parseCommunityTags(Array.from({ length: 30 }, (_, i) => `t${i}`).join(',')).length, 20);
    const settings = buildCommunitySettings({ discovery: true, feedback: false, research: false, tags: ['面食', '火锅'] }, { retention_days: 90 });
    assert.equal(settings.tags, '面食，火锅');
    assert.match(settings.retention, /90/);
    assert.equal(buildCommunitySettings(null), null);

    const builtIn = buildCompanionViewModel({ active: 'stick-figure', satiety: 3, owned: [{ id: 'reimu', name: '灵梦' }] }, { enabled: true });
    assert.deepEqual(builtIn.roles.map((role) => role.id), ['stick-figure', 'reimu']);
    assert.equal(builtIn.active, 'stick-figure');
    assert.equal(builtIn.name, '饭桶');
    assert.equal(builtIn.satietyCount, 3);
    assert.match(builtIn.satiety, /3/);
    assert.equal(builtIn.preview, 'companions/dinnerparty-bot/preview.png');
    assert.ok(!Object.hasOwn(builtIn, 'credit'));
    const reimu = buildCompanionViewModel({ active: 'reimu', satiety: 0, owned: [{ id: 'reimu', name: '灵梦' }] }, { enabled: false });
    assert.equal(reimu.name, '灵梦');
    assert.equal(reimu.enabled, false);
    assert.equal(reimu.preview, '', '资源包没有静态图时用图标');
    const still = 'https://www.dinnerparty.cc/backend/api/skins/packs/avatar/grant';
    assert.equal(buildCompanionViewModel({ active: 'reimu', preview: still, owned: [{ id: 'reimu', name: '灵梦' }] }).preview, still);
    assert.equal(buildCompanionViewModel({ active: 'gone', preview: still, owned: [] }).preview, 'companions/dinnerparty-bot/preview.png', '回落到内置角色时用内置角色的图');
    assert.equal(buildCompanionViewModel({ active: 'gone', owned: [] }).active, 'stick-figure', 'unknown role falls back to the built-in one');
}

// 原生同好页的请求：读取、保存（带版本、整理标签、通知地图）、清除交互记录、失败时页面内显示原因
{
    const sent = [];
    const published = [];
    let consent = { discovery: true, feedback: true, research: true, tags: ['面食'], version: 3 };
    const fakeRequest = async (base, token, path, options = {}) => {
        sent.push([path, options.method || 'GET', options.body ? JSON.parse(options.body) : null, token]);
        if (path === '/api/community/neighbors') return { profile_status: 'ready', neighbors: [{ id: 'u1', username: '同好', similarity: 0.5, shared: [] }] };
        if (path === '/api/community/consent' && options.method === 'PUT') { consent = { ...JSON.parse(options.body), version: 4 }; return consent; }
        if (path === '/api/community/consent') return consent;
        if (path === '/api/community/feedback' && options.method === 'DELETE') return { ...consent, feedback: false, research: false };
        if (path === '/api/community/feedback') return { retention_days: 90 };
        throw new Error(`unexpected ${path}`);
    };
    const { createCommunityController } = await import('../../../src/profile/communityViewModel.js');
    const controller = createCommunityController({
        backendUrl: 'https://api.example.com', getToken: () => 'tok', getUser: () => ({ id: 'me', has_avatar: false }),
        request: fakeRequest, publishMapConsent: (token, value) => published.push([token, value.version])
    });
    const loaded = await controller.load();
    assert.equal(loaded.neighbors.status, 'ready');
    assert.equal(loaded.neighbors.people[0].name, '同好');
    assert.equal(loaded.me.avatarURL, 'https://api.example.com/users/me/avatar?fallback=default');
    assert.equal(loaded.labels.tabSettings.length > 0, true);
    assert.equal((await controller.loadSettings()).settings.tags, '面食');
    const saved = await controller.save({ discovery: false, feedback: false, research: true, tags: ' 火锅，甜品 ', researchChoice: true });
    const put = sent.find(([path, method]) => path === '/api/community/consent' && method === 'PUT')[2];
    assert.deepEqual(put, { discovery: false, feedback: false, research: false, tags: ['火锅', '甜品'], version: 3, research_choice: true });
    assert.deepEqual(published, [['tok', 4]]);
    assert.equal(saved.settings.discovery, false);
    assert.ok(saved.notice.length > 0);
    assert.equal(saved.neighbors.status, 'ready');
    const cleared = await controller.clear();
    assert.equal(cleared.settings.feedback, false);
    assert.equal(published.length, 2);
    const failing = createCommunityController({
        backendUrl: '', getToken: () => 'tok', getUser: () => null,
        request: async () => { throw new Error('计算服务暂不可用'); }, publishMapConsent: () => {}
    });
    assert.deepEqual((await failing.load()).neighbors, { status: 'error', error: '计算服务暂不可用', people: [], empty: null });
}

// 视图模型：六轴按固定顺序补齐、小组件行带评价文案、自己填的选项
{
    assert.equal(profileSelfLevels().length, 4);
    assert.deepEqual(profileWidgetOptions().map((option) => option.id), ['favorite'], 'only 最喜欢 can be hidden');

    const profile = {
        user: { id: 9, username: '幽幽子', has_avatar: true, avatar_url: 'https://oss.example.com/avatars/9-new.webp' },
        relation: { self: true, can_block: false, blocked: false },
        city: '上海',
        widgets: ['collection', 'recent'],
        collection_visibility: false,
        content: {
            recent: [{ id: 1, name: '小面馆', image: null, category: '小吃', rating_average: 3.8 }],
            favorite: [{ id: 2, name: '火锅店', image: 'https://cdn.example.com/a.jpg', own_score: 4 }],
            collection: [{
                id: 3,
                title: '夜宵',
                total: 1,
                places: [{ id: 4, name: '烧烤', image: null, category: '烧烤', rating_average: 3 }]
            }]
        },
        taste: [
            { key: 'homestyle', value: 0.8, basis: 'evidence' },
            { key: 'noodles', value: 0.2, basis: 'embedding' },
            { key: 'drinks', value: 0.6, basis: 'self', self_level: 3 }
        ]
    };
    const view = buildProfileViewModel(profile, {
        currentUser: { id: 9 },
        tokenPresent: true,
        backendUrl: 'https://api.example.com/backend/'
    });
    assert.equal(view.name, '幽幽子');
    assert.equal(view.avatarURL, 'https://oss.example.com/avatars/9-new.webp');
    assert.ok(view.city.includes('上海'));
    assert.equal(view.self, true);
    assert.equal(view.canEditTaste, true);
    assert.equal(view.canEditWidgets, true);
    assert.equal(view.axes.length, 6);
    assert.deepEqual(view.axes.map((axis) => axis.key), ['homestyle', 'noodles', 'hotpotBbq', 'dessert', 'drinks', 'foreign']);
    assert.equal(view.axes[0].value, 0.8);
    assert.equal('estimated' in view.axes[1], false);
    assert.equal('evidence' in view.axes[1], false);
    assert.match(view.axes[1].accessible, /一般/);
    assert.doesNotMatch(view.axes[1].accessible, /待了解|不太喜欢/);
    assert.equal(view.axes[2].value, null);
    assert.equal(view.axes[2].label.length > 0, true);
    assert.equal(view.axes[4].selfLevel, 3);
    assert.deepEqual(view.sections.map((section) => section.kind), ['collection', 'recent', 'favorite']);
    assert.equal(view.sections[0].groups[0].rows[0].name, '烧烤');
    assert.equal(view.sections[1].groups[0].rows[0].name, '小面馆');
    assert.ok(view.sections[0].groups[0].rows[0].meta.length > 0);
    assert.ok(view.sections[1].groups[0].rows[0].meta.length > 0);
    assert.equal(view.canOpenCommunity, true);
    assert.equal(view.canOpenFavorites, true);
    assert.equal(view.canOpenLocations, true);
    assert.equal(view.canUseAccountActions, true);
    assert.equal(view.collectionVisibility, false);
    assert.deepEqual(view.widgets, ['recent']);
    assert.equal(view.widgetSlotLabels.length, 1);
    const visitor = buildProfileViewModel({ ...profile, relation: {}, content: { ...profile.content, collection: [] } });
    assert.deepEqual(visitor.sections.map((section) => section.kind), ['recent', 'favorite']);
    assert.equal(visitor.canUseAccountActions, false);
    assert.equal(visitor.collectionVisibility, null);
    const configured = buildProfileViewModel({ ...profile, hidden_widgets: ['favorite', 'favorite'] }, {
        currentUser: { id: 9, rejected_place_count: 2 }, tokenPresent: true
    });
    assert.deepEqual(configured.hiddenWidgets, ['favorite']);
    assert.deepEqual(configured.sections.map((section) => section.kind), ['collection', 'recent']);
    assert.match(configured.labels.rejectedPlaces, /2 个需要处理/);
    const legacyHidden = buildProfileViewModel({ ...profile, hidden_widgets: ['recent'] }, { currentUser: { id: 9 }, tokenPresent: true });
    assert.deepEqual(legacyHidden.hiddenWidgets, []);
    assert.ok(legacyHidden.sections.some((section) => section.kind === 'recent'), 'created places always show');
    const blocked = buildProfileViewModel({ ...profile, relation: { blocked: true } });
    assert.deepEqual(blocked.sections, []);
    assert.equal(blocked.canOpenFavorites || blocked.canOpenLocations, false);
    assert.ok(view.labels.blockConfirm.includes('幽幽子'));
    assert.ok(view.labels.blockedNote.length > 0);
}

// Valid low estimates (including zero) survive the shared Web/native presentation.
{
    const { normalizeTaste, axisValueWord, axisEvidenceText } = await import('../../../src/profile/tasteAxes.js');
    for (const value of [0, 0.2, 0.49, 0.5, 0.8]) {
        const [axis] = normalizeTaste([{key:'homestyle',value,basis:'embedding',embedding:{shop_count:3,percentile:value}}]);
        assert.equal(axis.value,value);
        assert.doesNotMatch(axisValueWord(axis),/待了解|不太喜欢/);
        if(value<0.6)assert.equal(axisValueWord(axis),'一般');
        assert.match(axisEvidenceText(axis),/3/);
    }
    const [manual] = normalizeTaste([{key:'homestyle',value:1/3,basis:'self',self_level:2}]);
    assert.equal(axisValueWord(manual),'一般');
    assert.equal(normalizeTaste([])[0].value,null);
}

// 会话：偏好 / 小组件 / 屏蔽请求交给网页，respond 回传最新快照；返回与打开地点分开处理
{
    const plugin = new FakePlugin();
    const calls = [];
    const session = createNativeProfileSession(plugin, {}, {
        onEvent: async (type, values) => {
            calls.push([type, values]);
            return { ok: true, profile: { name: type } };
        },
        onBack: () => calls.push(['back']),
        onOpenPlace: (id) => calls.push(['place', id]),
        onError: (error) => calls.push(['error', error.message])
    });
    const started = session.start();
    await tick();

    plugin.emit('profileEvent', { id: 'other', type: 'setTasteLevel', requestId: 'x', values: { key: 'noodles', level: 2 } });
    plugin.emit('profileEvent', { id: session.id, type: 'setTasteLevel', requestId: 'r1', values: { key: 'noodles', level: 2 } });
    await tick();
    assert.deepEqual(calls[0], ['setTasteLevel', { key: 'noodles', level: 2 }]);
    assert.deepEqual(plugin.responded[0], {
        id: session.id, requestId: 'r1', ok: true, message: '', profile: { name: 'setTasteLevel' }
    });

    plugin.emit('profileEvent', { id: session.id, type: 'saveWidgets', requestId: 'r2', values: { widgets: ['recent'] } });
    await tick();
    assert.deepEqual(calls[1], ['saveWidgets', { widgets: ['recent'] }]);
    assert.equal(plugin.responded[1].requestId, 'r2');

    plugin.emit('profileEvent', { id: session.id, type: 'setBlocked', requestId: 'r3', values: { blocked: true } });
    await tick();
    assert.deepEqual(calls[2], ['setBlocked', { blocked: true }]);

    // 同好、小伙伴的回传对象原样转给原生；其他字段不转
    plugin.emit('profileEvent', { id: session.id, type: 'loadCommunity', requestId: 'r4', values: {} });
    await tick();
    assert.deepEqual(calls[3], ['loadCommunity', {}]);

    plugin.openResolve({ id: session.id, action: 'openPlace', values: { placeId: 'p2' } });
    await started;
    assert.deepEqual(calls.at(-1), ['place', 'p2']);
}

{
    const plugin = new FakePlugin();
    const session = createNativeProfileSession(plugin, {}, {
        onEvent: async (type) => (type === 'loadCompanion'
            ? { ok: true, companion: { name: '饭桶' }, secret: 'x' }
            : { ok: true, community: { neighbors: { people: [] } } }),
        onBack: () => {}
    });
    const started = session.start();
    await tick();
    plugin.emit('profileEvent', { id: session.id, type: 'loadCompanion', requestId: 'c1', values: {} });
    plugin.emit('profileEvent', { id: session.id, type: 'loadCommunity', requestId: 'c2', values: {} });
    await tick();
    assert.deepEqual(plugin.responded.find((item) => item.requestId === 'c1'), { id: session.id, requestId: 'c1', ok: true, message: '', companion: { name: '饭桶' } });
    assert.deepEqual(plugin.responded.find((item) => item.requestId === 'c2').community, { neighbors: { people: [] } });

    // update：主题、小伙伴单独推送时不能被当成读取失败
    const updates = [];
    plugin.update = async (payload) => { updates.push(payload); };
    await session.update({ theme: { dark: true, primary: '#112233' } });
    await session.update({ companion: { satietyCount: 4 } });
    await session.update({});
    await session.update({ error: 'x' });
    // hidden：起名 / 编辑表单开在主页底下时主页淡出、淡入；不是布尔值不转发
    await session.update({ hidden: true });
    await session.update({ hidden: false, companion: { name: '阿栗' } });
    await session.update({ hidden: 'yes' });
    assert.deepEqual(updates, [
        { id: session.id, theme: { dark: true, primary: '#112233' } },
        { id: session.id, companion: { satietyCount: 4 } },
        { id: session.id, error: 'x' },
        { id: session.id, hidden: true },
        { id: session.id, companion: { name: '阿栗' }, hidden: false }
    ]);
    plugin.openResolve({ id: session.id, action: 'back' });
    await started;
}

// 返回：open 以 back 结束
{
    const plugin = new FakePlugin();
    const calls = [];
    const session = createNativeProfileSession(plugin, {}, {
        onEvent: async () => ({ ok: true }),
        onBack: () => calls.push('back'),
        onOpenPlace: () => calls.push('place'),
        onError: () => calls.push('error')
    });
    const started = session.start();
    await tick();
    plugin.openResolve({ id: session.id, action: 'back' });
    await started;
    assert.deepEqual(calls, ['back']);
}

// 导航动作与返回分别交给网页路由；页面栈里别的住民的“查看全部”带上对方编号
for (const [action, values, expected] of [
    ['openFavorites', undefined, {}],
    ['my-locations', { userId: 'u-2' }, { userId: 'u-2' }],
    ['settings', undefined, {}],
    ['companion', undefined, {}],
    ['logout', { userId: '' }, {}]
]) {
    const plugin = new FakePlugin();
    const calls = [];
    const session = createNativeProfileSession(plugin, {}, {
        onBack: () => calls.push('back'),
        onAction: (value, extra) => calls.push([value, extra])
    });
    const started = session.start();
    await tick();
    plugin.openResolve({ id: session.id, action, values });
    await started;
    assert.deepEqual(calls, [[action, expected]]);
}

// 关闭与失败
{
    const plugin = new FakePlugin();
    const session = createNativeProfileSession(plugin, {}, {
        onEvent: async () => ({ ok: true }),
        onBack: () => {},
        onError: () => {}
    });
    const started = session.start();
    await tick();
    await session.stop();
    assert.deepEqual(plugin.closed, [{ id: session.id }]);
    plugin.openResolve({ id: session.id, action: 'back' });
    await started;

    const failing = new FakePlugin();
    let message = '';
    const failed = createNativeProfileSession(failing, {}, {
        onEvent: async () => ({ ok: true }),
        onBack: () => {},
        onError: (error) => { message = error.message; }
    });
    const failedStart = failed.start();
    await tick();
    failing.openReject(new Error('BUSY'));
    await failedStart;
    assert.equal(message, 'BUSY');
}

// 小伙伴的一天：原生翻日期 / 筛选的白名单，起名和编辑走结束动作
assert.ok(PROFILE_EVENTS.includes('roomNavigate'));
assert.ok(PROFILE_ACTIONS.includes('companionName') && PROFILE_ACTIONS.includes('companionEdit'));
assert.deepEqual(pickNativeProfileValues('roomNavigate', { date: '', filter: 'moments' }), { date: null, filter: 'moments' });
assert.deepEqual(pickNativeProfileValues('roomNavigate', { date: '2026-11-24' }), { date: '2026-11-24', filter: 'all' });
assert.equal(pickNativeProfileValues('roomNavigate', { date: '11/24', filter: 'all' }), null);
assert.equal(pickNativeProfileValues('roomNavigate', { date: '', filter: 'secret' }), null);
// 起名 / 编辑：事件不结束主页；mode 只能是 name / edit
assert.ok(PROFILE_EVENTS.includes('editCompanion'));
assert.deepEqual(pickNativeProfileValues('editCompanion', { mode: 'edit', extra: 1 }), { mode: 'edit' });
assert.deepEqual(pickNativeProfileValues('editCompanion', { mode: 'name' }), { mode: 'name' });
assert.equal(pickNativeProfileValues('editCompanion', { mode: 'delete' }), null);
assert.equal(pickNativeProfileValues('editCompanion', {}), null);

// 小伙伴的一天：原生快照
{
    assert.deepEqual(buildRoomNativeModel({ available: false }), { available: false });
    const unnamed = buildRoomNativeModel({ me: { named: false } });
    assert.equal(unnamed.named, false);
    assert.ok(unnamed.card.title && unnamed.card.action, '没起名时带起名卡片');
    const outing = { kind: 'outing', id: 3, place: { id: 9, name: '面馆' } };
    const day = {
        day: '2026-11-25', is_today: true, next_at: 900, first_day: '2026-11-20',
        owner: { user_id: 'u1', name: '小满' }, people: [{ user_id: 'u1', name: '小满' }],
        events: [
            { start_min: 480, end_min: 485, type: 'home', who: ['u1'], action: '小满关了闹钟', sound: null, detail: '盯着天花板', star: false },
            { start_min: 700, end_min: 710, type: 'outing', who: ['u1'], action: '小满选了面馆', star: false, group: outing },
            { start_min: 710, end_min: 760, type: 'outing', who: ['u1'], action: '小满吃完了', star: 'explore', group: outing }
        ]
    };
    const named = buildRoomNativeModel({ me: { named: true }, day, today: '2026-11-25' });
    assert.equal(named.name, '小满');
    assert.ok(named.now.includes('小满吃完了'));
    assert.deepEqual(named.rows.map((row) => row.kind), ['segment', 'event', 'group', 'event', 'event']);
    assert.equal(named.rows[2].title.includes('面馆'), true);
    assert.equal(named.rows[3].grouped, true);
    assert.equal(named.rows[4].star, true);
    assert.equal(named.rows[1].avatars[0].image, 'companions/dinnerparty-bot/avatar.png', '没有大头照时用内置角色的');
    assert.equal(named.prev, '2026-11-24');
    assert.equal(named.next, '');
    assert.ok(named.upcoming);
    assert.equal(named.rows[1].avatars[0].userId, 'u1', '头像带住民编号，原生点了推入对方的小伙伴页');
    assert.equal(named.rows[2].placeId, '9');
    assert.deepEqual(named.friends, []);
    assert.deepEqual(named.neighbors, []);
    assert.equal(named.notice, '');

    // 各行的头像按那一刻的角色（CMP-C17）：10:00 前是饭桶（null），之后是灵梦；分组里的行也一样
    const reimu = 'https://api.test/api/skins/packs/avatar/r';
    const switched = buildRoomNativeModel({
        me: { named: true },
        day: {
            ...day,
            people: [{ user_id: 'u1', name: '小满', avatar: reimu }],
            role_avatars: { 'stick-figure': null, reimu },
            events: day.events.map((event, index) => ({ ...event, roles: [index === 0 ? 'stick-figure' : 'reimu'] }))
        },
        today: '2026-11-25'
    });
    const images = switched.rows.filter((row) => row.kind === 'event').map((row) => row.avatars[0].image);
    assert.deepEqual(images, ['companions/dinnerparty-bot/avatar.png', reimu, reimu], '换之前的行仍是饭桶');
    const legacy = buildRoomNativeModel({ me: { named: true }, day: { ...day, people: [{ user_id: 'u1', name: '小满', avatar: reimu }] }, today: '2026-11-25' });
    assert.ok(legacy.rows.filter((row) => row.kind === 'event').every((row) => row.avatars[0].image === reimu), '旧后端：都按 people');

    // 熟悉的小伙伴（点头之交起，最多 3 只）、口味像你的小伙伴、检查没通过的提示
    const social = buildRoomNativeModel({
        me: { named: true, default_name: '饭桶', texts: { name: { status: 'self_only' }, sayings: [{ text: '饿了', status: 'self_only' }, { text: '好吃', status: 'visible' }] } },
        day: { ...day, owner: { ...day.owner, friends: [
            { user_id: 'f0', name: '生人', level: 0 }, { user_id: 'f1', name: '阿栗', level: 2, avatar: 'https://example.test/a.png' },
            { user_id: 'f2', name: '豆豆', level: 1 }
        ] } },
        today: '2026-11-25',
        neighbors: [{ user_id: 'n1', name: '团子', owner_name: '住民甲' }]
    });
    assert.deepEqual(social.friends.map((friend) => friend.userId), ['f1', 'f2']);
    assert.equal(social.friends[0].image, 'https://example.test/a.png');
    assert.ok(social.friends[0].caption && social.friends[0].caption !== social.friends[1].caption, '熟悉程度写成文字');
    assert.equal(social.neighbors[0].userId, 'n1');
    assert.ok(social.neighbors[0].caption.includes('住民甲'));
    assert.ok(social.notice.includes('饭桶') && social.notice.includes('1'), '名字和一句口头禅没通过');
}

// 别人的小伙伴：原生推入页的取数、举报白名单，只屏蔽不打开举报
assert.ok(PROFILE_EVENTS.includes('loadRoom') && PROFILE_EVENTS.includes('reportUser'));
{
    // 原生 respond 只取名单里的模型：漏了 room 时别人的小伙伴页拿不到数据，一直显示加载失败
    const swift = readFileSync(new URL('../../../ios/App/App/NativeProfilePlugin.swift', import.meta.url), 'utf8');
    const list = swift.match(/static let responseModels = \[([^\]]*)\]/);
    assert.ok(list, 'Swift 有 responseModels 名单');
    assert.deepEqual([...list[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(), [...RESPONSE_MODELS].sort());
    assert.ok(swift.includes('for key in NativeProfilePlugin.responseModels'), 'respond 按名单转发');
}
assert.deepEqual(pickNativeProfileValues('loadRoom', { userId: 'u-2', date: '', filter: 'meets', extra: 1 }), { userId: 'u-2', date: null, filter: 'meets' });
assert.equal(pickNativeProfileValues('loadRoom', { date: '2026-11-24' }), null, '必须带住民编号');
assert.equal(pickNativeProfileValues('loadRoom', { userId: '../me', date: '' }), null);
assert.equal(pickNativeProfileValues('loadRoom', { userId: 'u-2', filter: 'secret' }), null);
assert.deepEqual(pickNativeProfileValues('reportUser', { userId: 'u-2', name: '住民甲', extra: 1 }), { userId: 'u-2', name: '住民甲' });
assert.equal(pickNativeProfileValues('reportUser', { name: '住民甲' }), null);
assert.deepEqual(pickNativeProfileValues('setBlocked', { blocked: true, userId: 'u-2', report: false }), { blocked: true, userId: 'u-2', report: false });
assert.deepEqual(pickNativeProfileValues('setBlocked', { blocked: true, userId: 'u-2', report: 'no' }), { blocked: true, userId: 'u-2' });
{
    assert.equal(buildOtherRoomNativeModel({ status: 'loading' }).loaded, false);
    const missing = buildOtherRoomNativeModel({ status: 'missing' });
    assert.ok(missing.loaded && missing.missing, '看不到时只说没有找到');
    assert.equal(missing.name, undefined);
    const other = buildOtherRoomNativeModel({
        status: 'ready', today: '2026-11-25', filter: 'all',
        day: {
            day: '2026-11-25', is_today: false, first_day: '2026-11-01', next_at: null,
            owner: { user_id: 'u2', name: '阿栗', owner_name: '住民甲', avatar: null, tags: ['夜猫子'], quirks: [{ id: 'q1', name: '吃饭前洗手' }], bond_level: 2 },
            people: [{ user_id: 'u2', name: '阿栗' }, { user_id: 'u1', name: '小满' }],
            events: [{ start_min: 720, end_min: 760, type: 'meet', who: ['u2', 'u1'], action: '阿栗和小满拼了桌', star: true,
                group: { kind: 'table', id: 7, place: { id: 9, name: '面馆' }, partner: { user_id: 'u1', name: '小满' } } }]
        }
    });
    assert.equal(other.name, '阿栗');
    assert.equal(other.avatar, 'companions/dinnerparty-bot/avatar.png');
    assert.ok(other.ownerLine.includes('住民甲'));
    assert.ok(other.bond, '有熟悉程度时写出来');
    assert.deepEqual(other.tags, ['夜猫子']);
    assert.deepEqual(other.quirks, ['吃饭前洗手']);
    const habits = Array.from({ length: 7 }, (_, index) => ({ id: `q${index}`, name: `习惯${index}` }));
    assert.equal(buildOtherRoomNativeModel({ status: 'ready', day: { owner: { name: '阿栗', quirks: habits }, events: [] } }).quirks.length, 6, '小习惯最多 6 个');
    assert.ok(other.labels.report && other.labels.block && other.labels.blockConfirm);
    assert.deepEqual(other.rows.map((row) => row.kind), ['segment', 'group', 'event']);
    assert.ok(other.rows[1].title.includes('小满') && other.rows[1].title.includes('面馆'));
    assert.deepEqual(other.rows[2].avatars.map((avatar) => avatar.userId), ['u2', 'u1']);
    // 拼桌之后小满换了角色：这一行里小满仍是那时的饭桶，阿栗按她那时的角色
    const fox = 'https://api.test/api/skins/packs/avatar/f';
    const later = buildOtherRoomNativeModel({
        status: 'ready', today: '2026-11-25', filter: 'all',
        day: {
            ...other.day,
            day: '2026-11-25', first_day: '2026-11-01',
            owner: { user_id: 'u2', name: '阿栗' },
            people: [{ user_id: 'u2', name: '阿栗', avatar: fox }, { user_id: 'u1', name: '小满', avatar: 'https://api.test/api/skins/packs/avatar/r' }],
            role_avatars: { fox, 'stick-figure': null },
            events: [{ start_min: 720, end_min: 760, type: 'meet', who: ['u2', 'u1'], roles: ['fox', 'stick-figure'], action: '阿栗和小满拼了桌', star: true,
                group: { kind: 'table', id: 7, place: { id: 9, name: '面馆' }, partner: { user_id: 'u1', name: '小满' } } }]
        }
    });
    assert.deepEqual(later.rows[2].avatars.map((avatar) => avatar.image), [fox, 'companions/dinnerparty-bot/avatar.png']);
    assert.deepEqual(later.rows[2].avatars.map((avatar) => avatar.userId), ['u2', 'u1'], '点头像仍推入对方的小伙伴页');
    assert.equal(other.satiety, undefined, '别人的小伙伴不带饱食度');
    assert.equal(buildOtherRoomNativeModel({ status: 'ready', day: { ...other, owner: { name: '阿栗' }, events: [], bond_level: null } }).bond, '');
}

// 2026-12-06 关注与搜索住民：事件白名单、视图模型、同好页的已关注与搜索请求
{
    assert.ok(['setFollowing', 'loadFollowing', 'searchUsers'].every((type) => PROFILE_EVENTS.includes(type)));
    assert.deepEqual(pickNativeProfileValues('setFollowing', { following: true }), { following: true });
    assert.deepEqual(pickNativeProfileValues('setFollowing', { following: false, userId: 'abc-123', extra: 1 }), { following: false, userId: 'abc-123' });
    assert.equal(pickNativeProfileValues('setFollowing', { following: 'yes' }), null);
    assert.equal(pickNativeProfileValues('setFollowing', { following: true, userId: 'bad id;' }), null);
    assert.deepEqual(pickNativeProfileValues('loadFollowing', { anything: 1 }), {});
    assert.deepEqual(pickNativeProfileValues('searchUsers', { scope: 'region', query: '杭州', other: 1 }), { scope: 'region', query: '杭州' });
    assert.equal(pickNativeProfileValues('searchUsers', { scope: 'tag', query: 'x' }), null);
    assert.equal(pickNativeProfileValues('searchUsers', { scope: 'name', query: 3 }), null);
    assert.equal(pickNativeProfileValues('searchUsers', { scope: 'name', query: 'x'.repeat(100) }).query.length, 64);

    const viewer = { id: 'viewer' };
    const base = { user: { id: 'target', username: '阿栗' } };
    const notFollowing = buildProfileViewModel({ ...base, relation: { can_block: true, can_follow: true, following: false } }, { currentUser: viewer, tokenPresent: true });
    assert.equal(notFollowing.canFollow, true);
    assert.equal(notFollowing.following, false);
    assert.equal(notFollowing.followSymbol, 'person.badge.plus');
    assert.equal(notFollowing.moreSymbol, 'ellipsis');
    assert.ok(notFollowing.labels.follow && notFollowing.labels.unfollow && notFollowing.labels.more);
    const followingView = buildProfileViewModel({ ...base, relation: { can_block: true, can_follow: true, following: true } }, { currentUser: viewer, tokenPresent: true });
    assert.equal(followingView.following, true);
    assert.equal(followingView.followSymbol, 'person.badge.minus');
    const blockedView = buildProfileViewModel({ ...base, relation: { can_block: true, blocked: true, can_follow: false, following: false } }, { currentUser: viewer, tokenPresent: true });
    assert.equal(blockedView.canFollow, false, '屏蔽着 Ta 时菜单里没有关注');
    assert.equal(blockedView.blockSymbol, 'person.crop.circle.badge.checkmark');
    const oldBackend = buildProfileViewModel({ ...base, relation: { can_block: true } }, { currentUser: viewer, tokenPresent: true });
    assert.equal(oldBackend.canFollow, false, '旧后端没有 can_follow：不显示关注');
    const selfView = buildProfileViewModel({ user: { id: 'viewer' }, relation: { self: true, can_follow: true, following: true } }, { currentUser: viewer, tokenPresent: true });
    assert.equal(selfView.canFollow, false);
    assert.equal(selfView.following, false);
}
{
    const {
        communitySearchQuery, communitySearchNote, personMeta, buildPersonRow, followingEmptyState, communityLabels
    } = await import('../../../src/profile/communityViewModel.js');
    assert.deepEqual(communitySearchQuery('name', '  '), { q: '', ready: false, tooShort: false });
    assert.deepEqual(communitySearchQuery('name', ' 灵 '), { q: '灵', ready: true, tooShort: false });
    assert.equal(communitySearchQuery('name', 'ＹＵＹＵＫＯ').q, 'YUYUKO', '全角先规范化');
    assert.deepEqual(communitySearchQuery('region', '市'), { q: '市', ready: false, tooShort: true });
    assert.equal(communitySearchQuery('region', '杭').ready, false);
    assert.equal(communitySearchQuery('region', '杭州市').ready, true);
    assert.equal(communitySearchQuery('region', '浙江省').ready, true);
    assert.equal([...communitySearchQuery('name', '🍜'.repeat(40)).q].length, 32, '按码位截到 32 个字');
    assert.equal(personMeta({ city: '杭州市', following: true }), '杭州市 · 已关注');
    assert.equal(personMeta({ city: '杭州市', following: true }, { badge: false }), '杭州市');
    assert.equal(personMeta({ city: null }), '还没有定位记录');
    const row = buildPersonRow({ id: 7, username: '', has_avatar: false, city: '上海市' }, { backendUrl: 'https://api.example.com' });
    assert.equal(row.id, '7');
    assert.equal(row.name, '住民', '没有住民名时用兜底名');
    assert.equal(row.avatarURL, 'https://api.example.com/users/7/avatar?fallback=default');
    assert.ok(followingEmptyState().title && followingEmptyState().hint);
    assert.equal(communitySearchNote({ status: 'ready', results: [] }), '没有找到符合的住民');
    assert.equal(communitySearchNote({ status: 'ready', results: [{}], truncated: true }), '只显示前 20 位，换个更具体的关键词试试');
    assert.equal(communitySearchNote({ status: 'ready', results: [{}], truncated: false }), '');
    assert.equal(communitySearchNote({ status: 'tooShort' }), '地区至少输入 2 个字');
    assert.equal(communitySearchNote({ status: 'error', error: '请求太频繁' }), '请求太频繁');
    const labels = communityLabels();
    for (const key of ['tabFollowing', 'viewSearch', 'searchScopeName', 'searchScopeRegion', 'searchPlaceholderName', 'searchPlaceholderRegion', 'searchHint', 'searchClear']) {
        assert.ok(labels[key], `原生同好页文案 ${key}`);
    }

    const sent = [];
    const controller = (await import('../../../src/profile/communityViewModel.js')).createCommunityController({
        backendUrl: 'https://api.example.com', getToken: () => 'tok', getUser: () => null, publishMapConsent: () => {},
        request: async (base, token, path) => {
            sent.push(path);
            if (path === '/api/community/following') return { following: [{ id: 'f1', username: '小满', city: '杭州市', following: true }] };
            if (path.startsWith('/api/community/search?')) return { results: [{ id: 's1', username: '阿栗', city: null, following: true }], truncated: true };
            throw new Error(`unexpected ${path}`);
        }
    });
    const following = (await controller.loadFollowing()).following;
    assert.equal(following.status, 'ready');
    assert.equal(following.people[0].meta, '杭州市', '已关注列表不再标「已关注」');
    assert.equal(following.empty, null);
    const search = (await controller.search({ scope: 'region', query: '杭州' })).search;
    assert.equal(sent.at(-1), '/api/community/search?scope=region&q=%E6%9D%AD%E5%B7%9E');
    assert.equal(search.status, 'ready');
    assert.equal(search.people[0].meta, '还没有定位记录 · 已关注');
    assert.equal(search.note, '只显示前 20 位，换个更具体的关键词试试');
    assert.equal(search.query, '杭州');
    const before = sent.length;
    const short = (await controller.search({ scope: 'region', query: '市' })).search;
    assert.equal(short.status, 'tooShort');
    assert.equal(sent.length, before, '太短的地区词不发请求');
    assert.equal((await controller.search({ scope: 'name', query: '' })).search.status, 'idle');
    const failing = (await import('../../../src/profile/communityViewModel.js')).createCommunityController({
        backendUrl: '', getToken: () => 'tok', getUser: () => null, publishMapConsent: () => {},
        request: async () => { throw new Error('请求太频繁'); }
    });
    assert.deepEqual((await failing.loadFollowing()).following, { status: 'error', error: '请求太频繁', people: [], empty: null });
    assert.equal((await failing.search({ scope: 'name', query: '阿' })).search.note, '请求太频繁');

    // Swift 的同好页与主页菜单读这些字段：改名时两边一起改
    const swift = readFileSync(new URL('../../../ios/App/App/NativeProfilePlugin.swift', import.meta.url), 'utf8');
    for (const needle of ['"setFollowing"', '"loadFollowing"', '"searchUsers"', 'object["canFollow"]', 'object["following"]', 'object["followSymbol"]',
        '?["following"] as? JSObject', '?["search"] as? JSObject', 'search["note"]', 'case neighbors, following, settings', 'case list, map, search']) {
        assert.ok(swift.includes(needle), `Swift 里有 ${needle}`);
    }
}

console.log('Native profile session tests passed.');
