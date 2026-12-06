const logger = require('../../../infrastructure/logger');
const { db } = require('../../../infrastructure/database');
const napcatConfig = require('../runtime/config');
const conversation = require('../runtime/placeConversation');
const { NotificationWorker } = require('../runtime/notificationWorker');
const { MealReminder, pruneMealReminders } = require('../runtime/mealReminder');
const config = require('./config');
const bindings = require('./bindings');
const napcatMatch = require('./napcatMatch');
const { OfficialClient, safeOfficialError } = require('./client');
const { createEvents } = require('./events');
const { createPushDelivery } = require('./pushes');

let instance = null;
const TEN_MINUTES = 600000;
const TWO_DAYS = 172800000;

function getOfficialStatus() {
    const settings = config.get();
    return {
        enabled: settings.enabled,
        connected: !!instance?.client.connected,
        groups: [...settings.groups].map(([group_id, group_openid]) => ({ group_id, group_openid })),
        seenGroups: db._raw.prepare('SELECT * FROM QQBotSeenGroup ORDER BY last_seen_at DESC').all(),
        pushTransport: config.pushTransport()
    };
}

function startOfficialBot({ settings = config.get(), createClient = (options) => new OfficialClient(options) } = {}) {
    if (instance || !settings.enabled) return instance;
    let client;
    let worker;
    let mealReminder;
    let timer;
    try {
        if (!settings.appId || !settings.appSecret) throw new Error('官方机器人缺少配置');
        if (settings.legacyVerifyGroupIds) {
            logger.warn('QQ_OFFICIAL_VERIFY_GROUP_IDS 已不再读取，验证群改用 QQ_BOT_SYNC_GROUP_IDS', {
                event: 'qqbot.official.verify_groups_legacy_env' });
        }
        if (!settings.verifyGroupIds.length) {
            logger.warn('没有验证群：QQ_BOT_SYNC_GROUP_IDS 里的群都不在 QQ_OFFICIAL_GROUP_MAP 中，群内验证不可用', {
                event: 'qqbot.official.no_verify_groups' });
        }
        client = createClient({ appId: settings.appId, appSecret: settings.appSecret, logger });
        napcatMatch.configure({
            mode: settings.napcatMatch, groupIds: [...settings.commandGroupIds, ...settings.verifyGroupIds],
            isNapcatConnected: () => !!require('../runtime').getQQBot()?.client.connected,
            bind: bindings.bindByMatch, logger
        });
        const handleEvent = createEvents({ client, config: settings, logger });
        client.on('dispatch', (frame) => handleEvent(frame).catch((error) => {
            logger.warn('QQ 官方机器人事件处理失败', {
                event: 'qqbot.official.dispatch_failed', error: safeOfficialError(error, settings.appSecret, client.accessToken)
            });
        }));
        if (config.pushTransport() === 'official') {
            const delivery = createPushDelivery(client, settings);
            const getConfig = () => {
                const base = napcatConfig.get();
                const mapped = (options) => ({ ...options, groupIds: options.groupIds.filter((id) => settings.groups.has(id)) });
                return { ...base, notify: mapped(base.notify), mealReminder: mapped(base.mealReminder),
                    commands: { enabled: true, groupIds: settings.commandGroupIds } };
            };
            worker = new NotificationWorker({ client, getConfig, logger, delivery });
            mealReminder = new MealReminder({ client, getConfig, logger, sendGroup: delivery.sendMeal });
            worker.start();
            mealReminder.start();
            client.on('ready', () => { worker.wake(); mealReminder.tick(); });
        }
        const clean = () => {
            try {
                bindings.housekeeping();
                conversation.expireDrafts();
                pruneMealReminders();
                db._raw.prepare("DELETE FROM QQBotInboundMessage WHERE dedupe_key LIKE 'official:%' AND received_at < ?")
                    .run(new Date(Date.now() - TWO_DAYS).toISOString());
            } catch (error) {
                logger.warn('QQ 官方机器人清理过期数据失败', {
                    event: 'qqbot.official.housekeeping_failed', error: safeOfficialError(error, settings.appSecret, client.accessToken)
                });
            }
        };
        clean();
        timer = setInterval(clean, TEN_MINUTES);
        timer.unref?.();
        client.start();
        instance = {
            client, worker, mealReminder,
            stop() {
                clearInterval(timer);
                napcatMatch.stop();
                worker?.stop();
                mealReminder?.stop();
                client.stop();
                instance = null;
            }
        };
        return instance;
    } catch (error) {
        clearInterval(timer);
        napcatMatch.stop();
        worker?.stop();
        mealReminder?.stop();
        client?.stop();
        logger.warn('QQ 官方机器人启动失败，请检查应用配置', {
            event: 'qqbot.official.start_failed', error: safeOfficialError(error, settings.appSecret, client?.accessToken)
        });
        return null;
    }
}

function getOfficialBot() {
    return instance;
}

module.exports = { startOfficialBot, getOfficialBot, getOfficialStatus };
