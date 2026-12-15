import assert from 'node:assert/strict';
import { createNativePageEvents } from '../../../src/platform/nativePageEvents.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

function setup(options = {}) {
    let level = 0;
    const events = createNativePageEvents({ level: () => level, save: () => level, restore: (value) => { level = value; }, ...options });
    // 建 at 这一级的一版页面，上面有一个按钮
    const page = (at, name) => {
        level = at;
        events.begin();
        return { page: { name, level: at, button: events.register('a', () => name) } };
    };
    return { events, page, level: () => level };
}

// 事件按到达顺序执行，前一件做完才轮到后一件；前一件出错不影响后面
{
    const { events } = setup();
    const log = [];
    const first = deferred();
    const results = [
        events.handle('action', async () => { log.push('a'); await first.promise; log.push('a done'); return {}; }),
        events.handle('action', async () => { log.push('b'); throw new Error('坏了'); }),
        events.handle('action', async () => { log.push('c'); return { message: 'ok' }; })
    ];
    await tick();
    assert.deepEqual(log, ['a']);
    first.resolve();
    const settled = await Promise.allSettled(results);
    assert.deepEqual(log, ['a', 'a done', 'b', 'c']);
    assert.equal(settled[1].reason.message, '坏了');
    assert.deepEqual(settled[2].value, { message: 'ok' });
}

// 登记：留这一版和上一版；更深的层级在页面送到后清掉；作废、失败的版本不算
{
    const { events, page, level } = setup();
    const v1 = (await events.handle('action', () => page(0, 'v1'))).page;
    const deep = (await events.handle('action', () => page(1, 'deep'))).page;
    assert.ok(events.find(v1.button), 'lower levels stay');
    const v2 = (await events.handle('back', () => page(0, 'v2'))).page;
    assert.equal(events.find(deep.button), null);
    assert.ok(events.find(v1.button) && events.find(v2.button));
    for (let i = 0; i < 3; i += 1) {
        let lost = '';
        await assert.rejects(events.handle('action', () => { lost = page(1, 'failed').page.button; throw new Error('断网'); }), /断网/);
        assert.equal(level(), 0, 'the level goes back to what native shows');
        assert.equal(events.find(lost), null);
    }
    assert.ok(events.find(v1.button) && events.find(v2.button));
    const v3 = (await events.handle('filter', () => page(0, 'v3'))).page;
    assert.equal(events.find(v1.button), null);
    assert.ok(events.find(v2.button) && events.find(v3.button));
}

// 自绘页面的操作处理只认当前这一级的当前版本
{
    const { events, page } = setup();
    await events.handle('action', () => { const result = page(1, 'calendar'); events.register('c', () => 'calendar'); return result; });
    assert.equal(events.latest('c')(), 'calendar');
    await events.handle('action', () => { const result = page(2, 'composer'); events.register('c', () => 'composer'); return result; });
    assert.equal(events.latest('c')(), 'composer');
    await events.handle('action', () => page(2, 'generation'));
    assert.equal(events.latest('c'), null);
    // 返回时只同步层级（页面作废），日历自己的处理还在
    const [backed, handled] = await Promise.all([
        events.handle('back', () => page(1, 'calendar 2')),
        events.handle('custom', () => ({ message: events.latest('c')() }))
    ]);
    assert.deepEqual(backed, { silent: true });
    assert.equal(handled.message, 'calendar');
}

// 用户返回：前一件事的页面作废，读请求中止，提示和错误照常带回；关闭整页的回执不受影响
{
    const { events, page } = setup();
    const reading = events.handle('action', () => new Promise((resolve, reject) => {
        events.signal.addEventListener('abort', () => reject(events.signal?.reason || new DOMException('', 'AbortError')));
    }));
    await tick();
    const back = events.handle('back', () => page(0, 'root'));
    assert.deepEqual(await reading, { silent: true });
    assert.equal((await back).page.name, 'root');
    assert.equal(events.signal, undefined);

    const [saved, closed] = await Promise.all([
        events.handle('action', () => ({ ...page(1, 'list'), message: '已删除' })),
        events.handle('action', () => ({ close: true })),
        events.handle('back', () => page(0, 'root'))
    ]);
    assert.deepEqual(saved, { silent: true, message: '已删除' });
    assert.deepEqual(closed, { close: true });
}

// 读请求卡住：到时限中止，报超时（不是「已返回」），后面的事件继续
{
    const { events } = setup({ readTimeout: 10 });
    const stuck = events.handle('action', () => new Promise((resolve, reject) => {
        const { signal } = events;
        signal.addEventListener('abort', () => reject(signal.reason));
    }));
    const next = events.handle('action', () => ({ message: 'next' }));
    await assert.rejects(stuck, /请求超时/);
    assert.deepEqual(await next, { message: 'next' });
}

// 网页推送：排在已经到达的事件后面；推送途中用户返回就不推
{
    const { events, page } = setup();
    const sent = [];
    const hold = deferred();
    const tapping = events.handle('action', async () => { await hold.promise; return page(1, 'opened'); });
    const pushing = events.push(() => { sent.push('asked'); return null; }, () => sent.push('sent'));
    await tick();
    const second = events.handle('action', () => ({ message: 'second' }));
    hold.resolve();
    await Promise.all([tapping, second, pushing]);
    assert.deepEqual(sent, ['asked'], 'null is not sent');

    const slow = deferred();
    const progress = events.push(async () => { await slow.promise; return page(1, 'progress').page; }, (value) => sent.push(value.name));
    await tick();
    const leaving = events.handle('back', () => page(0, 'root'));
    slow.resolve();
    assert.equal(await progress, null);
    assert.equal((await leaving).page.name, 'root');
    assert.deepEqual(sent, ['asked']);

    const pushed = await events.push(() => page(0, 'counts').page, (value) => sent.push(value.name));
    assert.equal(pushed.name, 'counts');
    assert.deepEqual(sent, ['asked', 'counts']);
    assert.ok(events.find(pushed.button));
}

console.log('Native page event queue tests passed.');
