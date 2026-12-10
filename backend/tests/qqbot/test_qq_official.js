const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { EventEmitter } = require('node:events');
const { startQQBotNumericFixture } = require('../helpers/qqBotNumericFixture');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-official-'));
Object.assign(process.env, {
    DB_FILE: path.join(dir, 'test.sqlite'), LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false',
    PLACE_MODERATION_ENABLED: 'false', DEEPSEEK_API_KEY: '', SILICONFLOW_API_KEY: ''
});

const { db, init } = require('../../infrastructure/database');
const { OfficialClient } = require('../../modules/qqbot/official/client');
const { createEvents, createLocationFinder, parseOfficialMessage } = require('../../modules/qqbot/official/events');
const bindings = require('../../modules/qqbot/official/bindings');
const { load } = require('../../modules/qqbot/official/config');
const { createResponder, randomPickMessage, md } = require('../../modules/qqbot/official/messages');
const { createPushDelivery } = require('../../modules/qqbot/official/pushes');
const { NotificationWorker } = require('../../modules/qqbot/runtime/notificationWorker');
const botConfig = require('../../modules/qqbot/runtime/config');
const officialConfig = require('../../modules/qqbot/official/config');
const { enqueuePlaceCreatedNotifications } = require('../../modules/places/services/placeNotifications');
const { createAmapSearch } = require('../../modules/maps/services/amapSearch');
const { startOfficialBot } = require('../../modules/qqbot/official');
const { startQQBot } = require('../../modules/qqbot/runtime');
const sql = db._raw;
const config = load({ QQ_OFFICIAL_ENABLED: 'true', QQ_OFFICIAL_APP_ID: 'fixture-app', QQ_OFFICIAL_APP_SECRET: 'fake',
    QQ_OFFICIAL_GROUP_MAP: '30001:group-openid,30002:second-group', QQ_OFFICIAL_COMMAND_GROUP_IDS: '30001,30002',
    QQ_BOT_SYNC_GROUP_IDS: '30001', QQ_OFFICIAL_VERIFY_GROUP_LABEL: '验证群' });
const group = config.groups.get('30001');
const logger = { info() {}, warn() {}, error() {} };
const user = (id, qq) => sql.prepare('INSERT INTO User(id, username, password, qq) VALUES (?, ?, ?, ?)').run(id, id, 'x', qq);

async function testGateway() {
    const sockets = [];
    const requests = [];
    const logs = [];
    let pushDenied = false;
    class FakeSocket {
        constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
        send(raw) { this.sent.push(JSON.parse(raw)); }
        close(code = 1000) { this.onclose?.({ code }); }
        frame(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
    }
    const fetchImpl = async (url, options) => {
        requests.push({ url, ...options, body: options.body && JSON.parse(options.body) });
        if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'fake-token', expires_in: '7200' });
        if (url.endsWith('/gateway')) return Response.json({ url: 'wss://fixture.invalid/' });
        if (url.endsWith('/files')) return Response.json({ file_info: 'fake-file' });
        if (url.endsWith('/messages') && !pushDenied) return Response.json({ id: 'fake-message' });
        if (url.endsWith('/messages')) return Response.json({ code: 40034105, message: '主动消息失败, 无权限', trace_id: 'fixture-trace' }, { status: 400 });
        throw new Error('Unexpected REST request');
    };
    const waitFor = async (match) => {
        for (let n = 0; n < 100; n++) {
            if (match()) return;
            await delay(5);
        }
        assert.fail('fake gateway timed out');
    };
    const client = new OfficialClient({ appId: 'app', appSecret: 'secret', fetchImpl, WebSocketImpl: FakeSocket, reconnectMs: 1,
        logger: { warn: (name, fields) => logs.push({ name, ...fields }) } });
    const hello = { op: 10, d: { heartbeat_interval: 5000 } };
    client.start();
    try {
        await waitFor(() => sockets[0]);
        sockets[0].frame(hello);
        await waitFor(() => sockets[0].sent.length);
        assert.deepEqual(sockets[0].sent[0], { op: 2, d: { token: 'QQBot fake-token',
            intents: (1 << 24) | (1 << 25) | (1 << 26), shard: [0, 1], properties: {} } });
        sockets[0].close(4014);
        await waitFor(() => sockets[1]);
        sockets[1].frame(hello);
        await waitFor(() => sockets[1].sent.length);
        assert.equal(sockets[1].sent[0].d.intents, (1 << 25) | (1 << 26));
        sockets[1].frame({ op: 0, t: 'READY', d: { session_id: 'session' }, s: 7 });
        assert.equal(client.connected, true);
        sockets[1].frame({ op: 7 });
        assert.equal(client.connected, false);
        await waitFor(() => sockets[2]);
        sockets[2].frame(hello);
        await waitFor(() => sockets[2].sent.length);
        assert.deepEqual(sockets[2].sent[0], { op: 6, d: { token: 'QQBot fake-token', session_id: 'session', seq: 7 } });
        sockets[2].frame({ op: 0, t: 'RESUMED', s: 8 });
        sockets[2].frame({ op: 1 });
        assert.deepEqual(sockets[2].sent.at(-1), { op: 1, d: 8 });
        sockets[2].frame({ op: 9, d: false });
        await waitFor(() => sockets[3]);
        sockets[3].frame(hello);
        await waitFor(() => sockets[3].sent.length);
        assert.equal(sockets[3].sent[0].op, 2);
        sockets[3].close(4914);
        assert.equal(client.stopped, true);
        assert.deepEqual(requests[0].body, { appId: 'app', clientSecret: 'secret' });
        assert.equal(requests[1].headers.Authorization, 'QQBot fake-token');
        assert.equal(requests[1].headers['X-Union-Appid'], 'app');

        client.refreshAt = Date.now() - 1;
        await client.sendImage(group, 'https://example.test/card.jpg', { msg_id: 'm', msg_seq: 1 });
        assert.ok(requests.at(-3).url.endsWith('/app/getAppAccessToken'));
        assert.deepEqual(requests.at(-2).body, { file_type: 1, url: 'https://example.test/card.jpg', srv_send_msg: false });
        assert.deepEqual(requests.at(-1).body, { msg_type: 7, media: { file_info: 'fake-file' }, msg_id: 'm', msg_seq: 1 });
        pushDenied = true;
        await assert.rejects(client.sendGroup(group, { msg_type: 0, content: 'reminder' }),
            { code: 'push_disabled', message: '群主未打开主动推送' });
        assert.equal(logs.at(-1).trace_id, 'fixture-trace');
    } finally {
        client.stop();
    }
}

async function testEvents() {
    let clock = Date.now();
    let sequence = 0;
    const sent = [];
    const calls = [];
    const recalls = [];
    const client = {
        async ack(id, code) { sent.push({ ack: id, code }); },
        async sendGroup(groupOpenid, payload) { sent.push({ groupOpenid, ...payload }); return { id: `out-${sent.length}` }; },
        async recallGroup(groupOpenid, messageId) { recalls.push(messageId); }
    };
    const budget = { reserve(source) { calls.push(source); } };
    const search = createAmapSearch({ budget, key: () => 'fake-key', fetchImpl: async (uri) => {
        const url = new URL(uri);
        const name = url.searchParams.get('keywords');
        calls.push([name, url.searchParams.get('city')]);
        return Response.json({ status: '1', pois: name === '无此店' ? [] : [{ name, location: '113.4,23.05', address: '测试路1号', cityname: '广州市' }] });
    } });
    const handle = createEvents({ client, config, logger, now: () => new Date(clock), findLocation: createLocationFinder(search) });
    const send = (content, openid, role = 'member', overrides = {}, type = 'GROUP_AT_MESSAGE_CREATE') => handle({
        t: type, d: { id: `msg-${++sequence}`, group_openid: group, content,
            author: { member_openid: openid, member_role: role, member_nickname: '申请住民' }, ...overrides }
    });
    const click = (approval, openid, id, eventId = 'button-event') => handle({ t: 'INTERACTION_CREATE', id: eventId, d: {
        id: `click-${++sequence}`, group_openid: group, group_member_openid: openid,
        data: { resolved: { button_data: `bind:${approval}:${id}` } }
    } });
    const issue = (qq, purpose = 'register') => bindings.issueReverse({ qq, purpose, now: clock, checkEligibility() {} });
    const read = (challenge) => bindings.readReverse(challenge.challengeId, challenge.pollToken, clock);

    assert.equal(parseOfficialMessage('GROUP_MESSAGE_CREATE', { msg_elements: [{ message_type: 103, data: { message_id: 'q' } }] }).replyId, 'q');
    await send('/帮助', 'new', 'member', { group_openid: 'unmapped-group' });
    assert.equal(sent.length, 0);
    assert.ok(sql.prepare("SELECT 1 FROM QQBotSeenGroup WHERE group_openid = 'unmapped-group'").get());
    const locationEvent = { message_type: 3, ark_data: { ark_type: 'map', fields: { desc: '食堂', address: '广州' } } };
    const quotedEvent = { message_reference: { message_id: 'someone-elses-message' } };
    await send('', 'new', 'member', locationEvent, 'GROUP_MESSAGE_CREATE');
    await send('这是回复给其他住民的', 'new', 'member', quotedEvent, 'GROUP_MESSAGE_CREATE');
    assert.equal(sent.length, 0, 'unaddressed location cards and quotes from an unbound member stay silent');
    await send('', 'new', 'member', { ...locationEvent, mentions: [{ is_you: true }] }, 'GROUP_MESSAGE_CREATE');
    assert.equal(sent.at(-1).content, bindings.COPY.bindRequired);
    await send('/随机', 'new', 'member', quotedEvent, 'GROUP_MESSAGE_CREATE');
    assert.equal(sent.at(-1).content, bindings.COPY.bindRequired);
    await send('/随机', 'new');
    assert.equal(sent.at(-1).content, bindings.COPY.bindRequired);
    await send('<@bot> /帮助', 'new', 'member', { id: 'duplicate', mentions: [{ is_you: true }] }, 'GROUP_MESSAGE_CREATE');
    assert.match(sent.at(-1).content, /拿绑定码/);
    const alreadySent = sent.length;
    await send('/帮助', 'new', 'member', { id: 'duplicate' });
    assert.equal(sent.length, alreadySent);

    // An unbound registration is asked to bind first; `/绑定 QQ号` becomes a review.
    // Admin authorization is enforced on both paths.
    const registration = issue('234567');
    await send(registration.command, 'new', 'member', { group_openid: 'second-group' });
    assert.equal(read(registration).status, 'waiting');
    await send(registration.command, 'new');
    assert.equal(sent.filter((item) => item.content).at(-1).content, bindings.COPY.bindFirst);
    assert.equal(read(registration).status, 'waiting');
    await send('/绑定 234567', 'new');
    const card = sent.filter((item) => item.markdown).at(-1);
    const binding = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = 'new'").get();
    assert.match(card.markdown.content, /QQ 绑定核对/);
    assert.deepEqual(card.keyboard.content.rows[0].buttons.map((b) => b.action.permission.type), [1, 1]);
    assert.equal(card.msg_seq, 1);
    assert.ok(binding.card_message_id);
    await click('approve', 'unknown-role', binding.id);
    assert.equal(sent.at(-2).code, 5);
    assert.equal(sent.at(-1).content, bindings.COPY.forbidden);
    await send(`/通过 ${binding.id}`, 'ordinary-member');
    assert.equal(sent.at(-1).content, bindings.COPY.forbidden);
    await send(`/通过 ${binding.id}`, 'new', 'owner');
    assert.equal(sent.at(-1).content, bindings.COPY.selfReview);
    clock += 23 * 3600000;
    await send('群里平时的消息', 'reviewer', 'admin', {}, 'GROUP_MESSAGE_CREATE');
    await click('approve', 'reviewer', binding.id);
    assert.equal(sent.at(-2).code, 0);
    assert.equal(sent.at(-1).event_id, 'button-event');
    assert.match(sent.at(-1).content, /已确认/);
    assert.equal(sql.prepare('SELECT status FROM QQBotBinding WHERE id = ?').get(binding.id).status, 'verified');
    assert.ok(sql.prepare("SELECT 1 FROM QQWhitelist WHERE qq = '234567'").get());
    const audit = sql.prepare("SELECT details FROM AdminAudit WHERE action = 'qq-binding-approve'").get();
    assert.equal(JSON.parse(audit.details).decided_by_openid, 'reviewer');
    const matching = issue('234567');
    await send(matching.command, 'new');
    assert.equal(sent.at(-1).content, bindings.COPY.verified);
    assert.equal(read(matching).status, 'verified');
    for (let attempt = 0; attempt < bindings.LIMITS.misses; attempt++) {
        await send('/验证 无效码', 'guessing');
        assert.equal(sent.at(-1).content, bindings.COPY.invalidCode);
    }
    await send('/验证 无效码', 'guessing');
    assert.equal(sent.at(-1).content, bindings.COPY.tooManyMisses);
    const settingEvent = { t: 'INTERACTION_CREATE', d: { id: 'settings', group_openid: group, type: 20, data: { type: 2001 } } };
    await handle(settingEvent);
    assert.deepEqual(sent.at(-1), { ack: 'settings', code: 0 });

    // Regenerating a bind code cancels the previous one. A group command cannot replace a verified binding.
    user('resident', '245678');
    const old = bindings.issueBindCode('resident', clock);
    const fresh = bindings.issueBindCode('resident', clock);
    await send(old.command, 'resident-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.invalidCode);
    await send(fresh.command, 'resident-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.bindSuccess);
    assert.equal(sql.prepare("SELECT qq_openid FROM User WHERE id = 'resident'").get().qq_openid, 'resident-openid');
    await send('/绑定 245678', 'resident-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.bound);
    await send('/绑定 245678', 'other');
    assert.equal(sent.at(-1).content, bindings.COPY.conflict);
    await send('/绑定 222222', 'resident-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.conflict);

    const reset = issue('245678', 'reset_password');
    await send(`/验证 ${reset.code}`, 'resident-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.invalidCode);
    // 'new' is bound to another QQ: the reply says the numbers differ instead of asking to bind.
    await send(reset.command, 'new');
    assert.equal(sent.at(-1).content, bindings.COPY.qqMismatch);
    await send(reset.command, 'resident-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.resetVerified);
    assert.match(read(reset).verificationCode, /^\d{6}$/);

    // Real command entry points and SQLite drafts, with AMap and numeric HTTP fixtures.
    await send('/随机中心 23.05,113.4 测试中心', 'resident-openid', 'admin');
    assert.ok(sql.prepare("SELECT 1 FROM QQBotGroupRandomCenter WHERE group_id = '30001'").get());
    await send('/添加地点', 'resident-openid');
    await send('广州 无此店', 'resident-openid');
    assert.match(sent.at(-1).content, /没有找到/);
    await send('', 'resident-openid', 'member', { message_type: 3, ark_data: { ark_type: 'map',
        fields: { desc: '第一家店', address: '广东省广州市番禺区' } } });
    assert.deepEqual(calls.at(-1), ['第一家店', '广州市']);
    assert.match(sent.at(-1).content, /按名称和地址找到：第一家店/);
    await send('广州 第二家店', 'resident-openid');
    let draft = sql.prepare('SELECT * FROM QQBotDraft').get();
    assert.deepEqual([draft.chat_id, JSON.parse(draft.fields).location_name, draft.step], ['30001', '第二家店', 'name']);
    assert.ok(JSON.parse(draft.bot_message_ids).length);
    await send('/店名 官方测试店', 'resident-openid');
    await send('/描述 这家店的烧鹅外脆里嫩而且米饭分量十足', 'resident-openid');
    await send('/提交', 'resident-openid');
    draft = sql.prepare('SELECT * FROM QQBotDraft').get();
    await send('确认提交', 'resident-openid', 'member', { message_reference: { message_id: draft.preview_message_id } }, 'GROUP_MESSAGE_CREATE');
    assert.ok(sql.prepare("SELECT 1 FROM Place WHERE name = '官方测试店'").get());
    await send('/定位', 'resident-openid');
    await send('广州 个人中心', 'resident-openid');
    assert.match(sent.at(-1).content, /已记录你的位置/);
    assert.ok(sql.prepare("SELECT 1 FROM UserLastLocation WHERE user_id = 'resident'").get());

    const add = sql.prepare('INSERT INTO Place (name, latitude, longitude, creator_id) VALUES (?, 23.05, 113.4, ?)');
    for (let i = 1; i <= 5; i++) add.run(`随机候选${i}`, 'resident');
    await send('/查询 官方测试店', 'resident-openid');
    assert.match(sent.at(-1).markdown.content, /在饭联地图查看/);
    // A place without photos gets no picture at all, never the site icon.
    assert.doesNotMatch(sent.at(-1).markdown.content, /!\[/);
    assert.deepEqual([sent.at(-2).msg_seq, sent.at(-1).msg_seq], [1, 2]);
    clock += 4000;
    // `/随机` is one markdown message: full description, picture and a tappable map link.
    const beforeRandom = sent.length;
    await send('/随机', 'resident-openid');
    assert.equal(sent.length - beforeRandom, 1);
    assert.match(sent.at(-1).markdown.content, /随机推荐/);
    assert.match(sent.at(-1).markdown.content, /\[在饭联地图查看\]\(https:/);
    assert.match(sent.at(-1).markdown.content, /换一家：\/随机/);
    assert.doesNotMatch(sent.at(-1).markdown.content, /!\[/);
    {
        // Only photos stored by the site become a picture (the card endpoint would redirect others to the icon).
        const oss = { OSS_PUBLIC_BASE_URL: process.env.OSS_PUBLIC_BASE_URL, OSS_PREFIX: process.env.OSS_PREFIX };
        Object.assign(process.env, { OSS_PUBLIC_BASE_URL: 'https://img.example.test', OSS_PREFIX: 'food' });
        const pick = (images) => randomPickMessage({ place: { id: 9, name: '照片店', exterior_images: JSON.stringify(images), menu_images: '[]' },
            distanceKm: 1, centerSource: 'group', centerLabel: '测试中心' }).payload.markdown.content;
        assert.match(pick(['https://img.example.test/food/a.jpg']), /!\[照片店 #300px #300px\]\(https?:[^)]*\/p\/9\/card-[0-9a-f]{8}\.jpg\)/);
        assert.doesNotMatch(pick(['https://elsewhere.example.test/a.jpg']), /!\[/);
        assert.doesNotMatch(pick([]), /!\[/);
        for (const [key, value] of Object.entries(oss)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }

    const confirmed = bindings.verifiedByOpenid('resident-openid');
    bindings.decide({ id: confirmed.id, action: 'revoke', actor: { via: 'web', userId: 'reviewer-website' }, now: clock });
    assert.equal(sql.prepare("SELECT qq_openid FROM User WHERE id = 'resident'").get().qq_openid, null);
    assert.equal(read(reset).status, 'cancelled');
    await send(bindings.issueBindCode('resident', clock).command, 'another-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.bindSuccess);

    const expired = issue('345678');
    await send(expired.command, 'expiring');
    await send('/绑定 345678', 'expiring');
    clock += 24 * 3600000 + 1;
    bindings.housekeeping(clock);
    assert.equal(read(expired).status, 'expired');
    assert.equal(sql.prepare("SELECT status FROM QQBotBinding WHERE openid = 'expiring'").get().status, 'expired');

    // Messages carrying a code are recalled after the reply; `/绑定 QQ号` stays for the admin to check.
    const recallCheck = issue('356789');
    const beforeRecall = recalls.length;
    await send(recallCheck.command, 'recall-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.bindFirst);
    assert.equal(recalls.length, beforeRecall + 1);
    assert.equal(recalls.at(-1), `msg-${sequence}`);
    await send('/绑定 356789', 'recall-openid');
    assert.equal(recalls.length, beforeRecall + 1);
    user('recall-resident', '356790');
    await send(bindings.issueBindCode('recall-resident', clock).command, 'recall-resident-openid');
    assert.equal(sent.at(-1).content, bindings.COPY.bindSuccess);
    assert.equal(recalls.length, beforeRecall + 2);

    // `!` commands belong to the NapCat bot: ignored, with one hint only when the official bot is @-mentioned.
    const beforeBang = sent.length;
    await send('!查询 官方测试店', 'recall-resident-openid', 'member', {}, 'GROUP_MESSAGE_CREATE');
    assert.equal(sent.length, beforeBang);
    await send('<@bot> !查询 官方测试店', 'recall-resident-openid', 'member', { mentions: [{ is_you: true }] }, 'GROUP_MESSAGE_CREATE');
    assert.equal(sent.at(-1).content, bindings.COPY.slashOnly);
    assert.equal(sent.length, beforeBang + 1);
}

async function testPushes() {
    process.env.QQ_BOT_PUSH_TRANSPORT = 'official';
    officialConfig.setForTesting(config);
    const flags = botConfig.get();
    const add = sql.prepare('INSERT INTO Place(name, latitude, longitude, description, category, per_person_cost) VALUES (?, 23.05, 113.4, ?, ?, ?)');
    const ids = Array.from({ length: 12 }, (_, i) => add.run(`推送店${i + 1}`, '描述摘要', '粤菜', 28).lastInsertRowid);
    assert.equal(enqueuePlaceCreatedNotifications(ids), 12, 'enqueue works with NapCat disabled');
    sql.prepare("UPDATE QQBotNotification SET status = 'skipped' WHERE place_id NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
    sql.exec("UPDATE QQBotNotification SET created_at = '2026-01-01T12:10:00.000Z', next_attempt_at = '2026-01-01T12:10:00.000Z'");
    const payloads = [];
    const client = { connected: true, async sendGroup(target, payload) {
        assert.equal(target, group);
        payloads.push(payload);
        if (payloads.length === 2) throw Object.assign(new Error('断线'), { outcomeUnknown: true });
        return { id: 'batch-one' };
    } };
    let now = new Date('2026-01-01T12:29:59.000Z');
    const delivery = createPushDelivery(client, config);
    const worker = new NotificationWorker({ client, getConfig: () => flags, logger, now: () => now, resolveRegions: async () => {}, delivery });
    await worker.runOnce();
    assert.equal(payloads.length, 0);
    now = new Date('2026-01-01T12:30:00.000Z');
    await worker.runOnce();
    assert.deepEqual(payloads.map((payload) => (payload.markdown.content.match(/\[推送店/g) || []).length), [10, 2]);
    assert.ok(payloads.every((payload) => payload.msg_type === 2 && !payload.msg_id));
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM QQBotNotification WHERE status = 'sent' AND message_id = 'batch-one'").get().n, 10);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM QQBotNotification WHERE status = 'unknown' AND transport = 'official'").get().n, 2);
    const diary = { title: '日记', summary: '摘录', public_id: 'test', media_ids: ['a', 'b', 'c', 'd'] };
    const link = 'https://example.test/?diary=test';
    const deliveryForApi = (apiUrl) => createPushDelivery(client, load({
        QQ_OFFICIAL_GROUP_MAP: '30001:group-openid', QQ_BOT_PUBLIC_API_URL: apiUrl
    }));
    for (const apiUrl of ['', 'http://api.example.test/backend', 'https://127.0.0.1/backend']) {
        await deliveryForApi(apiUrl).sendDiary('30001', diary, link);
        assert.equal(payloads.at(-1).markdown.content, `# 日记\n\n摘录\n\n[查看完整日记](${link})`);
    }
    await deliveryForApi('https://api.example.test/backend/').sendDiary('30001', diary, link);
    const post = payloads.at(-1).markdown.content;
    assert.deepEqual([...post.matchAll(/!\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1]), [
        'https://api.example.test/backend/api/public/journeys/test/media/a',
        'https://api.example.test/backend/api/public/journeys/test/media/b',
        'https://api.example.test/backend/api/public/journeys/test/media/c'
    ]);
    await delivery.sendMeal('30001', '该吃饭了');
    assert.deepEqual(payloads.at(-1), { msg_type: 0, content: '该吃饭了' });

    const replies = [];
    const fallback = createResponder({ async sendGroup(_, payload) {
        replies.push(payload);
        if (payload.msg_id) throw new Error('msg_id expired');
        return { id: 'active' };
    } }, logger, group, { msg_id: 'expired' });
    await fallback({ payload: { msg_type: 0, content: '回复' } });
    assert.deepEqual(replies.map((p) => [p.msg_id, p.msg_seq]), [['expired', 1], [undefined, undefined]]);
}

function testPushTransportSelection() {
    class LocalSocket extends EventTarget {
        close() {}
    }
    const actual = globalThis.WebSocket;
    globalThis.WebSocket = LocalSocket;
    botConfig.setForTesting({ enabled: true, accessToken: 'fake', selfId: '50001', wsUrl: 'ws://fake',
        publicWebUrl: 'https://example.test', whitelist: { mode: 'off', groupIds: [], intervalMs: 3600000 } });
    const createClient = () => Object.assign(new EventEmitter(), { connected: false, start() {}, stop() {} });
    try {
        for (const mode of ['official', 'napcat']) {
            process.env.QQ_BOT_PUSH_TRANSPORT = mode;
            const napcat = startQQBot();
            const official = startOfficialBot({ settings: config, createClient });
            try {
                assert.ok(napcat.memberSync);
                assert.equal(!!napcat.worker, mode === 'napcat');
                assert.equal(!!napcat.mealReminder, mode === 'napcat');
                assert.equal(!!official.worker, mode === 'official');
                assert.equal(!!official.mealReminder, mode === 'official');
            } finally {
                official.stop();
                napcat.stop();
            }
        }
    } finally {
        globalThis.WebSocket = actual;
    }
}

async function testGatewayErrorLogging() {
    const warnings = [];
    const client = new OfficialClient({
        appId: 'fixture-app',
        appSecret: 'fixture-app-secret',
        logger: { warn(message, fields) { warnings.push(fields); } },
        fetchImpl: async (url) => url.endsWith('/gateway')
            ? Response.json({ url: 'wss://fixture.invalid/' })
            : Response.json({ access_token: 'fixture-access-token', expires_in: 7200 }),
        WebSocketImpl: class {
            constructor() {
                throw new Error('握手失败 fixture-app-secret fixture-access-token');
            }
        }
    });
    client.stopped = false;
    try {
        await client.connect();
        const failure = warnings.find((fields) => fields.event === 'qqbot.official.connect_failed');
        assert.ok(failure?.error instanceof Error);
        assert.match(failure.error.message, /握手失败/);
        assert.doesNotMatch(failure.error.message, /fixture-app-secret|fixture-access-token/);
        assert.doesNotMatch(failure.error.stack, /fixture-app-secret|fixture-access-token/);
    } finally {
        client.stop();
    }
}

// Verify groups come from the whitelist source groups that the official bot is mapped in;
// the old QQ_OFFICIAL_VERIFY_GROUP_IDS is only reported, never read.
function testVerifyGroupsFromSyncGroups() {
    const settings = load({ QQ_OFFICIAL_GROUP_MAP: '30001:a,30002:b', QQ_BOT_SYNC_GROUP_IDS: '30001,39999',
        QQ_OFFICIAL_VERIFY_GROUP_IDS: '30002' });
    assert.deepEqual(settings.verifyGroupIds, ['30001']);
    assert.equal(settings.legacyVerifyGroupIds, true);
    assert.equal(load({ QQ_OFFICIAL_GROUP_MAP: '30001:a', QQ_BOT_SYNC_GROUP_IDS: '30001' }).legacyVerifyGroupIds, false);
}

// QQ renders \( … \) and \[ … \] as LaTeX math, so markdown text must never contain them.
function testMarkdownBrackets() {
    assert.equal(md('阿甘锅盔(泰盛广场店)'), '阿甘锅盔（泰盛广场店）');
    assert.equal(md('[限定] 套餐'), '［限定］ 套餐');
    assert.equal(md('a*b_c'), 'a\\*b\\_c');
}

async function main() {
    init();
    testVerifyGroupsFromSyncGroups();
    testMarkdownBrackets();
    botConfig.setForTesting({ enabled: false, ai: { enabled: false }, publicWebUrl: 'https://example.test',
        notify: { enabled: true, groupIds: ['30001'] } });
    const numeric = await startQQBotNumericFixture();
    try {
        await testGateway();
        await testEvents();
        await testPushes();
        testPushTransportSelection();
        await testGatewayErrorLogging();
        console.log('QQ official tests passed: gateway, REST, dedupe, binding review, reverse challenges, commands, AMap and batched pushes.');
    } finally {
        await numeric.close();
    }
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});
