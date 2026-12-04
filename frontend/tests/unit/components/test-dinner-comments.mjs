// 聚餐提案评论与提案区规则（dinners/dinnerComments.js），以及原生聚餐页读的文案键都由网页下发
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    DINNER_COMMENT_INPUT_MAX, DINNER_COMMENT_MAX, DINNER_COMMENT_PREVIEW, dinnerCommentError, dinnerCommentErrorText,
    dinnerProposalAnchor, dinnerProposalsMode, formatDinnerCommentTime, normalizeDinnerComment, ownProposalCommentCount,
    proposalMembers, visibleDinnerComments
} from '../../../src/dinners/dinnerComments.js';
import { dinnerReportPrefill } from '../../../src/feedback/feedbackTypes.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`  ok   ${name}`); };

check('空白折叠、去首尾', () => {
    assert.equal(normalizeDinnerComment('  第一条 \n\n  评论\t '), '第一条 评论');
    assert.equal(normalizeDinnerComment(undefined), '');
});

check('按码位算 200 字（emoji 算 1 个）', () => {
    assert.equal(dinnerCommentError('   '), 'empty');
    assert.equal(dinnerCommentError('😀'.repeat(DINNER_COMMENT_MAX)), '');
    assert.equal(dinnerCommentError('😀'.repeat(DINNER_COMMENT_MAX + 1)), 'tooLong');
    assert.equal(dinnerCommentError(`  ${'字'.repeat(DINNER_COMMENT_MAX)}  `), '');
    assert.ok(DINNER_COMMENT_INPUT_MAX >= '😀'.repeat(DINNER_COMMENT_MAX).length, '输入框 maxLength 不能挡住 200 个 emoji');
    assert.equal(dinnerCommentErrorText(''), '评论不能为空');
    assert.equal(dinnerCommentErrorText('😀'.repeat(201)), '评论不能超过 200 个字');
    assert.equal(dinnerCommentErrorText('好'), '');
});

check('默认显示最新几条，展开显示全部，顺序不变', () => {
    const comments = [1, 2, 3, 4, 5].map(id => ({ id }));
    assert.deepEqual(visibleDinnerComments(comments).map(comment => comment.id), [3, 4, 5]);
    assert.equal(DINNER_COMMENT_PREVIEW, 3);
    assert.deepEqual(visibleDinnerComments(comments, true).map(comment => comment.id), [1, 2, 3, 4, 5]);
    assert.deepEqual(visibleDinnerComments(undefined), []);
});

check('评论时间：今年不写年份，跨年写年份', () => {
    const now = new Date(2026, 11, 4, 12);
    assert.equal(formatDinnerCommentTime(new Date(2026, 11, 4, 18, 2).toISOString(), now), '12/04 18:02');
    assert.equal(formatDinnerCommentTime(new Date(2025, 11, 31, 23, 59).toISOString(), now), '2025/12/31 23:59');
    assert.equal(formatDinnerCommentTime('坏时间', now), '');
});

check('提案区：成员看列表，其他人只在还能加入时看到提示', () => {
    const members = [{ id: 'a', proposal: null }, { id: 'b', proposal: { places: ['店'], times: [], comments: [{ id: 1 }, { id: 2 }] } }];
    const base = { members, accept_proposals: true, is_ended: false, max_participants: null, participant_count: 2 };
    assert.deepEqual(proposalMembers({ members }).map(member => member.id), ['b']);
    assert.equal(dinnerProposalsMode({ ...base, can_view_proposals: true }), 'list');
    assert.equal(dinnerProposalsMode({ ...base, can_view_proposals: true, members: [], accept_proposals: false }), 'hidden', '没有提案又不接受提案');
    assert.equal(dinnerProposalsMode({ ...base, can_view_proposals: true, accept_proposals: false }), 'list', '关了提案仍显示已有的');
    assert.equal(dinnerProposalsMode({ ...base, members: [], can_view_proposals: false }), 'membersOnly');
    assert.equal(dinnerProposalsMode({ ...base, members: [], can_view_proposals: false, accept_proposals: false }), 'hidden');
    assert.equal(dinnerProposalsMode({ ...base, members: [], can_view_proposals: false, is_ended: true }), 'hidden');
    assert.equal(dinnerProposalsMode({ ...base, members: [], can_view_proposals: false, max_participants: 2 }), 'hidden', '满员加不进来');
    assert.equal(dinnerProposalsMode({ ...base, members: [], can_view_proposals: false }, { canJoin: false }), 'hidden', '没有私密密钥');
    assert.equal(dinnerProposalsMode(null), 'hidden');
    assert.equal(ownProposalCommentCount({ members }, 'b'), 2);
    assert.equal(ownProposalCommentCount({ members }, 'a'), 0);
    assert.equal(ownProposalCommentCount({ members }, null), 0);
    assert.equal(dinnerProposalAnchor('abc-1'), 'dinner-proposal-abc-1');
});

check('举报预填：标题、编号、不带密钥的链接', () => {
    const prefill = dinnerReportPrefill({ id: 7, title: '周五烤肉', share_key: 'secret' });
    assert.equal(prefill.type, 'report');
    assert.match(prefill.content, /^举报聚餐：周五烤肉（编号 7）\n\S*\/dinners\/7\n\n举报原因：$/);
    assert.ok(!prefill.content.includes('secret'));
});

check('原生聚餐页读的文案键都由网页下发', () => {
    const swift = readFileSync(new URL('../../../ios/App/App/NativeDinnerPlugin.swift', import.meta.url), 'utf8');
    const host = readFileSync(new URL('../../../src/dinners/NativeDinnerHost.jsx', import.meta.url), 'utf8');
    const keys = new Set([...swift.matchAll(/session\.text\("([A-Za-z0-9]+)"\)/g)].map(match => match[1]));
    for (const match of swift.matchAll(/session\.text\(busy \? "([A-Za-z]+)" : "([A-Za-z]+)"\)/g)) { keys.add(match[1]); keys.add(match[2]); }
    for (const match of swift.matchAll(/success: "([A-Za-z]+)"/g)) keys.add(match[1]);
    // proposalPlace1–3 / proposalTime1–3 在循环里生成
    const looped = key => /^proposal(Place|Time)[1-3]$/.test(key) && host.includes(`labels[\`${key.slice(0, -1)}\${number}\`]`);
    const missing = [...keys].filter(key => !new RegExp(`\\b${key}: t\\(`).test(host) && !looped(key));
    assert.deepEqual(missing, []);
    // 举报、评论走请求，网页侧要处理
    for (const type of ['comment', 'deleteComment', 'report']) assert.ok(host.includes(`case '${type}':`), type);
    assert.match(swift, /session\.request\("report"/);
    assert.match(swift, /allowsFullSwipe: false/);
});

console.log(`\n通过 ${passed} / 失败 0`);
