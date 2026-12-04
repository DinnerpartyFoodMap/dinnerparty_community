const { db } = require('../../../infrastructure/database');
const { createAmapSearch } = require('../../maps/services/amapSearch');
const { parseCommand } = require('../runtime/messageParser');
const { normalizeQQ } = require('../runtime/qqIdentity');
const commands = require('../runtime/commands');
const conversation = require('../runtime/placeConversation');
const bindings = require('./bindings');
const napcatMatch = require('./napcatMatch');
const messages = require('./messages');
const { safeOfficialError } = require('./client');

const sql = db._raw;
const GROUP_EVENTS = new Set(['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE']);
const SPECIAL = /^(?:[!！])\s*(找回密码|绑定|验证|通过|驳回)(?:\s*(.*))$/u;
// `!` commands belong to the NapCat bot while both run; the official bot only takes `/`.
const OFFICIAL_HELP = [
    '饭桶 Bot 帮助（指令以 / 开头）：',
    '',
    '/查询 关键词：查询已有地点',
    '/随机：随机推荐 5 km 内的地点',
    '/添加地点：添加地点',
    '/定位：记录你的位置，作为随机推荐的中心',
    '/随机中心：查看本群的随机中心（群主 / 管理员可设置）',
    '',
    '第一次用，先绑定 QQ（二选一，@我 发送）：',
    '/绑定 绑定码：在网站「住民设置 → QQ 机器人」拿绑定码，马上生效',
    '/绑定 你的QQ号：等群管理员核对，通过后才能用上面的指令',
    '',
    '添加地点时发送店名、描述，请 @我。'
].join('\n');

function parseOfficialMessage(type, data) {
    const elements = Array.isArray(data.msg_elements) ? data.msg_elements : [];
    const map = [data, ...elements].find((item) => item?.ark_data?.ark_type === 'map');
    const fields = map?.ark_data?.fields;
    const rawText = String(data.content || '').replace(/<@!?[^>\s]+>/g, '').trim().replace(/^\//, '!');
    const quote = elements.find((item) => Number(item?.message_type) === 103);
    const reference = data.message_reference;
    const replyId = reference?.message_id ?? quote?.message_id ?? quote?.data?.message_id ?? quote?.reply_data?.message_id;
    return {
        text: rawText.replace(/\s+/g, ' '), rawText,
        atSelf: type === 'GROUP_AT_MESSAGE_CREATE' || (Array.isArray(data.mentions) && data.mentions.some((m) => m?.is_you === true)),
        replyId: typeof replyId === 'string' || typeof replyId === 'number' ? String(replyId) : null,
        quote,
        reference,
        location: fields && {
            name: String(fields.desc || '').trim().slice(0, 100),
            address: String(fields.address || '').trim().slice(0, 250), needsGeocode: true
        },
        hasMedia: !!data.attachments?.length
    };
}

function createLocationFinder(search = createAmapSearch()) {
    return async ({ name, address = '', city = '' }) => {
        if (!name) return null;
        // Prefer the explicit city, then municipalities, then the prefecture following the province.
        const cityFromAddress = /^(北京市|天津市|上海市|重庆市)/.exec(address)?.[1] ||
            /(?:省|自治区|特别行政区)?([^省区，,]{2,12}?(?:市|自治州|地区|盟))/.exec(address)?.[1] || '';
        try {
            const { places } = await search.search({ q: name, city: city || cityFromAddress, source: 'qq_bot' });
            const poi = places[0];
            if (!poi || (poi.latitude === 0 && poi.longitude === 0)) return null;
            return { name: poi.name, address: poi.address || address, city: poi.city || city || cityFromAddress,
                lat: poi.latitude, lng: poi.longitude, source: 'qq_poi' };
        } catch {
            return null;
        }
    };
}

function rememberGroup(group, time) {
    sql.prepare(`INSERT INTO QQBotSeenGroup VALUES (?, ?, ?) ON CONFLICT(group_openid)
        DO UPDATE SET last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`).run(group, time, time);
}

function rememberRole(actor, time) {
    sql.prepare(`INSERT INTO QQBotGroupRole VALUES (?, ?, ?, ?) ON CONFLICT(group_openid, member_openid)
        DO UPDATE SET role = excluded.role, seen_at = excluded.seen_at WHERE excluded.seen_at >= seen_at`)
        .run(actor.groupOpenid, actor.openid, actor.role, time);
}

function claim(key, time) {
    return sql.prepare('INSERT OR IGNORE INTO QQBotInboundMessage VALUES (?, ?)').run(key, time).changes === 1;
}

function createEvents({ client, config, logger, findLocation = createLocationFinder(), now = () => new Date() }) {
    const groups = new Map([...config.groups].map(([id, openid]) => [openid, id]));
    const commandsIn = new Set(config.commandGroupIds);
    const verifyIn = new Set(config.verifyGroupIds);
    const queues = new Map();
    let loggedQuote = false;

    async function sendResult(respond, result) {
        if (result.binding) {
            const delivered = await respond(messages.bindingCard(result.binding));
            if (delivered.id != null) bindings.recordCard(result.binding.id, delivered.id);
        }
        if (result.text) await respond({ payload: messages.text(result.text) });
    }

    async function handleGroup(frame, data, receivedAt) {
        const group = data.group_openid;
        if (typeof group !== 'string' || !group) return;
        const groupId = groups.get(group);
        rememberGroup(group, receivedAt);
        if (!groupId) return;
        const author = data.author || {};
        const openid = author.member_openid || author.id;
        if (typeof openid !== 'string' || !openid || !data.id) return;
        const reportedRole = author.member_role ?? data.member_role;
        const role = ['admin', 'owner'].includes(reportedRole) ? reportedRole : 'member';
        const nickname = String(author.member_nickname || data.member_nickname || '群成员').replace(/[\r\n\t]+/g, ' ').slice(0, 64);
        const actor = { openid, groupOpenid: group, groupId, role, nickname, via: 'command' };
        rememberRole(actor, receivedAt);
        if (!commandsIn.has(groupId) && !verifyIn.has(groupId)) return;
        let match;
        if (config.napcatMatch === 'on' || config.napcatMatch === 'observe') {
            try {
                match = napcatMatch.recordOfficialGroupMessage({ type: frame.t, data, groupId, groupOpenid: group, openid, nickname, receivedAt });
            } catch {
                logger.warn('QQ 官方机器人配对记录失败', { event: 'qqbot.official.match_failed', groupId });
            }
        }
        const parsed = parseOfficialMessage(frame.t, data);
        const typed = String(data.content || '').replace(/<@!?[^>\s]+>/g, '').trim();
        if (/^[!！]/.test(typed)) {
            // A `!` command addressed to this bot gets one hint; otherwise it is the NapCat bot's message.
            if (parsed.atSelf && commandsIn.has(groupId) && claim(`official:${data.id}`, receivedAt)) {
                await messages.createResponder(client, logger, group, { msg_id: data.id })({ payload: messages.text(bindings.COPY.slashOnly) })
                    .catch(() => {});
            }
            return;
        }
        const addressed = parsed.atSelf || typed.startsWith('/');
        const special = SPECIAL.exec(parsed.text);
        const help = parseCommand(parsed.text, { allowBare: parsed.atSelf })?.name === 'help';
        if (!special && !help && !commandsIn.has(groupId)) return;
        if ((parsed.quote || parsed.reference) && !loggedQuote) {
            loggedQuote = true;
            logger.info('QQ 官方机器人收到引用消息结构', { event: 'qqbot.official.quote',
                referenceFields: Object.keys(parsed.reference || {}).filter((key) => /^[a-z_]{1,24}$/i.test(key)),
                elementFields: Object.keys(parsed.quote || {}).filter((key) => /^[a-z_]{1,24}$/i.test(key)),
                parsed: !!parsed.replyId });
        }
        if (!/^[!！]/.test(parsed.text) && !parsed.atSelf && !parsed.replyId && !parsed.location) return;
        if (!claim(`official:${data.id}`, receivedAt)) return;
        const respond = messages.createResponder(client, logger, group, { msg_id: data.id });
        // Messages carrying a verification or binding code are recalled once answered (the bot must be a group admin).
        const recall = async () => {
            try {
                await client.recallGroup(group, data.id);
            } catch (error) {
                logger.warn('QQ 官方机器人撤回验证码消息失败', { event: 'qqbot.official.recall_failed',
                    code: error.platformCode || error.code, groupId });
            }
        };
        const key = `${groupId}:${openid}`;
        const previous = queues.get(key) || Promise.resolve();
        const task = previous.then(async () => {
            let senderBinding = bindings.verifiedByOpenid(openid);
            if (!senderBinding && match && config.napcatMatch === 'on' && verifyIn.has(groupId) &&
                napcatMatch.normalizeOfficial(frame.t, data).isCode) {
                await napcatMatch.waitForMatch(match);
                senderBinding = bindings.verifiedByOpenid(openid);
            }
            const currentTime = now();
            const senderQq = senderBinding?.qq;
            if (!senderQq && !addressed) return;
            if (special) {
                const [, command, args = ''] = special;
                const input = args.trim();
                if (command === '绑定') {
                    const code = input.toUpperCase();
                    const isCode = bindings.BIND_CODE.test(code);
                    const value = isCode ? code : normalizeQQ(input);
                    await sendResult(respond, value ? bindings.claimBinding(actor, value, currentTime.getTime()) : {
                        text: '/绑定 后面要写绑定码或 QQ 号，二选一：\n1. /绑定 绑定码（在网站「住民设置 → QQ 机器人」拿，马上生效）\n2. /绑定 你的QQ号（等群管理员核对）'
                    });
                    // `/绑定 QQ号` stays: the admin checks the QQ number on its sender's profile.
                    if (isCode) await recall();
                    return;
                }
                if (command === '验证' || command === '找回密码') {
                    await sendResult(respond, verifyIn.has(groupId)
                        ? bindings.claimReverse(actor, command === '验证' ? 'register' : 'reset_password', input,
                            currentTime.getTime(), { allowAutoApproved: config.napcatMatch === 'on' })
                        : { text: `这条指令要发在「${config.groupLabel}」。请到那个群里 @我 再发一次。` });
                    await recall();
                    return;
                }
                const id = /^#?\d+$/.test(input) ? Number(input.replace(/^#/, '')) : NaN;
                if (!Number.isSafeInteger(id) || id <= 0) return sendResult(respond, { text: '请填写申请编号，例如 /通过 27。' });
                try {
                    return sendResult(respond, bindings.decide({ id, actor, action: command === '通过' ? 'approve' : 'reject', now: currentTime.getTime() }));
                } catch (error) {
                    if (!(error instanceof bindings.ChallengeError)) throw error;
                    return sendResult(respond, { text: error.message });
                }
            }
            if (help) return sendResult(respond, { text: OFFICIAL_HELP });
            if (!senderQq) return sendResult(respond, { text: bindings.COPY.bindRequired });
            const ctx = { chatType: 'group', isGroup: true, chatId: groupId, groupOpenid: group, openid,
                botId: `official:${config.appId}`, senderQq, senderRole: role, parsed, now: currentTime, findLocation };
            const replies = await commands.handleMessage(ctx);
            for (const reply of replies || []) await messages.sendCommandReply(respond, reply);
        }).catch((error) => {
            logger.warn('QQ 官方机器人处理群消息失败', {
                event: 'qqbot.official.message_failed', groupId, member: openid.slice(0, 8),
                error: safeOfficialError(error, config.appSecret, client.accessToken)
            });
        });
        queues.set(key, task);
        await task;
        if (queues.get(key) === task) queues.delete(key);
    }

    async function handleInteraction(frame, data, receivedAt) {
        if (!data.id) return;
        const group = data.group_openid;
        if (typeof group === 'string' && group) rememberGroup(group, receivedAt);
        const openid = data.group_member_openid;
        const buttonData = data.data?.resolved?.button_data;
        const match = typeof buttonData === 'string' && /^bind:(approve|reject):(\d+)$/.exec(buttonData);
        const groupId = groups.get(group);
        if (!match || !openid || !groupId || (!commandsIn.has(groupId) && !verifyIn.has(groupId))) {
            await client.ack(data.id, 0);
            return;
        }
        const [, action, idText] = match;
        const id = Number(idText);
        if (!Number.isSafeInteger(id)) return client.ack(data.id, 4);
        const actor = { openid, groupOpenid: group, groupId, via: 'button' };
        const denial = bindings.buttonDenial(actor, id, now().getTime());
        await client.ack(data.id, denial ? 5 : 0);
        if (!frame.id || !claim(`official:interaction:${data.id}`, receivedAt)) return;
        const respond = messages.createResponder(client, logger, group, { event_id: frame.id });
        try {
            const result = denial ? { text: denial } : bindings.decide({ id, action, actor, now: now().getTime() });
            await sendResult(respond, result);
        } catch (error) {
            if (!(error instanceof bindings.ChallengeError)) throw error;
            await sendResult(respond, { text: error.message });
        }
    }

    return async (frame) => {
        if (!frame?.d || typeof frame.d !== 'object') return;
        const time = now().toISOString();
        if (GROUP_EVENTS.has(frame.t)) await handleGroup(frame, frame.d, time);
        if (frame.t === 'INTERACTION_CREATE') await handleInteraction(frame, frame.d, time);
    };
}

module.exports = { parseOfficialMessage, createLocationFinder, createEvents };
