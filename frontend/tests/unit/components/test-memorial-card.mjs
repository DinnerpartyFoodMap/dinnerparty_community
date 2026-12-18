// 聚餐纪念卡排版（dinners/memorialCard.js 的 cardLayout）：两种样式的图片区、头像、二维码和文字都不越界、不重叠
import assert from 'node:assert/strict';
import {
    CARD_H, CARD_W, cardLayout, cardTexts, formatCardTime, wrapText
} from '../../../src/dinners/memorialCard.js';
import {
    albumUploadState, dinnerAlbumPath, dinnerAlbumQrValue, dinnerCardState, dinnerMemoryErrorText, organizerUploadPhase, parseAlbumShortPath,
    parseDinnerSubpage, showsDinnerAlbum,
    readAlbumPhotoParam
} from '../../../src/dinners/dinnerMemories.js';
import { alignmentCenters, patternCells, qrMatrix, stripeSegments } from '../../../src/dinners/qrStyle.js';
import QRCode from 'qrcode';
import { collageLayout, collageLoss, slicingTrees } from '../../../src/dinners/cardCollage.js';
import { backgroundCells, COLLAGE_GAP } from '../../../src/dinners/memorialCard.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`  ok   ${name}`); };

// 假的测宽：中文按字号算一个字宽，ASCII 半个
const measure = (text, font) => {
    const size = Number(/(\d+)px/.exec(font)[1]);
    return Array.from(text).reduce((width, ch) => width + (ch.charCodeAt(0) < 128 ? size / 2 : size), 0);
};
const base = { title: '冬至火锅局', description: '一起吃火锅，记得带饮料。', timeText: '2026.12.21 18:30', placeText: '老地方火锅' };

const insideCanvas = (layout) => {
    for (const line of layout.lines) {
        assert.ok(line.x >= 0 && line.x + measure(line.text, line.font) <= layout.qr.x - 20, `文字不能压到二维码：${line.text}`);
        assert.ok(line.y <= CARD_H - 40, `文字不能出画布：${line.text}`);
    }
    assert.ok(layout.qr.x + layout.qr.size <= CARD_W && layout.caption.y <= CARD_H);
};

check('渐变：图片铺满上方 75%，65%→75% 过渡到白色', () => {
    const layout = cardLayout({ ...base, style: 'fade' }, measure);
    assert.deepEqual(layout.photo, { x: 0, y: 0, width: CARD_W, height: CARD_H * 0.75 });
    assert.deepEqual(layout.fade, { from: CARD_H * 0.65, to: CARD_H * 0.75 });
    assert.equal(layout.avatar, null);
    insideCanvas(layout);
});

check('相框：四周 5% 白边，头像骑在图片右下角且整个圆在画布里、不碰二维码', () => {
    const layout = cardLayout({ ...base, style: 'frame' }, measure);
    const m = CARD_W * 0.05;
    assert.equal(layout.photo.x, m);
    assert.equal(layout.photo.y, m);
    assert.equal(layout.photo.x + layout.photo.width, CARD_W - m);
    assert.equal(layout.photo.y + layout.photo.height, CARD_H * 0.75);
    assert.equal(layout.fade, null);
    const { cx, cy, r } = layout.avatar;
    assert.equal(cy, layout.photo.y + layout.photo.height, '圆心在图片下边上');
    assert.ok(cx < layout.photo.x + layout.photo.width && cx + r > layout.photo.x + layout.photo.width, '横跨图片右边');
    assert.ok(cx + r + 6 <= CARD_W, '描边也在画布里');
    assert.ok(cy + r + 6 < layout.qr.y, '头像下缘高于二维码');
    insideCanvas(layout);
});

check('文字最多 5 行：标题两行时简介只留一行', () => {
    const long = { ...base, title: '这是一个特别特别长的聚餐标题会占两行甚至更多行要被截断', description: '简介'.repeat(80) };
    const layout = cardLayout(long, measure);
    const titles = layout.lines.filter(line => line.font.includes('64px'));
    const bodies = layout.lines.filter(line => line.font.includes('28px'));
    assert.equal(titles.length, 2);
    assert.ok(titles[1].text.endsWith('…'));
    assert.equal(bodies.length, 1);
    assert.ok(bodies[0].text.endsWith('…'));
    assert.ok(layout.lines.length <= 5);
    insideCanvas(layout);

    const short = cardLayout({ ...base, description: '简介'.repeat(80) }, measure);
    assert.equal(short.lines.filter(line => line.font.includes('28px')).length, 2);
    assert.ok(short.lines.length <= 5);
    insideCanvas(short);
});

check('没有地点就不画地点行，没有时间就不画时间行', () => {
    const layout = cardLayout({ ...base, placeText: '' }, measure);
    assert.deepEqual(layout.icons.map(icon => icon.kind), ['calendar']);
    const none = cardLayout({ ...base, placeText: '', timeText: '' }, measure);
    assert.deepEqual(none.icons, []);
});

check('二维码下面一行说明', () => {
    const layout = cardLayout(base, measure);
    assert.ok(layout.caption.text);
    assert.equal(layout.caption.x, layout.qr.x + layout.qr.size / 2);
    assert.ok(layout.caption.y > layout.qr.y + layout.qr.size);
});

check('折行按字符，最后一行加省略号', () => {
    assert.deepEqual(wrapText('一二三四五六', 3 * 10, 2, text => measure(text, '10px')), ['一二三', '四五六']);
    assert.deepEqual(wrapText('一二三四五六七', 3 * 10, 2, text => measure(text, '10px')), ['一二三', '四五…']);
    assert.deepEqual(wrapText('', 100, 2, text => measure(text, '10px')), []);
    // 标点不放行首：把上一行最后一个字一起带下来
    assert.deepEqual(wrapText('一二三，四五', 3 * 10, 3, text => measure(text, '10px')), ['一二', '三，四', '五']);
    assert.deepEqual(wrapText('一二三。', 3 * 10, 2, text => measure(text, '10px')), ['一二', '三。']);
});

check('卡片时间写成 2026.12.21 18:30（本地时间）', () => {
    const date = new Date(2026, 11, 21, 18, 30);
    assert.equal(formatCardTime(date.toISOString()), '2026.12.21 18:30');
    assert.equal(formatCardTime(null), '');
    assert.equal(formatCardTime('nope'), '');
});

check('没改过的标题和简介用聚餐标题和活动说明（转纯文本）', () => {
    const dinner = { title: ' 冬至火锅局 ', description: '**一起**吃火锅\n\n[群](https://example.com)' };
    assert.deepEqual(cardTexts(dinner, null), { title: '冬至火锅局', description: '一起吃火锅 群' });
    assert.deepEqual(cardTexts(dinner, { title: '纪念一下', description: '  ' }), { title: '纪念一下', description: '一起吃火锅 群' });
});

check('纪念卡、相册页路径', () => {
    assert.deepEqual(parseDinnerSubpage('/dinners/12/card'), { id: 12, page: 'card' });
    assert.deepEqual(parseDinnerSubpage('/dinners/12/album/'), { id: 12, page: 'album' });
    assert.equal(parseDinnerSubpage('/dinners/12'), null);
    assert.equal(parseDinnerSubpage('/dinners/0/album'), null);
    assert.equal(parseDinnerSubpage('/dinners/12/photos'), null);
    assert.equal(dinnerAlbumPath(3), '/dinners/3/album');
    assert.equal(dinnerAlbumPath(3, { key: 'a b', photo: 7 }), '/dinners/3/album?key=a+b&photo=7');
    assert.equal(readAlbumPhotoParam(new URLSearchParams('photo=42?qq_aio_chat_type=2')), 42);
    assert.equal(readAlbumPhotoParam(new URLSearchParams('photo=abc')), null);
});

check('二维码：大写短链；公开聚餐不带密钥，私密聚餐带只看相册的密钥（不是分享密钥）', () => {
    assert.match(dinnerAlbumQrValue({ id: 5, visibility: 'public', album_key: 'X' }), /^HTTPS?:\/\/[^/]+\/A\/5$/);
    const value = dinnerAlbumQrValue({ id: 5, visibility: 'private', album_key: 'K7Q2M9X4W8R1', share_key: 'shareKey' });
    assert.match(value, /\/A\/5\/K7Q2M9X4W8R1$/);
    assert.ok(!value.toLowerCase().includes('sharekey'));
    assert.equal(value, value.toUpperCase());
});

check('大写短链能用字母数字模式编码：公开、私密（5 位编号）都是 29×29', () => {
    for (const value of ['HTTPS://WWW.DINNERPARTY.CC/A/123', 'HTTPS://WWW.DINNERPARTY.CC/A/12345/K7Q2M9X4W8R1']) {
        const qr = QRCode.create(value, { errorCorrectionLevel: 'Q' });
        assert.deepEqual(qr.segments.map(segment => segment.mode.id), ['Alphanumeric']);
        assert.equal(qrMatrix(value).size, 29, value);
    }
});

check('短链 /A/<编号>/<密钥> 转回相册页，大小写都认', () => {
    assert.deepEqual(parseAlbumShortPath('/A/123'), { id: 123, key: '' });
    assert.deepEqual(parseAlbumShortPath('/A/123/K7Q2M9X4W8R1'), { id: 123, key: 'K7Q2M9X4W8R1' });
    assert.deepEqual(parseAlbumShortPath('/a/123/k7q2m9x4w8r1/'), { id: 123, key: 'K7Q2M9X4W8R1' });
    assert.equal(parseAlbumShortPath('/A/0'), null);
    assert.equal(parseAlbumShortPath('/A/abc'), null);
    assert.equal(parseAlbumShortPath('/A/1/有中文'), null);
    assert.equal(parseAlbumShortPath('/dinners/1/album'), null);
});

check('详情页纪念卡入口的状态', () => {
    assert.equal(dinnerCardState(null), 'none');
    assert.equal(dinnerCardState({ memorial_card: {}, has_started: true }), 'ready');
    assert.equal(dinnerCardState({ memorial_card: {}, has_started: false }), 'prepare');
    assert.equal(dinnerCardState({ is_organizer: true, start_time: null, is_ended: false }), 'needsTime');
    assert.equal(dinnerCardState({ is_organizer: false, start_time: null }), 'none');
    assert.equal(dinnerCardState({ is_organizer: true, start_time: '2026-12-20T10:00:00Z' }), 'none');
});

check('相册上传状态', () => {
    assert.equal(albumUploadState(null), 'none');
    assert.equal(albumUploadState({ can_upload: true, dinner: { has_started: true, album_open: true } }), 'open');
    assert.equal(albumUploadState({ can_upload: false, dinner: { has_started: false } }), 'notStarted');
    assert.equal(albumUploadState({ can_upload: false, dinner: { has_started: true, album_open: false } }), 'closed');
    assert.equal(albumUploadState({ can_upload: false, dinner: { has_started: true, album_open: true } }), 'membersOnly');
});

check('详情页的相册入口：开始后都有，发起人随时有，管理员在开始前看到照片时也有', () => {
    assert.equal(showsDinnerAlbum(null), false);
    assert.equal(showsDinnerAlbum({ has_started: true, album: null }), false);
    assert.equal(showsDinnerAlbum({ has_started: true, album: { photo_count: 0 } }), true);
    assert.equal(showsDinnerAlbum({ has_started: false, album: { photo_count: 0 } }), false);
    assert.equal(showsDinnerAlbum({ has_started: false, is_organizer: true, start_time: null, album: { photo_count: 0 } }), true);
    assert.equal(showsDinnerAlbum({ has_started: false, album: { photo_count: 2 } }), true);
});

check('发起人随时能传：提示按其他成员的上传窗口分三种，不是发起人或旧后端不给', () => {
    assert.equal(organizerUploadPhase(null), null);
    const album = (dinner, extra = {}) => ({ can_upload: true, is_organizer: true, dinner, ...extra });
    assert.equal(organizerUploadPhase(album({ has_started: false, album_open: false, album_closes_at: null })), 'beforeStart');
    assert.equal(organizerUploadPhase(album({ has_started: false, album_open: false, album_closes_at: '2026-12-27T10:00:00Z' })), 'beforeStart');
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: true })), 'open');
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: false })), 'closed');
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: true }, { is_organizer: false })), null);
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: true }, { is_organizer: undefined })), null);
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: false }, { can_upload: false })), null);
    assert.equal(albumUploadState(album({ has_started: false, album_open: false })), 'open');
});

check('后端错误码换成多语言文案，没有错误码时用后端的文字', () => {
    assert.equal(dinnerMemoryErrorText({ code: 'DINNER_PHOTO_LIMIT', message: '后端' }), '每人在一场聚餐最多上传 30 张照片');
    assert.equal(dinnerMemoryErrorText({ code: 'DINNER_ALBUM_CLOSED' }), '相册已截止上传');
    assert.equal(dinnerMemoryErrorText({ code: 'AUTH_USER_BANNED', message: '后端' }), '通行凭证已受限，现在只能查看内容');
    assert.equal(dinnerMemoryErrorText({ status: 404 }), '相册不存在，或是要扫纪念卡上的二维码才能打开的私密相册');
    assert.equal(dinnerMemoryErrorText({ message: '别的错误' }), '别的错误');
});

check('对齐标记位置与 QR 规范一致，中心深色、内圈浅色', () => {
    assert.deepEqual(alignmentCenters(1), []);
    assert.deepEqual(alignmentCenters(3), [[22, 22]]);
    assert.deepEqual(alignmentCenters(7), [[6, 22], [22, 6], [22, 22], [22, 38], [38, 22], [38, 38]]);
    const matrix = qrMatrix('HTTPS://WWW.DINNERPARTY.CC/A/123/K7Q2M9X4W8R1');
    for (const [row, col] of alignmentCenters(matrix.version)) {
        assert.equal(matrix.dark(row, col), true);
        assert.equal(matrix.dark(row - 1, col), false);
        assert.equal(matrix.dark(row - 2, col - 2), true);
    }
});

check('条纹码点：每个深色格子正好画一次，码眼和对齐标记整块画、不画成条纹', () => {
    const matrix = qrMatrix('HTTPS://WWW.DINNERPARTY.CC/A/12345/K7Q2M9X4W8R1');
    const n = matrix.size;
    const skip = patternCells(matrix);
    assert.equal(skip(0, 0), true);
    assert.equal(skip(n - 1, 0), true);
    assert.equal(skip(n - 1, n - 1), false);
    const covered = new Map();
    for (const { row, col, length, vertical } of stripeSegments(matrix, { skip })) {
        for (let step = 0; step < length; step += 1) {
            const key = vertical ? `${row + step},${col}` : `${row},${col + step}`;
            assert.ok(!covered.has(key), `格子 ${key} 画了两次`);
            covered.set(key, true);
        }
    }
    let expected = 0;
    for (let row = 0; row < n; row += 1) {
        for (let col = 0; col < n; col += 1) {
            const want = matrix.dark(row, col) && !skip(row, col);
            if (want) expected += 1;
            assert.equal(covered.has(`${row},${col}`), want, `格子 ${row},${col}`);
        }
    }
    assert.equal(covered.size, expected);
});

const RATIOS = { '16:9': 16 / 9, '4:3': 4 / 3, '3:2': 3 / 2 };
const PHOTO_RECTS = {
    fade: { x: 0, y: 0, width: CARD_W, height: CARD_H * 0.75 },
    frame: { x: CARD_W * 0.05, y: CARD_W * 0.05, width: CARD_W * 0.9, height: CARD_H * 0.75 - CARD_W * 0.05 }
};
const combos = [];
for (const [ratioName, ratio] of Object.entries(RATIOS)) {
    for (let count = 1; count <= 4; count += 1) {
        for (const orient of ['横', '竖', '混']) {
            if (count === 1 && orient === '混') continue;
            const aspects = Array.from({ length: count }, (_, i) => (orient === '横' ? ratio : orient === '竖' ? 1 / ratio : i % 2 ? 1 / ratio : ratio));
            combos.push({ label: `${ratioName} ${count} 张${orient}`, aspects });
        }
    }
}

const overlaps = (a, b) => a.x < b.x + b.width - 0.01 && b.x < a.x + a.width - 0.01 && a.y < b.y + b.height - 0.01 && b.y < a.y + a.height - 0.01;
const assertTiles = (cells, rect, count, label) => {
    assert.deepEqual(cells.map(cell => cell.index).sort(), Array.from({ length: count }, (_, i) => i), `${label}：每张照片正好一格`);
    for (const cell of cells) {
        assert.ok(cell.width > 0 && cell.height > 0, label);
        assert.ok(cell.x >= rect.x - 0.01 && cell.y >= rect.y - 0.01 && cell.x + cell.width <= rect.x + rect.width + 0.01
            && cell.y + cell.height <= rect.y + rect.height + 0.01, `${label}：格子不出照片区`);
    }
    for (let i = 0; i < cells.length; i += 1) for (let j = i + 1; j < cells.length; j += 1) assert.ok(!overlaps(cells[i], cells[j]), `${label}：格子不重叠`);
    // 铺满：格子面积 + 白缝面积 ≈ 照片区面积（白缝最多 (n-1) 条贯穿整个照片区）
    const covered = cells.reduce((sum, cell) => sum + cell.width * cell.height, 0);
    const gaps = (count - 1) * COLLAGE_GAP * Math.max(rect.width, rect.height);
    assert.ok(covered >= rect.width * rect.height - gaps - 1, `${label}：铺满（${Math.round(covered)} / ${Math.round(rect.width * rect.height)}）`);
};

check('拼图切法：1–4 张分别有 1、2、6、22 种一刀切到底的切法', () => {
    assert.deepEqual([1, 2, 3, 4].map(n => slicingTrees(n).length), [1, 2, 6, 22]);
});

check('拼图：16:9、4:3、3:2 的横图、竖图、横竖混合，1–4 张，在两种样式的照片区都铺满、不重叠', () => {
    for (const [style, rect] of Object.entries(PHOTO_RECTS)) {
        for (const { label, aspects } of combos) {
            const { cells } = collageLayout(rect, aspects, { gap: COLLAGE_GAP });
            assertTiles(cells, rect, aspects.length, `${style} ${label}`);
        }
    }
});

check('拼图：裁切不比简单的上下等分、左右等分更多', () => {
    for (const rect of Object.values(PHOTO_RECTS)) {
        for (const { label, aspects } of combos) {
            if (aspects.length < 2) continue;
            const n = aspects.length;
            const rows = aspects.map((_, i) => ({ x: rect.x, y: rect.y + i * rect.height / n, width: rect.width, height: rect.height / n, index: i }));
            const cols = aspects.map((_, i) => ({ x: rect.x + i * rect.width / n, y: rect.y, width: rect.width / n, height: rect.height, index: i }));
            const best = collageLayout(rect, aspects, { gap: 0 });
            assert.ok(best.loss <= Math.min(collageLoss(rows, aspects, rect), collageLoss(cols, aspects, rect)) + 1e-9, label);
        }
    }
});

check('拼图：两张横图上下排、两张竖图左右排，一张照片铺满整个照片区', () => {
    const rect = PHOTO_RECTS.fade;
    for (const ratio of Object.values(RATIOS)) {
        const landscape = collageLayout(rect, [ratio, ratio]).cells;
        assert.ok(landscape.every(cell => Math.abs(cell.width - rect.width) < 0.01), '横图整行');
        const portrait = collageLayout(rect, [1 / ratio, 1 / ratio]).cells;
        assert.ok(portrait.every(cell => Math.abs(cell.height - rect.height) < 0.01), '竖图整列');
    }
    assert.deepEqual(collageLayout(rect, [16 / 9]).cells, [{ ...rect, index: 0 }]);
    assert.deepEqual(collageLayout(rect, []).cells, []);
});

check('渐变样式：拼图排在渐变走到一半之前，最下面一排延伸到照片区底边', () => {
    const rect = PHOTO_RECTS.fade;
    const fade = { from: CARD_H * 0.65, to: CARD_H * 0.75 };
    const mid = (fade.from + fade.to) / 2;
    for (const { label, aspects } of combos) {
        const cells = backgroundCells(rect, aspects, fade);
        assertTiles(cells, rect, aspects.length, label);
        assert.ok(cells.every(cell => cell.y < mid), `${label}：每格的上边都在渐变中线以上`);
        assert.ok(cells.some(cell => Math.abs(cell.y + cell.height - (rect.y + rect.height)) < 0.01), `${label}：最下面一排到底`);
    }
});

console.log(`memorial card: ${passed} passed`);
