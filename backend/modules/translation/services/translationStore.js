'use strict';

const { subjectOf } = require('../../../http/middleware/rateLimit');
const { getPermissionsForLevel } = require('../../admin/services/adminPermissions');

const CACHE_TTL = 30 * 86400;
const HOUR = 3600;
const CONSUME = [
    "local count = tonumber(redis.call('GET', KEYS[1]) or '0')",
    'if count >= tonumber(ARGV[1]) then return 0 end',
    "redis.call('INCRBY', KEYS[1], ARGV[2])",
    "if count == 0 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end",
    'return 1'
].join('\n');

let redisClient = null;
function useRedis(client) {
    redisClient = client || null;
}

function remember(map, key, entry, maxEntries) {
    map.delete(key);
    if (map.size >= maxEntries) map.delete(map.keys().next().value);
    map.set(key, entry);
}

function live(map, key, now) {
    const entry = map.get(key);
    if (entry && entry.expiresAt <= now) {
        map.delete(key);
        return undefined;
    }
    return entry;
}

function hourlyLimit(audience) {
    const raw = audience === 'guest' ? process.env.TRANSLATION_GUEST_HOURLY_LIMIT : process.env.TRANSLATION_USER_HOURLY_LIMIT;
    const limit = Number(raw);
    return raw?.trim() && Number.isSafeInteger(limit) && limit >= 0 ? limit : 600;
}

class TranslationStore {
    constructor({ redis = () => redisClient, now = Date.now } = {}) {
        this.redis = redis;
        this.now = now;
        this.cache = new Map();
        this.failures = new Map();
        this.quota = new Map();
        this.revision = 0;
    }

    readyRedis() {
        const redis = this.redis();
        return redis?.isReady() ? redis : null;
    }

    async read(hashes) {
        const revision = this.revision;
        const values = new Map();
        try {
            const redis = this.readyRedis();
            const cached = redis
                ? await redis.mget(hashes.map(hash => 'translation:text:' + hash))
                : hashes.map(hash => live(this.cache, hash, this.now())?.text);
            hashes.forEach((hash, i) => {
                if (typeof cached[i] === 'string' && cached[i]) values.set(hash, cached[i]);
            });
        } catch {
            // Redis 读取失败等同于未命中。
        }
        return { values, revision };
    }

    cachedSince(hash, revision) {
        const entry = live(this.cache, hash, this.now());
        return entry?.revision > revision ? entry.text : undefined;
    }

    async save(hash, text) {
        remember(this.cache, hash, {
            text, revision: ++this.revision, expiresAt: this.now() + CACHE_TTL * 1000
        }, 10000);
        try {
            await this.readyRedis()?.set('translation:text:' + hash, text, 'EX', CACHE_TTL);
        } catch {
            // Redis 写入失败时，后续在线 Redis 查询按未命中处理。
        }
    }

    failure(hash) {
        return live(this.failures, hash, this.now())?.result;
    }

    saveFailure(hash, result) {
        remember(this.failures, hash, { result, expiresAt: this.now() + 10000 }, 5000);
    }

    async consume(req, segments) {
        try {
            const subject = subjectOf(req);
            // 当前账号表也使用 YUYUKO、YOUMU 和 KOMACHI 三种命名等级。
            if (subject.exempt || getPermissionsForLevel((req.rateSubject || req.viewer || req.user)?.admin_level).length) return 0;
            const now = this.now();
            const second = Math.floor(now / 1000);
            const bucket = Math.floor(second / HOUR);
            const remaining = HOUR - second % HOUR;
            const key = 'translation:quota:' + bucket + ':' + subject.key;
            const limit = hourlyLimit(subject.audience);
            const redis = this.readyRedis();
            if (redis) {
                const accepted = Number(await redis.eval(CONSUME, 1, key, limit, segments, remaining + 60));
                return accepted === 0 ? remaining : 0;
            }
            const count = live(this.quota, key, now)?.count || 0;
            if (count >= limit) return remaining;
            remember(this.quota, key, { count: count + segments, expiresAt: now + (remaining + 60) * 1000 }, 50000);
        } catch {
            // 计数故障时继续提供翻译。
        }
        return 0;
    }
}

module.exports = { TranslationStore, useRedis };
