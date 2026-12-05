'use strict';

const { parseArgs } = require('node:util');
const { backendPath } = require('../../infrastructure/paths');
const { readConfig, purgeParams, purgeImage } = require('../../infrastructure/aliyunEsa');

async function main() {
    const { values } = parseArgs({ options: { url: { type: 'string' }, send: { type: 'boolean' }, help: { type: 'boolean' } } });
    if (values.help) return console.log('npm run esa:purge -- --url <地址> [--send]');
    if (!values.url) throw new Error('请提供 --url <地址>');
    require('dotenv').config({ path: backendPath('.env') });
    const config = readConfig();
    if (!values.send) return console.log(JSON.stringify({ method: 'POST', endpoint: config.endpoint,
        params: purgeParams(config.siteId || '(ESA_SITE_ID 未配置)', values.url) }, null, 2));
    const taskId = await purgeImage(values.url, config);
    if (!taskId) throw new Error('请先配置 ESA_SITE_ID 和 AccessKey');
    console.log(JSON.stringify({ TaskId: taskId }));
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
