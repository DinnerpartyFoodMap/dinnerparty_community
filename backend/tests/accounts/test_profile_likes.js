const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-likes-'));
process.env.DB_FILE = path.join(directory, 'test.sqlite');
process.env.LOG_TO_FILE = 'false';
process.env.LOG_TO_CONSOLE = 'false';
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const { JWT_SECRET } = require('../../modules/accounts/services/jwtSecret');
let server;
async function main() {
    init();
    const users = Array.from({ length: 13 }, (_, index) => ({ id: randomUUID(), username: `点赞住民${index}` }));
    for (const user of users) db._raw.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(user.id, user.username, 'unused');
    const token = user => jwt.sign({ id: user.id }, JWT_SECRET);
    const app = express(); app.use(express.json()); app.use('/users', require('../../modules/accounts/routes/users'));
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const call = async (method, userId, actor = users[0]) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/users/${userId}/likes`, { method,
            headers: actor ? { Authorization: `Bearer ${token(actor)}` } : {} });
        return { status: response.status, data: await response.json().catch(() => ({})) };
    };
    assert.equal((await call('POST', users[1].id, null)).status, 401);
    assert.equal((await call('POST', users[0].id)).status, 400);
    assert.equal((await call('POST', randomUUID())).status, 404);
    assert.equal((await call('POST', users[1].id)).data.likes.mine, 1);
    assert.equal((await call('POST', users[1].id)).data.likes.mine, 2, '可重复赞同一人');
    const parallel = await Promise.all(Array.from({ length: 10 }, (_, index) => call('POST', users[index % 2 + 1].id)));
    assert.equal(parallel.filter(result => result.status === 200).length, 8);
    assert.equal(parallel.filter(result => result.status === 429).length, 2);
    assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM UserProfileLike WHERE user_id = ?').get(users[0].id).n, 10);
    assert.equal((await call('DELETE', users[1].id)).status, 404, '点赞不可取消');
    assert.equal((await call('POST', users[1].id)).status, 429);
    assert.equal((await call('POST', users[1].id, users[2])).status, 200, '不同住民额度独立');
    const { readProfileLikes, changeProfileLike } = require('../../modules/accounts/services/profileLikes');
    const actor = users[3].id, target = users[4].id;
    const first = Date.parse('2026-12-04T15:59:59Z'), next = first + 1000;
    for (let i = 0; i < 10; i++) assert.equal(changeProfileLike(db._raw, actor, target, first).likes.mine, i + 1);
    assert.equal(changeProfileLike(db._raw, actor, target, first).status, 429);
    assert.equal(changeProfileLike(db._raw, actor, target, next).likes.mine, 11, '北京时间零点恢复额度');
    assert.equal(readProfileLikes(db._raw, target, actor, next).remaining, 9);
    init();
    assert.equal(readProfileLikes(db._raw, target, actor, next).mine, 11, '重启保持点赞');
    db._raw.prepare('DELETE FROM User WHERE id = ?').run(target);
    assert.equal(db._raw.prepare('SELECT COUNT(*) AS n FROM UserProfileLike WHERE target_id = ?').get(target).n, 0);
    assert.equal(readProfileLikes(db._raw, users[5].id, actor, next).remaining, 9, '删除被赞住民不能恢复额度');
    console.log('主页点赞通过：重复赞、禁止自赞、每日总额、并发、不可取消、北京时间换日与级联');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    db._raw.close(); fs.rmSync(directory, { recursive: true, force: true });
});
