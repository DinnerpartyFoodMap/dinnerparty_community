// 图标对照表（frontend/doc/DESIGN_SYSTEM.md 第 6 节）：业务里写语义名，网页用 Material Symbols、iOS 原生用 SF Symbols，
// 两端同一含义。新增图标在这里加一行；npm run test:design-lint 会拦下在别处直接写的 SF Symbol 名。
// 选中 / 已收藏等实心状态：网页用同一个 Material 名加 FILL 1，原生用 .fill 变体（两个语义名）。
const ICONS = Object.freeze({
    // 地图工具栏与浮动按钮
    search: ['search', 'magnifyingglass'],
    add: ['add_location_alt', 'plus.circle.fill'],
    addCancel: ['close', 'xmark.circle.fill'],
    filter: ['filter_list', 'line.3.horizontal.decrease.circle'],
    filterActive: ['filter_list', 'line.3.horizontal.decrease.circle.fill'],
    clearFilter: ['filter_alt_off', 'xmark.circle'],
    include: ['check', 'checkmark'],
    exclude: ['block', 'nosign'],
    random: ['casino', 'dice'],
    redraw: ['filter_center_focus', 'scope'],
    centerMap: ['map', 'map'],
    centerLocation: ['my_location', 'location'],
    // 定位开关：关 / 开但地图已拖走（原生用选中底区分）与 获取中、开·跟随
    locate: ['location_searching', 'location'],
    locateActive: ['my_location', 'location.fill'],
    alongRoute: ['route', 'point.topleft.down.to.point.bottomright.curvepath'],
    journey: ['menu_book', 'book.closed'],
    dinners: ['restaurant', 'fork.knife'],
    dateTime: ['calendar_month', 'calendar'],
    companion: ['emoji_people', 'figure.stand'],
    admin: ['admin_panel_settings', 'gearshape.2'],
    guide: ['help', 'questionmark.circle'],
    feedback: ['feedback', 'exclamationmark.bubble'],
    language: ['translate', 'globe'],
    translate: ['translate', 'character.bubble'],
    retry: ['refresh', 'arrow.clockwise'],
    // 小伙伴时间线
    prevDay: ['chevron_left', 'chevron.left'],
    nextDay: ['chevron_right', 'chevron.right'],
    prevQuestion: ['chevron_left', 'chevron.left'],
    nextQuestion: ['chevron_right', 'chevron.right'],
    moments: ['star', 'star'],
    // 地点与店卡
    place: ['location_on', 'mappin.and.ellipse'],
    placeRow: ['location_on', 'mappin.circle.fill'],
    share: ['ios_share', 'square.and.arrow.up'],
    navigate: ['directions', 'arrow.triangle.turn.up.right.diamond.fill'],
    favorite: ['favorite', 'heart'],
    favoriteFill: ['favorite', 'heart.fill'],
    create: ['add_circle', 'plus.circle'],
    edit: ['edit', 'pencil'],
    report: ['flag', 'flag'],
    hidden: ['visibility_off', 'eye.slash'],
    diaries: ['auto_stories', 'book.pages'],
    dinners: ['photo_library', 'photo.on.rectangle.angled'],
    comments: ['chat_bubble', 'text.bubble'],
    writeComment: ['add_comment', 'square.and.pencil'],
    details: ['info', 'info.circle'],
    // 行内提示条（功能第一次打开时的说明）
    hint: ['info', 'info.circle'],
    addPhoto: ['add_photo_alternate', 'photo.badge.plus'],
    photo: ['image', 'photo'],
    riskWarning: ['warning', 'exclamationmark.triangle'],
    // 评价四档（设计参考 1.4）
    thumbUp: ['thumb_up', 'hand.thumbsup'],
    thumbUpFill: ['thumb_up', 'hand.thumbsup.fill'],
    profileMore: ['more_horiz', 'ellipsis'],
    thumbDown: ['thumb_down', 'hand.thumbsdown'],
    thumbDownFill: ['thumb_down', 'hand.thumbsdown.fill'],
    // 账号与住民
    account: ['account_circle', 'person.crop.circle'],
    profile: ['badge', 'person.text.rectangle'],
    unblock: ['how_to_reg', 'person.crop.circle.badge.checkmark'],
    // 同好（自己主页头栏的入口）与关注 / 取消关注
    community: ['group', 'person.2'],
    follow: ['person_add', 'person.badge.plus'],
    unfollow: ['person_remove', 'person.badge.minus'],
    block: ['block', 'hand.raised'],
    // 注册与找回密码：是否完成 QQ 验证
    qqUnverified: ['radio_button_unchecked', 'circle.dashed'],
    qqWaiting: ['progress_activity', 'hourglass'],
    qqVerified: ['check_circle', 'checkmark.circle.fill'],
    qqFailed: ['error', 'exclamationmark.circle.fill'],
    logout: ['logout', 'rectangle.portrait.and.arrow.right'],
    adminBadge: ['verified_user', 'checkmark.shield.fill'],
    // 管理后台各分区
    adminUsers: ['group', 'person.2.fill'],
    adminTasteAxes: ['restaurant', 'fork.knife'],
    adminTags: ['sell', 'tag.fill'],
    adminWhitelist: ['checklist', 'checklist'],
    adminNotices: ['campaign', 'megaphone.fill'],
    adminExhibitions: ['confirmation_number', 'ticket.fill'],
    adminVenues: ['stadium', 'building.2.fill'],
    adminFeedback: ['forum', 'bubble.left.and.bubble.right.fill'],
    adminAudit: ['manage_search', 'doc.text.magnifyingglass'],
    // 协议与备案
    terms: ['description', 'doc.plaintext'],
    privacy: ['privacy_tip', 'hand.raised'],
    icp: ['article', 'doc.text'],
    gongan: ['verified_user', 'checkmark.shield'],
    // 反馈类型
    feedbackBug: ['bug_report', 'ladybug'],
    feedbackSuggestion: ['lightbulb', 'lightbulb'],
    feedbackReport: ['report', 'exclamationmark.shield'],
    feedbackAccount: ['manage_accounts', 'person.crop.circle.badge.questionmark'],
    feedbackOther: ['chat_bubble', 'ellipsis.bubble']
});

function entry(name) {
    const pair = ICONS[name];
    if (!pair) throw new Error(`Unknown icon "${name}" (add it to iconRegistry.js)`);
    return pair;
}

/** 网页 Material Symbols 名 */
export function materialIcon(name) {
    return entry(name)[0];
}

/** iOS 原生 SF Symbols 名 */
export function sfSymbol(name) {
    return entry(name)[1];
}

export const ICON_NAMES = Object.freeze(Object.keys(ICONS));
