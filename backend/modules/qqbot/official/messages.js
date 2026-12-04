const { db } = require('../../../infrastructure/database');
const botConfig = require('../runtime/config');
const { cardContent } = require('../runtime/placeCard');
const conversation = require('../runtime/placeConversation');

const text = (content) => {
    const value = String(content || '').replace(/<@!?[^>\s]+>/g, '');
    return { msg_type: 0, content: value.length > 3000 ? `${value.slice(0, 2999)}…` : value };
};
const markdown = (content) => ({ msg_type: 2, markdown: { content } });
const md = (value) => String(value || '').replace(/\s+/g, ' ').trim().replace(/[\\`*_{}\[\]()#+.!<>|~]/g, '\\$&');
const mdUrl = (value) => String(value).replace(/[()<>\s]/g, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'));

function bindingCard(binding) {
    const lines = [
        `**QQ 绑定核对 #${binding.id}**`,
        `申请人：${binding.applicant_nickname.replace(/\s+/g, ' ')}`,
        `填写的 QQ：${binding.qq}`,
        '请管理员点开申请人那条消息的头像，核对 QQ 号是否一致。',
        `也可以发送 !通过 ${binding.id} 或 !驳回 ${binding.id}`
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

function placeCard(placeId) {
    const place = db._raw.prepare("SELECT * FROM Place WHERE id = ? AND moderation_status = 'visible'").get(placeId);
    const card = place && cardContent(place, botConfig.get());
    if (!card) return null;
    const image = card.thumbnailUrl ? `![${md(place.name)} #300px #300px](${mdUrl(card.thumbnailUrl)})` : '';
    return {
        payload: markdown([`# ${md(card.title)}`, md(card.details), image,
            `[在饭联地图查看](${mdUrl(card.shareUrl)})`].filter(Boolean).join('\n\n')),
        fallback: text(`${card.title}\n${card.details}\n在饭联地图查看：${card.shareUrl}`)
    };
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
    const message = reply.card ? placeCard(reply.card.placeId) : { payload: text(reply.text) };
    if (!message) return;
    const result = await respond(message);
    if (reply.draftId && reply.track && result.id != null) {
        conversation.recordBotMessage(reply.draftId, reply.track, result.id, reply.draftVersion);
    }
}

module.exports = { text, markdown, md, mdUrl, bindingCard, createResponder, sendCommandReply };
