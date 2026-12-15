import assert from 'node:assert/strict';
import { exhibitionHome, getExhibitionTop, noticeBesideButtons } from '../../../src/map/exhibitionLayout.js';

const home = { left: 300, right: 388, top: 67, bottom: 137 };
assert.equal(getExhibitionTop(home, null), 67, 'no notice keeps the entry at the top');
assert.equal(getExhibitionTop(home, { left: 12, right: 388, top: 67, bottom: 180 }), 188, 'overlap moves below notice');
assert.equal(getExhibitionTop(home, { left: 12, right: 280, top: 67, bottom: 180 }), 67, 'wide screen has room beside notice');
assert.equal(getExhibitionTop(home, { left: 12, right: 388, top: 150, bottom: 200 }), 67, 'a lower notice does not collide');
assert.equal(getExhibitionTop(home, { left: 12, right: 388, top: 67, bottom: 320 }, 20), 308, 'viewport coordinates convert to parent coordinates');

const HOME = { top: 30, right: 12, width: 88 };
const parent = { left: 0, top: 24, right: 1210, bottom: 834 };
const buttons = { left: 1134, top: 40, right: 1186, bottom: 190 };
assert.deepEqual(exhibitionHome(null, parent, HOME), HOME, 'iPhone and web keep the original corner');
assert.deepEqual(exhibitionHome(buttons, null, HOME), HOME, 'no parent yet keeps the original corner');
const below = exhibitionHome(buttons, parent, HOME);
assert.equal(below.top + parent.top, buttons.bottom + 14, 'entry sits below the iPad buttons, in parent coordinates');
assert.equal(parent.right - below.right - below.width / 2, (buttons.left + buttons.right) / 2, 'entry is centred under the buttons');
assert.equal(exhibitionHome({ ...buttons, left: 1150, right: 1202 }, parent, HOME).right, 8, 'entry never touches the window edge');
assert.equal(noticeBesideButtons(null, 1210), undefined, 'notices stay full width without the buttons');
assert.deepEqual(noticeBesideButtons(buttons, 1210), { width: 'min(960px, calc(100% - 176px))' }, 'centred notices leave the same room on both sides');
console.log('Exhibition collision layout passed.');
