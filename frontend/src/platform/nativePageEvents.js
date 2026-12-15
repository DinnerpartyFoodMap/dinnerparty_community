// 原生页面引擎（NativePageEngine.swift，管理后台与日记 · 同好共用）的网页侧事件处理：
// 事件按到达顺序一件件执行，按钮和表单按页面层级登记。
//
// 原生的返回、实时保存和输入同步不等回执，会和别的请求同时到；返回时原生先显示它留着的旧页面，
// 用户马上就能点上面的按钮。所以：
// - 建出的页面真的交给原生才算数：这时清掉更深层级和两版以前的登记；建页失败（断网）或结果作废时，
//   撤销这次的登记和页面层级，原生还显示着的旧页面照样能用。
// - 用户已经返回（或换了筛选），前面那件事的页面就不再交给原生，它还在读的 GET 请求也中止，不挡住后面的操作。
//   写请求（保存、删除等）照常做完，提示照常显示。
import { t } from '../i18n/index.js';

// 与原生等待回执的时限相同：读请求卡住时不会一直堵着后面的操作
const READ_TIMEOUT = 20000;

/**
 * level()：当前页面层级（0 为根页）。
 * save() / restore(value)：页面层级的状态；一件事没有给原生新页面时恢复（返回除外，原生已经退回去了）。
 */
export function createNativePageEvents({ level, save, restore, readTimeout = READ_TIMEOUT }) {
    const entries = new Map(); // id → { kind, run, level, build }
    let builds = []; // 每一级现在是第几版
    let buildSeq = 0;
    let entrySeq = 0;
    let queue = Promise.resolve();
    const waiting = []; // 已经到达、还没轮到的原生事件
    let running = null; // { type, reads }

    function exclusive(task) {
        const result = queue.then(task);
        queue = result.catch(() => {});
        return result;
    }

    /** 登记一个按钮（a）、表单（f）或自绘页面的操作处理（c），属于当前这一级的当前版本 */
    function register(kind, run) {
        const id = `${kind}${++entrySeq}`;
        entries.set(id, { kind, run, level: level(), build: builds[level()] || 0 });
        return id;
    }

    function find(id) {
        return entries.get(String(id || ''))?.run || null;
    }

    /** 当前这一级最后登记的一个，用于自绘页面的操作处理 */
    function latest(kind) {
        let run = null;
        for (const entry of entries.values()) {
            if (entry.kind === kind && entry.level === level()) run = entry.run;
        }
        return run;
    }

    /** 开始建当前这一级的新一版页面 */
    function begin() {
        builds[level()] = ++buildSeq;
    }

    function forget(gone) {
        for (const [id, entry] of entries) if (gone(entry)) entries.delete(id);
    }

    // 原生已经退出更深的层级
    function leaveDeeper() {
        const current = level();
        builds.length = Math.min(builds.length, current + 1);
        forget((entry) => entry.level > current);
    }

    // 页面交给了原生：这一级留下这一版，和原生在收到之前还显示着的上一版
    function commit(before) {
        leaveDeeper();
        const current = level();
        const previous = before.builds[current] || 0;
        forget((entry) => entry.level === current && entry.build !== builds[current]
            && (entry.kind === 'c' || entry.build !== previous));
    }

    function discard(before, type) {
        forget((entry) => entry.build > before.buildSeq);
        builds = before.builds;
        if (type === 'back') leaveDeeper();
        else restore(before.state);
    }

    // 后面排着的事件会不会让这件事的页面作废：返回之后又有任何操作，或者别的事之后用户返回、换了筛选
    function superseded(type) {
        return type === 'back' ? waiting.length > 0 : waiting.some((next) => next === 'back' || next === 'filter');
    }

    async function perform(type, task) {
        const before = { builds: [...builds], buildSeq, state: save() };
        const reads = new AbortController();
        running = { type, reads };
        if (superseded(type)) reads.abort();
        const timer = setTimeout(() => reads.abort(new Error(t('common:error.timeout'))), readTimeout);
        let result;
        try {
            result = await task() || {};
        } catch (error) {
            if (error?.name !== 'AbortError') {
                discard(before, type);
                throw error;
            }
            result = { silent: true };
        } finally {
            clearTimeout(timer);
            running = null;
        }
        if (superseded(type) && !result.close) {
            const { message, error } = result;
            result = { silent: true, ...(message ? { message } : {}), ...(error ? { error } : {}) };
        }
        if (result.page) commit(before);
        else discard(before, type);
        return result;
    }

    /** 原生发来的事件。task 返回回执：{ page } / { form } / { message } / { error } / { silent } / { close } */
    function handle(type, task) {
        waiting.push(type);
        if (running && (running.type === 'push' || superseded(running.type))) running.reads.abort();
        return exclusive(() => {
            waiting.shift();
            return perform(type, task);
        });
    }

    /**
     * 网页主动推送的页面（生成进度、入口计数、译文）。task 返回页面，或 null 表示不用推。
     * 用户的操作先走：有事件排着就排到它们后面，由 task 自己判断那一页还在不在。
     */
    function push(task, send) {
        return new Promise((resolve, reject) => {
            const attempt = () => exclusive(async () => {
                if (waiting.length) { attempt(); return; }
                const { page = null } = await perform('push', async () => ({ page: await task() }));
                if (page) send?.(page);
                resolve(page);
            }).catch(reject);
            attempt();
        });
    }

    return {
        register,
        find,
        latest,
        begin,
        handle,
        push,
        exclusive,
        /** 读请求用的中止信号；不在处理事件时为 undefined */
        get signal() { return running?.reads.signal; }
    };
}
