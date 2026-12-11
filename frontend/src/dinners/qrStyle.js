import QRCode from 'qrcode';

// 纪念卡上的二维码：黑色条纹码点 + 圆角码眼。
// 内容是全大写的短链（HTTPS://WWW.DINNERPARTY.CC/A/<编号>/<相册密钥>），二维码按字母数字模式编码，格子少一半左右。
// 这里只放纯函数和绘制；排版（位置、大小）在 memorialCard.js。

export const QR_LEVEL = 'Q';
export const QR_STROKE = 0.78;
// 码眼：外框圆角半径（格）和中心点形状。中心画成正圆时，整张卡解码常把卡上的文字误当成码眼（对角线方向比例不对），
// 圆角方块的中心点在 4 种文字、两种样式、3 种尺寸下全部能解码，看起来也接近圆。
export const QR_EYE = { radius: 2.2, dot: 'rounded' };

/** 二维码矩阵 */
export function qrMatrix(value, level = QR_LEVEL) {
    const { modules, version } = QRCode.create(value, { errorCorrectionLevel: level });
    return { size: modules.size, version, dark: (row, col) => modules.get(row, col) === 1 };
}

/**
 * 对齐标记（5×5 的小方框）的中心格，与 QR 规范的表一致（第 2 版起才有）。
 * 条纹画法会让扫码器认不出它，所以它和码眼一样整块画。
 */
export function alignmentCenters(version) {
    if (version < 2) return [];
    const size = version * 4 + 17;
    const count = Math.floor(version / 7) + 2;
    const interval = size === 145 ? 26 : Math.ceil((size - 13) / (2 * count - 2)) * 2;
    const coords = [size - 7];
    for (let i = 1; i < count - 1; i += 1) coords.push(coords[i - 1] - interval);
    coords.push(6);
    coords.reverse();
    const last = coords.length - 1;
    const centers = [];
    for (let i = 0; i < coords.length; i += 1) {
        for (let j = 0; j < coords.length; j += 1) {
            if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
            centers.push([coords[i], coords[j]]);
        }
    }
    return centers;
}

/** 码眼和对齐标记占的格子：这些整块画，不画成条纹 */
export function patternCells(matrix) {
    const { size, version } = matrix;
    const centers = alignmentCenters(version);
    return (row, col) => inFinder(size, row, col)
        || centers.some(([r, c]) => Math.abs(row - r) <= 2 && Math.abs(col - c) <= 2);
}

/** 三个码眼（7×7）所在的格子 */
export function inFinder(size, row, col) {
    return (row < 7 && col < 7) || (row < 7 && col >= size - 7) || (row >= size - 7 && col < 7);
}

/**
 * 条纹码点：每个深色格子取它往右、往下还没用过的连续深色格子，哪边长就画成哪个方向的一根圆头线，单个的画成圆点。
 * 返回 [{ row, col, length, vertical }]，skip 的格子（码眼）不算。
 */
export function stripeSegments(matrix, { skip = () => false } = {}) {
    const { size, dark } = matrix;
    const used = new Uint8Array(size * size);
    const free = (row, col) => row < size && col < size && dark(row, col) && !skip(row, col) && !used[row * size + col];
    const segments = [];
    for (let row = 0; row < size; row += 1) {
        for (let col = 0; col < size; col += 1) {
            if (!free(row, col)) continue;
            let across = 1;
            while (free(row, col + across)) across += 1;
            let down = 1;
            while (free(row + down, col)) down += 1;
            const vertical = down > across;
            const length = vertical ? down : across;
            for (let step = 0; step < length; step += 1) used[(vertical ? row + step : row) * size + (vertical ? col : col + step)] = 1;
            segments.push({ row, col, length, vertical });
        }
    }
    return segments;
}

function roundedRect(ctx, x, y, width, height, radius, { begin = true } = {}) {
    const r = Math.min(radius, width / 2, height / 2);
    if (begin) ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
}

/**
 * 画二维码：(x, y) 起的 size×size 正方形，四周留 1 格白边。
 * level、stroke 只给测试调参用，页面里用默认值。
 */
export function drawStyledQr(ctx, { value, x, y, size, ink, paper, level = QR_LEVEL, stroke = QR_STROKE, eye = QR_EYE }) {
    const matrix = qrMatrix(value, level);
    const n = matrix.size;
    const cell = size / (n + 2);
    const ox = x + cell;
    const oy = y + cell;

    ctx.save();
    ctx.fillStyle = paper;
    ctx.fillRect(x, y, size, size);
    ctx.strokeStyle = ink;
    ctx.fillStyle = ink;
    ctx.lineCap = 'round';
    ctx.lineWidth = cell * stroke;
    for (const { row, col, length, vertical } of stripeSegments(matrix, { skip: patternCells(matrix) })) {
        const cx = ox + (col + 0.5) * cell;
        const cy = oy + (row + 0.5) * cell;
        ctx.beginPath();
        if (length === 1) {
            ctx.arc(cx, cy, cell * Math.min(0.5, stroke / 2 + 0.05), 0, Math.PI * 2);
            ctx.fill();
            continue;
        }
        ctx.moveTo(cx, cy);
        ctx.lineTo(vertical ? cx : cx + (length - 1) * cell, vertical ? cy + (length - 1) * cell : cy);
        ctx.stroke();
    }

    // 圆角码眼：外框是 7 格的圆角方环（1 格粗），里面是 3 格的圆点
    for (const [row, col] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
        const ex = ox + col * cell;
        const ey = oy + row * cell;
        roundedRect(ctx, ex, ey, cell * 7, cell * 7, cell * eye.radius);
        roundedRect(ctx, ex + cell, ey + cell, cell * 5, cell * 5, cell * Math.max(0, eye.radius - 0.9), { begin: false });
        ctx.fill('evenodd');
        if (eye.dot === 'circle') {
            ctx.beginPath();
            ctx.arc(ex + cell * 3.5, ey + cell * 3.5, cell * 1.5, 0, Math.PI * 2);
        } else {
            roundedRect(ctx, ex + cell * 2, ey + cell * 2, cell * 3, cell * 3, cell * Math.min(1, eye.radius * 0.45));
        }
        ctx.fill();
    }
    // 对齐标记：5 格的圆角方环 + 中间 1 格的圆点
    for (const [row, col] of alignmentCenters(matrix.version)) {
        const ax = ox + (col - 2) * cell;
        const ay = oy + (row - 2) * cell;
        roundedRect(ctx, ax, ay, cell * 5, cell * 5, cell * 1.6);
        roundedRect(ctx, ax + cell, ay + cell, cell * 3, cell * 3, cell * 0.8, { begin: false });
        ctx.fill('evenodd');
        ctx.beginPath();
        ctx.arc(ax + cell * 2.5, ay + cell * 2.5, cell * 0.55, 0, Math.PI * 2);
        ctx.fill();
    }
    ctx.restore();
}
