const botConfig = require('../runtime/config');
const { regionText } = require('../runtime/notificationWorker');
const { markdownToPlainText } = require('../../places/services/markdownText');
const { md, mdUrl, markdown, text } = require('./messages');

const BATCH_SIZE = 10;

function placeList(places) {
    const lines = places.map((place) => {
        const url = botConfig.placeShareUrl(place.id);
        const name = md(place.name).slice(0, 100);
        const details = [md(place.category).slice(0, 60), place.per_person_cost ? `人均 ${place.per_person_cost} 元` : '',
            md(regionText(place)).slice(0, 30), md(markdownToPlainText(place.description)).slice(0, 60)].filter(Boolean);
        return [url ? `[${name}](${mdUrl(url)})` : name, ...details].join(' · ');
    });
    return markdown([`# 新地点推送（${places.length} 家）`, ...lines].join('\n\n'));
}

function diaryPost(diary, link, apiUrl) {
    const excerpt = md(markdownToPlainText(diary.summary || diary.text)).slice(0, 800);
    const images = apiUrl ? diary.media_ids.slice(0, 3).map((id) => {
        const image = `${apiUrl}/api/public/journeys/${encodeURIComponent(diary.public_id)}/media/${encodeURIComponent(id)}`;
        return `![日记图片 #160px #160px](${mdUrl(image)})`;
    }) : [];
    return markdown([`# ${md(diary.title)}`, excerpt, ...images, `[查看完整日记](${mdUrl(link)})`].filter(Boolean).join('\n\n'));
}

function createPushDelivery(client, config) {
    async function send(id, payload) {
        if (!client.connected) throw Object.assign(new Error('QQ 官方机器人未连接'), { code: 'not_connected' });
        const group = config.groups.get(id);
        if (!group) throw Object.assign(new Error('推送群未配置官方群映射'), { code: 'group_unmapped' });
        const result = await client.sendGroup(group, payload);
        return { message_id: result.id };
    }
    return {
        batchSize: BATCH_SIZE,
        sendPlaces: (id, places) => send(id, placeList(places)),
        sendDiary: (id, diary, link) => send(id, diaryPost(diary, link, config.publicApiUrl)),
        sendMeal: (id, content) => send(id, text(content))
    };
}

module.exports = { BATCH_SIZE, createPushDelivery };
