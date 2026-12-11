// 纪念卡背景拼图：1 张时放大铺满；2–4 张时把照片区切成若干格拼满，挑裁切最少的切法。
//
// 切法是「一刀切到底」的分割树：每层整行上下排（column）或整列左右排（row），子节点再往另一个方向切，
// 1–4 张的所有这种切法都试一遍。同一层里各格的宽或高按照片比例分（横图占得矮、竖图占得窄），
// 也试几种介于等分和按比例分之间的分法；照片放进哪一格也试遍所有顺序。
// 裁切损失 = 各格「照片被裁掉的面积比例」按格子面积加权；格子太窄（看不清）、大小悬殊另外加罚。
// 损失相同时保留原顺序、选列表里靠前的切法，结果不随机。

export const COLLAGE_MAX = 4;
const BLENDS = [1, 0.5, 0];
// 格子短边小于照片区短边的这个比例就算太窄；格子大小差得太多也扣分（一大几小看起来不像拼图）
const THIN = 0.25;
const BALANCE = 0.12;

/** n 张照片的所有分割树（叶子是照片位，按从上到下、从左到右的顺序编号） */
export function slicingTrees(n, dir = null) {
    if (n === 1) return ['leaf'];
    const dirs = dir ? [dir] : ['column', 'row'];
    const trees = [];
    for (const current of dirs) {
        const next = current === 'column' ? 'row' : 'column';
        for (const parts of compositions(n)) {
            if (parts.length < 2) continue;
            for (const children of product(parts.map(part => slicingTrees(part, next)))) {
                trees.push({ dir: current, children });
            }
        }
    }
    return trees;
}

function compositions(n) {
    if (n === 0) return [[]];
    const out = [];
    for (let first = 1; first <= n; first += 1) for (const rest of compositions(n - first)) out.push([first, ...rest]);
    return out;
}

function product(lists) {
    return lists.reduce((acc, list) => acc.flatMap(prefix => list.map(item => [...prefix, item])), [[]]);
}

function permutations(items) {
    if (items.length <= 1) return [items];
    return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
}

function leafCount(node) {
    return node === 'leaf' ? 1 : node.children.reduce((sum, child) => sum + leafCount(child), 0);
}

/** 子树不裁切时的自然宽高比：上下排 1/Σ(1/a)，左右排 Σa */
function naturalAspect(node, aspects, offset) {
    if (node === 'leaf') return aspects[offset];
    let index = offset;
    const values = node.children.map(child => {
        const value = naturalAspect(child, aspects, index);
        index += leafCount(child);
        return value;
    });
    return node.dir === 'column' ? 1 / values.reduce((sum, a) => sum + 1 / a, 0) : values.reduce((sum, a) => sum + a, 0);
}

function place(node, rect, aspects, offset, blend, gap, cells) {
    if (node === 'leaf') {
        cells.push({ ...rect, slot: offset });
        return;
    }
    const vertical = node.dir === 'column';
    let index = offset;
    const natural = node.children.map(child => {
        const value = naturalAspect(child, aspects, index);
        index += leafCount(child);
        return vertical ? 1 / value : value;
    });
    const total = natural.reduce((sum, value) => sum + value, 0);
    const k = node.children.length;
    const shares = natural.map(value => (1 - blend) / k + blend * value / total);
    const extent = (vertical ? rect.height : rect.width) - gap * (k - 1);
    let cursor = vertical ? rect.y : rect.x;
    index = offset;
    node.children.forEach((child, i) => {
        const size = i === k - 1 ? (vertical ? rect.y + rect.height : rect.x + rect.width) - cursor : extent * shares[i];
        const childRect = vertical
            ? { x: rect.x, y: cursor, width: rect.width, height: size }
            : { x: cursor, y: rect.y, width: size, height: rect.height };
        place(child, childRect, aspects, index, blend, gap, cells);
        index += leafCount(child);
        cursor += size + gap;
    });
}

/** 一种拼法的损失：裁掉的面积比例（按格子面积加权）+ 太窄的格子的罚分 */
export function collageLoss(cells, aspects, rect) {
    const area = rect.width * rect.height;
    const short = Math.min(rect.width, rect.height);
    let loss = 0;
    for (const cell of cells) {
        const cellAspect = cell.width / cell.height;
        const imageAspect = aspects[cell.index];
        const crop = 1 - Math.min(cellAspect, imageAspect) / Math.max(cellAspect, imageAspect);
        loss += crop * (cell.width * cell.height) / area;
        const thin = Math.min(cell.width, cell.height) / short;
        if (thin < THIN) loss += (THIN - thin) * 2;
    }
    const areas = cells.map(cell => cell.width * cell.height);
    loss += BALANCE * (1 - Math.min(...areas) / Math.max(...areas));
    return loss;
}

/**
 * 拼图排版。
 * @param {{x:number,y:number,width:number,height:number}} rect 照片区
 * @param {number[]} aspects 每张照片的宽高比（宽/高）
 * @returns {{ cells: {x,y,width,height,index}[], loss: number }} index 是照片在 aspects 里的序号
 */
export function collageLayout(rect, aspects, { gap = 8 } = {}) {
    const list = aspects.slice(0, COLLAGE_MAX).map(value => (Number.isFinite(value) && value > 0 ? value : 1));
    if (list.length <= 1) return { cells: list.length ? [{ ...rect, index: 0 }] : [], loss: 0 };
    let best = null;
    const orders = permutations(list.map((_, index) => index));
    slicingTrees(list.length).forEach((tree, treeIndex) => {
        orders.forEach((order, orderIndex) => {
            const ordered = order.map(index => list[index]);
            for (const blend of BLENDS) {
                const raw = [];
                place(tree, rect, ordered, 0, blend, gap, raw);
                const cells = raw.map(({ slot, ...box }) => ({ ...box, index: order[slot] }));
                const loss = collageLoss(cells, list, rect);
                // 平手时：保持原顺序优先，其次切法靠前、按比例分优先
                const rank = [loss, orderIndex === 0 ? 0 : 1, treeIndex, BLENDS.indexOf(blend)];
                if (!best || compareRank(rank, best.rank) < 0) best = { rank, cells, loss };
            }
        });
    });
    return { cells: best.cells, loss: best.loss };
}

function compareRank(a, b) {
    if (Math.abs(a[0] - b[0]) > 1e-6) return a[0] - b[0];
    for (let i = 1; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
}
