'use strict';

const { parseArgs } = require('node:util');
const { backendPath } = require('../../infrastructure/paths');
const { readConfig, purgeParams, filePurgeParams, purgeImage } = require('../../infrastructure/aliyunEsa');
const { cdnVariantUrls } = require('../../modules/media/services/imageCdnVariants');

async function main() {
    const { values } = parseArgs({ options: { url: { type: 'string' }, send: { type: 'boolean' }, help: { type: 'boolean' } } });
    if (values.help) return console.log('npm run esa:purge -- --url <地址> [--send]');
    if (!values.url) throw new Error('请提供 --url <地址>');
    require('dotenv').config({ path: backendPath('.env') });
    const config = readConfig();
    const variants = cdnVariantUrls(values.url);
    if (!values.send) {
        const siteId = config.siteId || '(ESA_SITE_ID 未配置)';
        // 先试忽略参数刷新；站点没有额度时改用按 URL 刷新
        return console.log(JSON.stringify({ method: 'POST', endpoint: config.endpoint,
            first: purgeParams(siteId, values.url), fallback: filePurgeParams(siteId, [values.url, ...variants]) }, null, 2));
    }
    const result = await purgeImage(values.url, { variants, config });
    if (!result) throw new Error('请先配置 ESA_SITE_ID 和 AccessKey');
    console.log(JSON.stringify({ TaskId: result.taskId, Type: result.type }));
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
