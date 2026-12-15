const ENTRY_GAP = 14;

/** iPad 的按钮组在右上角（视口坐标）：入口排在它正下方、水平居中；没有按钮组时回到原来的位置。 */
export function exhibitionHome(buttons, parentRect, { top, right, width }) {
    if (!buttons || !parentRect) return { top, right, width };
    const narrow = 72;
    const center = (buttons.left + buttons.right) / 2;
    return { top: buttons.bottom + ENTRY_GAP - parentRect.top, right: Math.max(8, parentRect.right - center - narrow / 2), width: narrow };
}

/** 顶部公告（居中、默认整宽）给右上角的按钮组让出左右两边的宽度：原生按钮画在网页之上，会盖住公告的关闭钮。 */
export function noticeBesideButtons(buttons, viewportWidth = window.innerWidth) {
    if (!buttons) return undefined;
    return { width: `min(960px, calc(100% - ${2 * Math.round(viewportWidth - buttons.left + 12)}px))` };
}

// Compare the entry's home position with the actual rendered notice, in viewport coordinates.
export function getExhibitionTop(homeRect, noticeRect, parentTop = 0) {
    const overlaps = noticeRect && homeRect.right > noticeRect.left && homeRect.left < noticeRect.right
        && homeRect.bottom > noticeRect.top && homeRect.top < noticeRect.bottom;
    return Math.ceil((overlaps ? noticeRect.bottom + 8 : homeRect.top) - parentTop);
}
