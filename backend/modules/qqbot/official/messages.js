const { db } = require('../../../infrastructure/database');
const botConfig = require('../runtime/config');
const { cardContent } = require('../runtime/placeCard');
const conversation = require('../runtime/placeConversation');
const commands = require('../runtime/commands');
const { COMMAND_ALIASES } = require('../runtime/messageParser');
const { markdownToPlainText } = require('../../places/services/markdownText');
const { firstPlaceImage, storedImageSource } = require('../../places/services/placeCard');

// Shared command copy says `!店名`, `!提交`…; the official bot's commands start with `/`.
const SLASH_WORDS = [...new Set([...Object.keys(COMMAND_ALIASES), '绑定', '验证', '找回密码', '通过', '驳回'])]
    .sort((a, b) => b.length - a.length).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const BANG_COMMAND = new RegExp(`[!！](?=(?:${SLASH_WORDS.join('|')}))`, 'giu');
const slash = (value) => String(value).replace(BANG_COMMAND, '/');

const text = (content) => {
    const value = slash(String(content || '').replace(/<@!?[^>\s]+>/g, ''));
    return { msg_type: 0, content: value.length > 3000 ? `${value.slice(0, 2999)}…` : value };
};
const markdown = (content) => ({ msg_type: 2, markdown: { content: slash(content) } });
// ASCII brackets turn full-width instead of being backslash-escaped: QQ renders `\( … \)` and
// `\[ … \]` as LaTeX math, so AMap branch names like 阿甘锅盔(泰盛广场店) showed an enlarged formula.
const FULLWIDTH_BRACKETS = { '(': '（', ')': '）', '[': '［', ']': '］' };
const md = (value) => String(value || '').replace(/\s+/g, ' ').trim()
    .replace(/[()[\]]/g, (c) => FULLWIDTH_BRACKETS[c])
    .replace(/[\\`*_{}#+.!<>|~]/g, '\\$&');
const mdUrl = (value) => String(value).replace(/[()<>\s]/g, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'));

function bindingCard(binding) {
    const lines = [
        `**QQ 绑定核对 #${binding.id}**`,
        `申请人：${binding.applicant_nickname.replace(/\s+/g, ' ')}`,
        `填写的 QQ：${binding.qq}`,
        '',
        '给管理员：点开申请人那条 /绑定 消息的头像，QQ 号一样就点「确认绑定」，不一样就点「驳回」。',
        `按钮没反应时，发送 /通过 ${binding.id} 或 /驳回 ${binding.id}。`,
        '给申请人：不用重复发，等管理员确认就好。24 小时没人处理会失效，到时再发一次 /绑定 你的QQ号。'
    ];
    const button = (action, label) => ({
        id: action, render_data: { label, visited_label: label, style: 1 },
        action: { type: 1, permission: { type: 1 }, data: `bind:${action}:${binding.id}`, unsupport_tips: '请升级 QQ' }
    });
    const safeLines = lines.slice();
    safeLines[1] = `申请人：${md(binding.applicant_nickname)}`;
    return {
        payload: {
            ...markdown(safeLines.join('\n')),
            keyboard: { content: { rows: [{ buttons: [button('approve', '确认绑定'), button('reject', '驳回')] }] } }
        },
        fallback: text(lines.join('\n'))
    };
}

// Only the place's own photo. Without one (or when it is not stored by the site, so /p/<id>/card-<key>.jpg
// would redirect to the site icon) the message has no picture at all.
function photoLine(place, card) {
    const first = firstPlaceImage(place);
    return card?.thumbnailUrl && first && storedImageSource(first)
        ? `![${md(place.name)} #300px #300px](${mdUrl(card.thumbnailUrl)})` : '';
}

function placeCard(placeId) {
    const place = db._raw.prepare("SELECT * FROM Place WHERE id = ? AND moderation_status = 'visible'").get(placeId);
    const card = place && cardContent(place, botConfig.get());
    if (!card) return null;
    return {
        payload: markdown([`# ${md(card.title)}`, md(card.details), photoLine(place, card),
            `[在饭联地图查看](${mdUrl(card.shareUrl)})`].filter(Boolean).join('\n\n')),
        fallback: text(`${card.title}\n${card.details}\n在饭联地图查看：${card.shareUrl}`)
    };
}

// `/随机` as one message: full description, one picture and a tappable link to the map.
function randomPickMessage(result) {
    const place = result.place;
    const card = cardContent(place, botConfig.get());
    const { centerText, centerHint } = commands.randomCenterTexts(result, { official: true });
    const meta = [place.per_person_cost ? `人均 ${place.per_person_cost} 元` : '',
        place.category ? place.category.split(/,\s*/).join('、') : ''].filter(Boolean).join(' · ');
    const description = markdownToPlainText(place.description || '').split(/\n+/).map((line) => md(line)).filter(Boolean).join('\n');
    const lines = [
        `# 🎲 随机推荐：${md(place.name)}`,
        meta && md(meta),
        description,
        place.address && `地址：${md(place.address)}`,
        `距${md(centerText)} ${commands.distanceText(result.distanceKm)}`,
        photoLine(place, card),
        card?.shareUrl && `[在饭联地图查看](${mdUrl(card.shareUrl)})`,
        centerHint && md(centerHint),
        '换一家：/随机'
    ].filter(Boolean);
    return { payload: markdown(lines.join('\n\n')), fallback: text(commands.formatRandomPick(result, { official: true })) };
}

function exhaustedReference(error) {
    return /msg[_ ]?(?:id|seq)|event[_ ]?id|被动.*(?:过期|次数)|消息.*(?:过期|回复次数)/i.test(error.message);
}

// Replies for one source event are sent in order. Each attempt uses a new sequence.
function createResponder(client, logger, group, reference) {
    let seq = 0;
    let active = false;
    async function send(payload) {
        if (active) return client.sendGroup(group, payload);
        try {
            return await client.sendGroup(group, { ...payload, ...reference, msg_seq: ++seq });
        } catch (error) {
            if (error.outcomeUnknown || !exhaustedReference(error)) throw error;
            active = true;
            logger.warn('QQ 官方机器人被动回复失效，改用主动消息', { event: 'qqbot.official.active_fallback', code: error.platformCode });
            return client.sendGroup(group, payload);
        }
    }
    return async ({ payload, fallback }) => {
        try {
            return await send(payload);
        } catch (error) {
            if (!fallback || error.outcomeUnknown || ['push_disabled', 'network_error'].includes(error.code)) throw error;
            return send(fallback);
        }
    };
}

async function sendCommandReply(respond, reply) {
    const message = reply.randomPick ? randomPickMessage(reply.randomPick)
        : reply.card ? placeCard(reply.card.placeId) : { payload: text(reply.text) };
    if (!message) return;
    const result = await respond(message);
    if (reply.draftId && reply.track && result.id != null) {
        conversation.recordBotMessage(reply.draftId, reply.track, result.id, reply.draftVersion);
    }
}

module.exports = { text, markdown, md, mdUrl, slash, bindingCard, randomPickMessage, createResponder, sendCommandReply };
