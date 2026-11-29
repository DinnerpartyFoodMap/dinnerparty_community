import assert from 'node:assert/strict';
import { dinnerInputDateTime, formatDinnerDateTime, parseDinnerDateTime } from '../../../src/dinners/dinnerDateTime.js';

assert.equal(formatDinnerDateTime('2099-01-02T03:04:05'), '2099/01/02 03:04:05');
assert.equal(parseDinnerDateTime('2099/01/02 03:04:05'), '2099-01-02T03:04:05');
assert.equal(dinnerInputDateTime('2099-01-02T03:04:05'), '2099-01-02T03:04:05');
assert.equal(parseDinnerDateTime('2099/02/29 03:04:05'), null);
assert.equal(parseDinnerDateTime('2099/01/02 24:00:00'), null);
assert.equal(parseDinnerDateTime('2099/01/02 03:04'), null);
assert.equal(parseDinnerDateTime('2096/02/29 03:04:05'), '2096-02-29T03:04:05');
assert.equal(formatDinnerDateTime(null), '');
console.log('聚餐时间格式、秒、空值与非法日期校验通过');
