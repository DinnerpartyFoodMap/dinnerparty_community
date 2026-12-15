import React, { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react';
import { flushSync } from 'react-dom';
import Tooltip from "../components/primitives/Tooltip";
import Button from "../components/primitives/Button";
import ManagePanel from "../places/components/ManagePanel";
import AddForm from "../places/components/AddPlaceForm";
import { PLACE_DESCRIPTION_MIN_LENGTH, placeDescriptionTooShort } from "../places/placeDescription";
import PlaceDetailPanel, { PlaceCardDetails, parseImages as parsePlaceImages } from "../places/components/PlaceDetailPanel";
import Markdown from "../components/markdown/Markdown";
import PlaceRatingPanel from "../places/components/PlaceRatingPanel";
import PlaceCheckInPanel from "../places/components/PlaceCheckInPanel";
import usePlaceCheckIn from "../places/hooks/usePlaceCheckIn";
import { ratingChromeSheet, ratingSheetAction } from "../places/ratingChromeSheet";
import { checkInChromeSheet, checkInSheetAction } from "../places/checkInChromeSheet";
import { chooseRating, withdrawRating } from "../places/ratingActions";
import RatingPredictionValue from "../places/components/RatingPredictionValue";
import CompanionRoam from '../companion/CompanionRoam';
import usePlaceRating from "../places/hooks/usePlaceRating";
import usePlaceComments from "../places/hooks/usePlaceComments";
import usePlaceCommentForm from "../places/hooks/usePlaceCommentForm";
import PlaceCommentList from "../places/components/PlaceCommentList";
import { appendCommentsToDetail, canCommentOn, commentEntryLabel } from "../places/placeComments";
import TranslateToggle from "../translation/TranslateToggle";
import useContentTranslation from "../translation/useContentTranslation";
import { placeTexts, translateComments } from "../translation/contentTranslation";
import { useConfirm } from "../components/feedback/Confirm";
import useVisitEvidence from '../places/useVisitEvidence';
import useDetailInterest from '../places/useDetailInterest';
import { RATING_TIERS, isAvoidedPlace, hasExploreTag, tierForAverage, ratingTierFor, tierLabel, formatAverage, summaryText, summaryFromPlace, ratingDisplay, ratingPlaceForViewer } from "../places/rating";
import useDarkMode from "../theme/useDarkMode";
import { useSearchPanel } from "../discovery/hooks/useSearchPanel";
import { useExternalSearch } from '../discovery/hooks/useExternalSearch';
import { currentMapCenter, unmarkedExternalPlaces } from '../discovery/externalSearch';
import ScrollableView from "../components/layout/ScrollableView";
import Notice from "../components/feedback/Notice";
import { DEFAULT_DARK_PRIMARY, DEFAULT_PRIMARY, getThemeColor, pickContrastTextColor } from "../theme/theme";
import defaultAvatar from '../img/default.png';
import AlongRoutePanel from "../discovery/components/AlongRoutePanel";
import useNativeAlongRoute from "../discovery/useNativeAlongRoute";
import { recordPlaceBehavior, sharePlaceContent, copyPlaceContent } from "../places/placeBehavior";
import { buildShareCardModel } from "../places/shareCard";
import useShareCard from "../places/hooks/useShareCard";
import RandomFoodPanel from "../discovery/components/RandomFoodPanel";
import IconButton from '../components/primitives/IconButton';
import useRandomFood from '../discovery/hooks/useRandomFood';
import { randomFoodChromeSheet } from '../discovery/randomFoodSheet';
import { Exposure } from '../journey/feedback';
import { usePlaceDiaryCount } from '../journey/PlaceDiaryList';
import { placeDinnerCount } from '../dinners/PlaceDinnerList';
import { buildPublicUrl, getRuntimeConfig, imageThumbnailUrl } from '../platform/runtimeConfig';
import { shareContent, copyText } from '../platform/share';
import { openExternal } from '../platform/navigation';
import { amapNavigationLink } from './amapNavigation';
import { getPlatform, APP_VERSION, isPluginAvailable } from '../platform/env';
import { AnimatePresence, motion } from 'motion/react';
import ResponsivePanel from '../components/overlay/ResponsivePanel';
import { fetchProfileFavorites } from '../api/client';
import MotionSurface, { useOverlayEntry } from '../components/overlay/MotionSurface';
import MapAnchoredCard from './MapAnchoredCard';
import AnchoredPopover from '../components/overlay/AnchoredPopover';
import MapPanel from './MapPanel';
import { useLayoutPolicy, useMotionFlags } from '../motion/MotionProvider';
import { getPreset } from '../motion/presets';
import { placeKey } from './cluster/engine';
import { cardAvoidance, projectToContainer } from './viewport';
import { useMapChrome } from './useMapChrome';
import { nextNativeSheetIdentity } from '../platform/nativeMapChrome';
import MapOnboarding from './MapOnboarding';
import { buildOnboardingSteps, readOnboardingSeen, rememberOnboardingSeen } from './onboarding';
import { useFeatureIntro } from './featureIntro';
import { getOverlayEntries, subscribeOverlays } from '../components/overlay/overlayStack';
import { ExhibitionPanel } from './MapExhibition';
import { exhibitionChromeSheet, exhibitionRandomOrigin, exhibitionVenue } from './exhibition';
import {
    lastModifierOf, lastModifierText, userPlacesTitle, userPlacesSummary, userPlacesMessage, userPlacesChipText,
    userPlaceDetail, isHiddenPlace, userPlaceBadge, userPlaceRowId, userPlaceFromRowId, userPlacesActions, userPlacesChromeSheet
} from './userPlaces';
import './badges.css';
import { attentionPlaceCount, isHeldPlace, isManualReviewPlace, moderationReasonTexts } from '../places/placeModeration';
import { imageModerationOpenCount } from '../admin/imageModerationModel';
import { exhibitionIconSource } from '../components/primitives/ExhibitionIcon';
import SkinIcon from '../skins/SkinIcon';
import SkinAvatarFrame, { useSkinDefaultAvatar } from '../skins/SkinAvatar';
import { SkinFrame, SkinOrnaments, useSkinFrameActive } from '../skins/SkinDecor';
import { useSkinRevision } from '../skins/useSkin';
import { nativeImageSource, nativeSkinChrome, nativeSkinIcon } from '../skins/nativeSkin';
import { markdownToNativeInline, markdownToPlainText } from '../components/markdown/markdownText';
import { placeReportPrefill } from '../feedback/feedbackTypes';
import LegalLinks from '../auth/components/LegalLinks.jsx';
import { useAuth } from '../auth/AuthContext';
import { resolveAvatarUrl } from '../auth/avatarUrl.js';
import { LEGAL_PAGE_IDS, legalPageSymbol, legalPageTitle, legalPageUrl } from '../auth/legalPages';
import { t, tx } from '../i18n/index.js';
import { chooseLanguage } from '../components/overlay/chooseLanguage.js';
import PlaceFilterPanel from '../places/components/PlaceFilterPanel';
import MapListMode from './MapListMode';
import useNativePlaceForm, { supportsNativePlaceForm } from '../places/hooks/useNativePlaceForm';
import { emptyPlaceContent, placeDraftSource, openPlaceDraft, persistPlaceDraft, discardPlaceDraft } from '../places/addPlaceDraft';
import { DEFAULT_PLACE_FILTER, isPlaceFilterActive } from '../places/placeFilter';
import { loadPlaceRegions, peekPlaceRegions } from '../places/placeRegions';
import { aiRecommendationDisplay, aiRecommendationFilterText } from '../discovery/aiRecommendations.js';
import { applyFilterSheetInput, applyFilterSheetRow, filterChromeSheet } from '../places/filterChromeSheet';
import { loadCategoryAliases, loadCategoryDirectory } from '../places/categoryDirectory';
import { materialIcon, sfSymbol } from '../platform/iconRegistry.js';
import { noticeBesideButtons } from './exhibitionLayout';
import { clusterMembersChromeSheet, clusterMemberRowId, clusterMemberDetail, clusterMembersTitle, findClusterMember } from './clusterMembers';

const POPUP_GHOST_CLICK_GUARD_MS = 400;
// 窄屏底部元素需要避开底部安全区（iPhone 主屏指示条、Android 手势条）；桌面与多数浏览器场景下为 0
const BOTTOM_INSET = 'var(--safe-bottom, env(safe-area-inset-bottom, 0px))';
const aboveBottomInset = (px) => `calc(${px}px + ${BOTTOM_INSET})`;
// 备案号：App 与网站的 ICP、公安备案号分开配置（见 runtimeConfig），没配置的不显示
const { icpBeian: ICP_BEIAN, gonganBeian: GONGAN_BEIAN } = getRuntimeConfig();

function getPlaceKey(place) {
    if (place?.id !== undefined && place?.id !== null && String(place.id) !== '') {
        return `id:${place.id}`;
    }

    const longitude = Number(place?.longitude);
    const latitude = Number(place?.latitude);
    if (Number.isFinite(longitude) && Number.isFinite(latitude)) {
        return `coord:${longitude.toFixed(6)},${latitude.toFixed(6)}`;
    }

    return `name:${String(place?.name || place?.address || '').trim()}`;
}

function buildNavigationTargets(place, platform) {
    const latitude = Number(place?.latitude);
    const longitude = Number(place?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return [];

    const rawLabel = (place?.name || place?.address || t('map:ui.nav.destination')).trim();
    const label = encodeURIComponent(rawLabel);

    return [
        {
            id: 'system-default',
            name: t('map:ui.nav.systemMap'),
            url: `geo:${latitude},${longitude}?q=${latitude},${longitude}(${label})`,
            mobileOnly: true,
            prefersLocationHref: true
        },
        {
            id: 'apple-maps',
            name: t('map:ui.nav.appleMaps'),
            url: `http://maps.apple.com/?daddr=${latitude},${longitude}&q=${label}`,
            iosOnly: true,
            prefersLocationHref: true
        },
        {
            id: 'amap',
            name: t('map:ui.nav.amap'),
            ...amapNavigationLink({ longitude, latitude, name: rawLabel }, platform)
        },
        {
            id: 'tencent',
            name: t('map:ui.nav.tencentMap'),
            url: `https://apis.map.qq.com/uri/v1/routeplan?type=drive&tocoord=${latitude},${longitude}&to=${label}&policy=0&referer=yUYUko_food_MAP`
        },
        {
            id: 'google',
            name: 'Google Maps',
            url: `https://www.google.com/maps/dir/?api=1&destination=${latitude},${longitude}`
        }
    ];
}

// ---- 分享工具函数 ----

function buildPlaceShareUrl(place) {
    const id = place?.id;
    if (!id) return '';
    // 公开 HTTPS 地址：App 内的本地 origin（https://localhost 等）不能用于分享
    return buildPublicUrl(`/p/${id}`);
}

function buildAmapShareUrl(place) {
    const id = place?.id;
    if (!id) return '';
    return buildPublicUrl(`/p/${id}?nav=amap`);
}

async function buildPlaceClipboardText(place, backendUrl) {
    const name = place?.name || t('map:ui.unknownPlace');
    const link = buildPlaceShareUrl(place);

    // 优先使用已有地址，否则通过服务端代调的高德逆地理编码获取详细地址（Web 服务 key 只保存在服务端）
    let address = place?.address || '';
    if (!address && place?.longitude && place?.latitude && backendUrl) {
        try {
            const location = `${Number(place.longitude)},${Number(place.latitude)}`;
            const res = await fetch(`${backendUrl}/api/amap/regeo?location=${encodeURIComponent(location)}`);
            if (res.ok) {
                const data = await res.json();
                if (data?.formatted_address) {
                    address = data.formatted_address;
                }
            }
        } catch (e) {
            // 忽略逆地理编码失败
        }
    }

    return `${name}${address ? '\n' + address : ''}\n${link}`;
}

async function copyToClipboard(text) {
    return copyText(text);
}

// ---- ShareOptionButton 组件 ----

function ShareOptionButton({ icon, label, description, onClick, dark }) {
    return (
        React.createElement(Button, {
            onClick,
            style: {
                background: 'transparent',
                border: '1px solid var(--color-border)',
                color: 'var(--color-text-primary)',
                padding: '10px 12px',
                borderRadius: 'var(--radius-sm)',
                textAlign: 'left',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 10
            },
            full: true
        },
            React.createElement('span', { className: 'material-symbols-outlined', style: { fontSize: 24, flexShrink: 0, marginTop: 2 } }, icon),
            React.createElement('div', { style: { flex: 1 } },
                React.createElement('div', { style: { fontSize: 15, fontWeight: 500 } }, label),
                React.createElement('div', { style: { fontSize: 11, color: 'var(--color-text-secondary)', marginTop: 2 } }, description)
            )
        )
    );
}

// 原生图集：方块（148pt，3 倍屏约 450px）用 OSS 缩略图，点开的大图用原图
const NATIVE_GALLERY_THUMB_WIDTH = 450;
function nativeGalleryGroup(id, title, value) {
    const images = parsePlaceImages(value);
    return { id, title, images, thumbnails: images.map((url) => imageThumbnailUrl(url, NATIVE_GALLERY_THUMB_WIDTH)) };
}

export default function MapUI(props) {
    const { feedback } = props;
    const {
        places,
        mapRef,
        userLocationMarkerRef,
        backendUrl,
        token,
        containerRef,
        searchTerm,
        setSearchTerm,
        clearSearch,
        searchResetKey,
        searchServer,
        searchResults,
        searchFailed = false,
        aiThinking,
        aiRecommendations = [],
        onProgrammaticMapMove,
        onSelectSuggestion,
        mapReady,
        searching,
        tipText,
        customThemeColor,
        customThemeSecondary,
        onAlongRouteResults,
        onSelectAlongRoutePlace,
        onSelectRandomPlace,
        clusterMembers,
        onCloseClusterMembers,
        onSelectClusterMember,
        authPending,
        onLocateButton,
        locateState = null,
        addMode,
        handleToggleAddMode,
        addPlaceTipText,
        selectedPlace,
        userFilter = null,
        onOpenUserPlaces,
        onExitUserPlaces,
        onRetryUserPlaces,
        onSetUserPlacesBlocked,
        onSelectUserPlace,
        placeFilter = DEFAULT_PLACE_FILTER,
        onPlaceFilterChange,
        openManagePanel,
        ensurePlaceDetail,
        openCreateFromPoi,
        openCommentPanel,
        closePopup,
        manageOpen,
        manageEdit,
        setManageEdit,
        manageSubmitting,
        manageMessage,
        canDirectManage,
        onManageClose,
        onManageSave,
        onManageDelete,
        onManageSubmitRequest,
        onManagePickPosition,
        addingPos,
        addingPrefill,
        onAddCancel,
        onAddSubmit,
        addSubmitting,
        favoriteIds,
        favoriteLoading,
        onToggleFavorite,
        isAuthenticated,
        currentUser,
        isAdmin,
        onRequireAuth,
        onOpenDinners,
        onOpenAdmin,
        onOpenPosterExport,
        onOpenFeedback,
        desktopHeaderMenu,
        randomFoodRequestId = 0,
        alongRouteRequestId = 0,
        onboardingRequestId = 0,
        exhibition = null,
        exhibitionOpen = false,
        onCloseExhibition,
        onButtonsRectChange,
        pickerMode,
        pickerContext,
        pickerPlacesOnly,
        pickedPlaces,
        onPickPlace,
        onRemovePickedPlace,
        onPickerClose,
        pickerTitle,
        onPickPoint,
        showTip,
        onRatingSummary,
        chromeOwner = false,
        nativeOverlayActive = false
    } = props;

    const ua = navigator.userAgent || '';
    const platform = getPlatform();
    // 布局策略集中判断（640px 窄屏基线）
    const layout = useLayoutPolicy();
    const motionFlags = useMotionFlags();
    const iosApp = platform === 'ios';
    // iPad 与 iPhone 共用工具栏、抽屉和搜索会话。路线留白和网页弹窗仍按窗口宽度计算。
    const iosMap = iosApp && !pickerMode;
    const isNarrow = layout.narrow || iosMap;
    // iPadOS 默认以桌面版 UA 访问，需要结合触点数判断
    const isIOS = platform === 'ios' || /iPad|iPhone|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
    const isAndroid = platform === 'android' || /Android/i.test(ua);
    const isMobile = isIOS || isAndroid;

    const navigationTargets = (selectedPlace ? buildNavigationTargets(selectedPlace, platform) : []).filter((item) => {
        if (item.iosOnly && !isIOS) return false;
        if (item.mobileOnly && !isMobile) return false;
        return true;
    });

    const hasNavigationTarget = navigationTargets.length > 0;

    const recordSelectedPlaceBehavior = (eventType, channel) => {
        if (!isAuthenticated || authPending || currentUser?.is_banned || selectedPlace?.isMarked === false) return;
        void recordPlaceBehavior(backendUrl, token, selectedPlace?.id, eventType, channel);
    };

    const handleSharePlace = async (channel) => {
        // Capture the place/auth closure before the OS share UI can change focus.
        const record = recordSelectedPlaceBehavior;
        const isAmap = channel === 'amap';
        const url = isAmap ? buildAmapShareUrl(selectedPlace) : buildPlaceShareUrl(selectedPlace);
        // 地点卡片的大标题是“店名 · 分类”，与后端分享页（backend/routes/placeShare.js）的卡片标题一致：
        // 通过系统分享面板发到 QQ 时，QQ 直接用分享文字作卡片标题，所以文字里不再带详情
        const placeTitle = selectedPlace.category
            ? t('map:ui.share.placeTitle', { name: selectedPlace.name, category: selectedPlace.category })
            : selectedPlace.name;
        const title = isAmap ? t('map:ui.share.navigateTitle', { name: selectedPlace.name }) : placeTitle;
        const text = isAmap
            ? t('map:ui.share.navigateText', { name: selectedPlace.name, address: selectedPlace.address ? ' · ' + selectedPlace.address : '' })
            : placeTitle;
        setShareOpen(false);
        const result = await sharePlaceContent({
            data: { title, text, url },
            // 系统分享面板（网页端取决于浏览器支持；App 内为原生分享）。取消分享不算失败、也不复制
            nativeShare: (data) => shareContent(data),
            copy: copyToClipboard,
            record,
            channel
        });
        if (result === 'copied' && showTip) showTip(isAmap ? t('map:ui.share.amapLinkCopied') : t('map:ui.share.linkCopied'));
    };

    const openNavigationTarget = (target) => {
        if (!target || !target.url) return;
        recordSelectedPlaceBehavior('navigation', target.id);

        // 交给系统打开：App 内可唤起已安装的地图应用，未安装时回退到浏览器（高德为 fallbackUrl 的网页版）
        openExternal(target.url, { sameWindow: isMobile && target.prefersLocationHref, fallbackUrl: target.fallbackUrl }).then((opened) => {
            if (!opened && showTip) showTip(t('map:ui.nav.openFailed'));
        });
    };

    const handleNavigate = () => {
        if (!hasNavigationTarget) return;

        setNavPickerOpen(true);
    };

    const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
    const [searchResultsVisible, setSearchResultsVisible] = useState(true);
    const [detailOpen, setDetailOpen] = useState(false);
    const [detailFocus, setDetailFocus] = useState(null);
    // 地点小卡上的「相关日记 N 篇」：只统计仍公开的日记，按篇计数
    const diaryCount = usePlaceDiaryCount(selectedPlace && selectedPlace.isMarked !== false && !pickerMode ? selectedPlace.id : null, backendUrl);
    const openDiaries = () => { setDetailFocus('diaries'); setDetailOpen(true); };
    // 「在这里办过的聚餐 N 场」：数量随地点详情下发
    const dinnerCount = pickerMode ? 0 : placeDinnerCount(selectedPlace);
    const openDinners = () => { setDetailFocus('dinners'); setDetailOpen(true); };
    // 评价：小卡显示汇总，点开评价面板查看分布、按口味加权并选择自己的评价
    const ratingPlaceId = selectedPlace && selectedPlace.isMarked !== false && !pickerMode ? selectedPlace.id : null;
    const placeRating = usePlaceRating({ backendUrl, token: isAuthenticated ? token : null, placeId: ratingPlaceId, onSummary: onRatingSummary });
    const [ratingOpen, setRatingOpen] = useState(false);
    const [checkInTarget, setCheckInTarget] = useState(null);
    const [checkInResult, setCheckInResult] = useState(null);
    // 公开标记的快照可能还没有详情字段，打卡只需要地点 ID；最终由服务端校验公开状态、权限和距离。
    const canCheckIn = ratingPlaceId != null && (!selectedPlace.moderation_status || selectedPlace.moderation_status === 'visible')
        && !currentUser?.is_banned;
    const checkInOpen = canCheckIn && !!checkInTarget && checkInTarget.placeId === ratingPlaceId && checkInTarget.token === token;
    const markerCheckInCount = Number(selectedPlace?.checkin_count) || 0;
    const checkInCount = checkInResult?.place_id === ratingPlaceId && checkInResult.previousCount === markerCheckInCount
        ? checkInResult.checkin_count : markerCheckInCount;
    const checkInSeq = useRef(0);
    const openCheckIn = () => {
        if (!canCheckIn) return;
        if (!isAuthenticated) { onRequireAuth?.(); return; }
        // 每次打开都是新的一次（清空上次的表单）
        checkInSeq.current += 1;
        setCheckInTarget({ placeId: ratingPlaceId, token, seq: checkInSeq.current });
    };
    const closeCheckIn = () => setCheckInTarget(null);
    // 打卡表单状态：网页面板与 iOS 原生玻璃面板共用（usePlaceCheckIn）；原生面板要已选照片的小缩略图
    const checkIn = usePlaceCheckIn({
        sessionKey: checkInOpen ? `${checkInTarget.placeId}|${checkInTarget.seq}` : null,
        placeId: checkInOpen ? checkInTarget.placeId : null,
        backendUrl,
        token,
        thumbnails: getPlatform() === 'ios',
        onSuccess: (result) => {
            setCheckInResult({ ...result, previousCount: markerCheckInCount });
            placeRating.reload();
        }
    });
    // iOS 原生评价面板：上一次评价 / 撤回失败的说明（网页面板用 toast；原生面板盖住了 toast，写在面板提示里）。按地点隔离
    const [ratingNotice, setRatingNotice] = useState(null);
    const ratingNoticeText = ratingNotice && ratingNotice.placeId === ratingPlaceId ? ratingNotice.text : null;
    const visitEvidence = useVisitEvidence({place:selectedPlace,backendUrl,token:isAuthenticated?token:null,enabled:!!feedback?.consent?.feedback&&chromeOwner&&!nativeOverlayActive&&!pickerMode&&!currentUser?.is_banned&&!checkInOpen,onVisited:()=>setRatingOpen(true)});
    useDetailInterest({place:selectedPlace,backendUrl,token:isAuthenticated?token:null,enabled:!!feedback?.consent?.feedback&&chromeOwner&&!pickerMode&&!currentUser?.is_banned});
    const openRating = () => {
        setRatingNotice(null);
        setRatingOpen(true);
    };
    // 举报：打开预填好的意见反馈表（类型“不良信息举报”、地点名、编号与链接），住民接着写原因；高德临时地点没有收录，不能举报
    const canReportPlace = !!(onOpenFeedback && ratingPlaceId != null);
    // 新增地点审核中 / 未通过：其他住民看不到这类地点，能打开它的只有创建者和管理员，卡片上提示一句
    // （初筛进行中的 checking 只有几秒，不提示）。见 backend/modules/places/doc/placeModeration.md
    const moderationStatus = selectedPlace?.moderation_status === 'pending' || selectedPlace?.moderation_status === 'rejected'
        ? selectedPlace.moderation_status : null;
    const moderationOwn = !!currentUser && !!moderationStatus && String(selectedPlace.creator_id) === String(currentUser.id);
    // 创建者自己的：被 AI 拦下时按拦截类型显示固定文案（不含 AI 写的说明）并可直接“去修改”，修改后旧申请撤回、重新检查；
    // 只等人工复核时只提示一句；被驳回的也可以“去修改”（转人工复核）
    const moderationHeld = moderationOwn && isHeldPlace(selectedPlace);
    const moderationReasons = moderationHeld ? moderationReasonTexts(selectedPlace) : [];
    const moderationFixable = moderationOwn && !pickerMode && (moderationHeld || moderationStatus === 'rejected');
    const moderationDiary = moderationHeld && selectedPlace?.moderation_source === 'diary';
    const moderationShort = moderationStatus === 'rejected' ? t('map:ui.moderation.rejectedShort')
        : (moderationStatus === 'pending' ? t('map:ui.moderation.pendingShort') : null);
    const moderationNote = moderationStatus === 'rejected'
        ? (moderationOwn ? t('map:ui.moderation.rejectedOwn') : t('map:ui.moderation.rejected'))
        : moderationStatus !== 'pending' ? null
            : moderationHeld && moderationReasons.length
                ? [t('map:ui.moderation.heldOwn') + moderationReasons.join(t('common:punctuation.semicolon')), t('map:ui.moderation.recheck'), moderationDiary ? t('map:ui.moderation.diaryHint') : null].filter(Boolean).join(t('common:punctuation.period'))
                : moderationOwn && isManualReviewPlace(selectedPlace) ? t('map:ui.moderation.manualOwn')
                    : (moderationOwn ? t('map:ui.moderation.pendingOwn') : t('map:ui.moderation.pending'));
    const reportPlace = () => { if (canReportPlace) onOpenFeedback(placeReportPrefill(selectedPlace)); };
    // “最近修改”的住民：点名字打开 TA 的住民主页。窄屏卡片是浮层，会盖在主页上，先收起
    // （与地点列表的“查看主页”相同）；宽屏卡片在地图里，返回地图时仍在
    const lastModifier = !pickerMode ? lastModifierOf(selectedPlace) : null;
    const canOpenModifier = !!(lastModifier?.clickable && props.onOpenProfile);
    const openModifierProfile = () => {
        if (!canOpenModifier) return;
        if (isNarrow || mapRef?.current?.isNativeMap) closePopup?.();
        props.onOpenProfile(lastModifier.id);
    };
    // 按住民筛选（从住民主页“我创建的地点 · 查看全部”进入）：地图只显示这位住民创建的地点（筛选状态在 MapView，见 userPlaces.js）。
    // 列表是临时面板，关闭后筛选仍在，由地图上的筛选条重新打开或退出
    const [userPlacesOpen, setUserPlacesOpen] = useState(false);
    const openUserPlacesFor = (user) => {
        if (!user?.clickable || !onOpenUserPlaces) return;
        setFavoritesOwner(null);
        setUserPlacesOpen(true);
        onOpenUserPlaces({ id: user.id, name: user.name });
    };
    const [favoritesOwner, setFavoritesOwner] = useState(null);
    const [favoritesResult, setFavoritesResult] = useState(null);
    const [favoriteFocusRow, setFavoriteFocusRow] = useState(null);
    const handledProfileList = useRef(null);
    useEffect(() => {
        if (!props.profileListRequest) {
            setFavoritesOwner(null);
            return;
        }
        if (!chromeOwner || props.profileListRequest === handledProfileList.current) return;
        const { kind, user } = props.profileListRequest;
        handledProfileList.current = props.profileListRequest;
        setMobileMoreOpen(false);
        setAlongRouteOpen(false);
        if (kind === 'my-locations') {
            setFavoritesOwner(null);
            openUserPlacesFor({ ...user, clickable: true });
        } else {
            closePopup?.();
            setUserPlacesOpen(false);
            setFavoritesResult(null);
            setFavoriteFocusRow(null);
            setFavoritesOwner(user);
        }
    }, [props.profileListRequest, chromeOwner]);
    const viewingOwnFavorites = favoritesOwner && String(currentUser?.id) === String(favoritesOwner.id);
    useEffect(() => {
        if (!favoritesOwner || (viewingOwnFavorites && favoriteLoading)) return undefined;
        const controller = new AbortController();
        const options = { token, signal: controller.signal };
        fetchProfileFavorites(backendUrl, favoritesOwner.id, options).then((result) => {
            if (!controller.signal.aborted) setFavoritesResult({ owner: favoritesOwner, token, places: result.places || [] });
        }).catch((error) => {
            if (!controller.signal.aborted) setFavoritesResult({ owner: favoritesOwner, token, error: error.message });
        });
        return () => controller.abort();
    }, [backendUrl, token, favoritesOwner, viewingOwnFavorites, favoriteLoading]);
    const favoriteList = favoritesResult?.owner === favoritesOwner && favoritesResult?.token === token ? favoritesResult : null;
    const favoritePlaces = favoriteList?.places || [];
    const favoritesTitle = viewingOwnFavorites
        ? t('profile:widgets.collection.mine') : t('profile:widgets.collection.title');
    const favoritesMessage = !favoriteList ? t('common:status.loading')
        : favoriteList.error || (favoritePlaces.length === 0 ? t('profile:widgets.collection.empty') : '');
    const favoriteRowId = (place) => `place-${place.id}`;
    const openFavoritePlace = (place) => {
        setFavoriteFocusRow(favoriteRowId(place));
        props.onOpenFavoritePlace?.(place.id);
    };
    // iPad 右上角的按钮组在面板打开时仍可点：换到筛选或列表前先收起当前面板，否则新内容被它挡住，关掉后才冒出来
    const closeNativePanels = () => {
        if (!nativeChrome) return;
        setRandomFoodOpen(false);
        onCloseExhibition?.();
        onCloseClusterMembers?.();
        setRatingOpen(false);
        closeCheckIn();
        setFavoritesOwner(null);
        setUserPlacesOpen(false);
    };
    const toggleFilter = () => {
        if (!filterOpen) {
            closeNativePanels();
            setFavoritesOwner(null);
            setUserPlacesOpen(false);
            setAlongRouteOpen(false);
        }
        setFilterOpen(!filterOpen);
    };
    // 列表的一行（网页按钮与原生面板行共用 id）：地点（窄屏收起列表、让位给地点卡片）、重试，以及操作
    // （userPlacesActions：查看主页（屏蔽与举报在主页里）/ 解除屏蔽、退出筛选）
    const runUserPlacesRow = (rowId) => {
        if (rowId === 'retry') { onRetryUserPlaces?.(); return; }
        if (rowId === 'exit') { setUserPlacesOpen(false); onExitUserPlaces?.(); return; }
        if (rowId === 'profile') { setUserPlacesOpen(false); props.onOpenProfile?.(userFilter?.user.id); return; }
        if (rowId === 'unblock') { onSetUserPlacesBlocked?.(false); return; }
        const place = userPlaceFromRowId(userFilter, rowId);
        if (!place) return;
        if (isNarrow) setUserPlacesOpen(false);
        onSelectUserPlace?.(place);
    };
    useEffect(() => {
        if (!userFilter) setUserPlacesOpen(false);
    }, [userFilter]);
    const preloadedRatingPlace=ratingPlaceForViewer(selectedPlace,isAuthenticated?currentUser?.id:null);
    const { summary: ratingSummary, personal: personalizedRating, risk: ratingRisk, mine: ownRating } = ratingDisplay(placeRating.data, preloadedRatingPlace);
    const myRatingTier = ratingTierFor(ownRating?.score);
    // 住民评论：接在描述末尾显示，“写评论”复用编辑地点的面板（评论模式），见 places/placeComments.js
    const confirmDialog = useConfirm();
    const placeComments = usePlaceComments({ place: !pickerMode ? selectedPlace : null, token: isAuthenticated ? token : null, loadDetail: props.loadPlaceDetail });
    const commentForm = usePlaceCommentForm({
        backendUrl, token, place: selectedPlace, comments: placeComments, rating: placeRating, myScore: ownRating?.score,
        notify: (text) => showTip?.(text), confirm: confirmDialog
    });
    const commentAllowed = canCommentOn(selectedPlace) && !pickerMode && !currentUser?.is_banned;
    const openCommentForm = () => {
        if (!commentAllowed) return;
        if (!isAuthenticated) { onRequireAuth?.(); return; }
        commentForm.openForm();
    };
    const commentEntry = commentAllowed ? openCommentForm : undefined;
    const commentLabel = commentEntryLabel(placeComments.comments);
    const hasComments = (placeComments.comments?.length || 0) > 0;
    const selectedPlaceKey = selectedPlace ? placeKey(selectedPlace) : null;
    // 窄屏底部小卡：上拉（或点把手）展开，显示完整简介、地址、相关日记与图片；按钮布局不变。换地点时收回
    const [cardExpanded, setCardExpanded] = useState(false);
    useEffect(() => { setCardExpanded(false); }, [selectedPlaceKey]);
    const cardExpandable = !!selectedPlace && selectedPlace.isMarked !== false && !selectedPlace.exhibitionVenue && !pickerMode;
    const showCardDetails = cardExpandable && cardExpanded;
    // 「显示翻译」：小卡、详情与 iOS 原生店卡共用。评论看得到时才译（原生店卡的简介里总带着评论）
    const translation = useContentTranslation({
        backendUrl, token: isAuthenticated ? token : null,
        object: cardExpandable ? { kind: 'place', id: selectedPlace.id } : null,
        texts: placeTexts(selectedPlace, detailOpen || showCardDetails || getPlatform() === 'ios' ? placeComments.comments : null)
    });
    const shownDescription = translation.text('description', selectedPlace?.description);
    const shownComments = translateComments(translation, placeComments.comments);

    const [pickedPageOpen, setPickedPageOpen] = useState(false);
    const [navPickerOpen, setNavPickerOpen] = useState(false);
    const [shareOpen, setShareOpen] = useState(false);
    // 图片卡片：横竖版在预览里切换，生成一次后缓存同一地点的两版
    const shareCard = useShareCard({ onRecord: recordSelectedPlaceBehavior, onTip: showTip });

    const openShareCard = () => {
        const place = selectedPlace;
        if (!place) return;
        const model = buildShareCardModel(place, {
            title: t('map:ui.share.cardTitle'),
            subtitle: t('map:ui.share.cardSubtitle'),
            siteName: t('common:app.name'),
            tagline: t('map:ui.share.cardTagline'),
            metaText: place.per_person_cost != null ? t('map:ui.perPersonCost', { per_person_cost: place.per_person_cost }) : '',
            ratingText: ratingSummary && ratingSummary.count > 0 ? summaryText(ratingSummary) : '',
            scanHint: t('map:ui.share.cardScanHint'),
            url: buildPlaceShareUrl(place),
            mapServiceUrl: backendUrl ? `${String(backendUrl).replace(/\/+$/, '')}/api/amap/staticmap` : '',
            fallbackName: t('common:label.unnamedPlace'),
            fallbackCategory: t('common:label.uncategorized')
        });
        setShareOpen(false);
        shareCard.start(model);
    };
    const [alongRouteOpen, setAlongRouteOpen] = useState(false);
    const [randomFoodOpen, setRandomFoodOpen] = useState(false);
    // 地图筛选面板（标签 / 人均）：改动立即作用到地图，面板不挡地图
    const [filterOpen, setFilterOpen] = useState(false);
    // 列表模式：地图换成地点列表（MapListMode），切换按钮的图标变成地图；开始添加地点时退出列表。
    // 打开地点（从列表点进或别处选中）时列表留在下面、只露出地图和卡片，关掉卡片回到列表。
    const [listMode, setListMode] = useState(false);
    useEffect(() => {
        if (addMode) setListMode(false);
    }, [addMode]);
    const listShown = listMode && !selectedPlace;
    // 切换按钮：列表在显示 → 回地图；列表被卡片盖着 → 关卡片回到列表；否则进入列表
    const toggleListMode = () => {
        closeNativePanels();
        if (listShown) setListMode(false);
        else if (listMode) closePopup?.();
        else {
            if (selectedPlace && tablet) closePopup?.();
            setListMode(true);
        }
    };
    // 指引之外的功能：第一次打开时在面板最上面说一句它能做什么（featureIntro.js）。
    // 列表以真正露出为准：店卡开着时进入列表，列表在卡片下面，不算看过
    const listIntro = useFeatureIntro('listView', listShown && !pickerMode);
    // 离开地图页（住民主页、设置等）时收起筛选面板：地图常驻，面板不能盖在别的页面上
    useEffect(() => {
        if (!chromeOwner) setFilterOpen(false);
    }, [chromeOwner]);
    // 筛选面板与收藏、住民地点列表、顺路吃在同一侧：一个打开时另一个让位，不叠在一起
    useEffect(() => {
        if (favoritesOwner || userPlacesOpen || alongRouteOpen) setFilterOpen(false);
    }, [favoritesOwner, userPlacesOpen, alongRouteOpen]);
    const filterActive = isPlaceFilterActive(placeFilter);
    // iOS 原生筛选面板（协议 v14）的标签目录与“展开全部”；网页面板自己读目录
    const [filterDirectory, setFilterDirectory] = useState({ list: [], loading: false, error: '' });
    const [filterShowAll, setFilterShowAll] = useState(false);
    // 原生筛选面板的标签搜索框文字与已并入的旧标签（网页面板自己管）；面板关上时清空搜索
    const [filterTagQuery, setFilterTagQuery] = useState('');
    const [filterAliases, setFilterAliases] = useState([]);
    useEffect(() => { if (!filterOpen) setFilterTagQuery(''); }, [filterOpen]);
    // 原生筛选面板的地区下拉菜单（网页面板自己读）
    const [filterRegions, setFilterRegions] = useState(() => peekPlaceRegions() || []);
    useEffect(() => {
        if (!filterOpen || filterRegions.length) return undefined;
        let cancelled = false;
        loadPlaceRegions(backendUrl).then((list) => { if (!cancelled) setFilterRegions(list); }).catch(() => { /* 没有地区菜单，其余筛选照常 */ });
        return () => { cancelled = true; };
    }, [filterOpen, backendUrl]);
    useEffect(() => {
        if (!filterOpen || filterDirectory.list.length) return undefined;
        let cancelled = false;
        setFilterDirectory((current) => ({ ...current, loading: true, error: '' }));
        loadCategoryDirectory(backendUrl)
            .then((list) => { if (!cancelled) setFilterDirectory({ list, loading: false, error: '' }); })
            .catch((error) => { if (!cancelled) setFilterDirectory({ list: [], loading: false, error: error.message || t('places:filter.tagsLoadFailed') }); });
        loadCategoryAliases(backendUrl).then((list) => { if (!cancelled) setFilterAliases(list); });
        return () => { cancelled = true; };
    }, [filterOpen, backendUrl]);
    // 随机美食的固定中心（展会地点）；null 表示按地图中心
    const [randomFoodOrigin, setRandomFoodOrigin] = useState(null);
    const [randomCustomCenter, setRandomCustomCenter] = useState(null);
    const randomCenterRevision = useRef(0);
    const handledRandomFoodRequest = useRef(0);
    const inputRef = useRef(null);
    const [searchFocused, setSearchFocused] = useState(false);
    // iOS App：搜索框不常驻，点工具栏“搜索”后工具栏变成输入框（原生玻璃控件，或同样布局的网页控件）。
    // 输入中右侧头像位置变为“收起键盘”按钮；收起键盘后头像回来，左侧返回圆钮退出搜索。
    const compactSearch = iosMap;
    const mobileFloatingBottom = compactSearch ? 78 : 130;
    const addSearchPlaceholder = addMode ? t('map:ui.addSearchPlaceholder') : null;
    const [searchExpandedState, setSearchExpanded] = useState(false);
    // 搜索结果列表元素：窄屏 App 搜索时底栏小伙伴飞到它上方
    const [searchListEl, setSearchListEl] = useState(null);
    const searchExpanded = searchExpandedState || (compactSearch && addMode);
    // 网页输入框的“输入中”布局：失焦稍后生效，避免点“收起键盘”时按钮先被换回头像、点击落空
    const [webSearchEditing, setWebSearchEditing] = useState(false);
    const webBlurTimerRef = useRef(0);
    // 原生输入框：网页发出的聚焦/失焦请求（每个 token 执行一次）
    const [nativeFocusRequest, setNativeFocusRequest] = useState({ token: 0, focus: false });
    // 原生输入框回传、尚未在网页提交的文本。网页自己改写文本（选中建议、清空等）时递增版本号，原生据此覆盖输入框
    const pendingNativeTextsRef = useRef([]);
    const [searchTextVersion, setSearchTextVersion] = useState(0);
    const popupRef = useRef(null);
    // 添加地点表单的提交函数：提交按钮在面板标题栏右侧
    const addFormActionRef = useRef(null);
    const popupOpenedAtRef = useRef(0);
    const searchBarRef = useRef(null);
    const dinnerBtnRef = useRef(null);
    // 系统返回与 Escape：所有面板/弹层登记到统一浮层栈，按真实打开顺序逐层关闭（见 components/overlay）
    const dark = useDarkMode();
    // iOS 原生顺路吃：插件可用时由 SwiftUI 面板收集条件，网页负责解析行程、规划路线与查询地点
    const [nativeAlongRouteFailed, setNativeAlongRouteFailed] = useState(false);
    const nativeAlongRouteEnabled = iosApp && !nativeAlongRouteFailed && isPluginAvailable('NativeAlongRoute');
    const nativeAlongRoute = useNativeAlongRoute({
        enabled: nativeAlongRouteEnabled,
        mapRef,
        backendUrl,
        themeColor: customThemeColor,
        themeSecondary: customThemeSecondary,
        dark,
        isNarrow: layout.narrow,
        onResults: onAlongRouteResults,
        onSelectPlace: onSelectAlongRoutePlace,
        onUnavailable: () => {
            setNativeAlongRouteFailed(true);
            setAlongRouteOpen(true);
        }
    });
    // 账号入口：没有上传头像时的默认头像（皮肤可替换，住民自己的头像不变）
    const accountDefaultAvatar = useSkinDefaultAvatar(defaultAvatar);
    const cardFrameActive = useSkinFrameActive('placeCard.frame');
    // iOS 原生控件直接使用 PNG 皮肤图片；换皮肤、深浅色切换后重新下发快照
    useSkinRevision();
    const nativeIcon = (slot) => (iosApp ? nativeSkinIcon(slot) : {});
    // 底栏选中按钮的图标与文字颜色（皮肤可换）
    const toolbarSelectedColor = customThemeColor ? `var(--skin-toolbar-selected-color, ${customThemeColor})` : 'var(--skin-toolbar-selected-color)';
    const whiteMapControlIcons = platform === 'web' && !pickerMode
        && [DEFAULT_PRIMARY, DEFAULT_DARK_PRIMARY].includes(customThemeColor?.toUpperCase());
    const mapControlIconColor = whiteMapControlIcons ? 'white' : 'var(--theme-on-primary)';
    // 自己有需要处理的地点（被 AI 拦下或被驳回）：头像上的小红点（GET /users/me 的 attention_place_count）
    const rejectedCount = isAuthenticated ? attentionPlaceCount(currentUser) : 0;
    // 管理员：有待处理的违规图片时，“更多”和其中的管理后台入口带小红点（/users/me 的 image_moderation_open_count）
    const adminAttention = isAuthenticated && isAdmin ? imageModerationOpenCount(currentUser) : 0;
    const { user: sessionUser } = useAuth();
    const accountUser = sessionUser || currentUser;
    const accountAvatarSrc = resolveAvatarUrl(isAuthenticated ? accountUser : null, backendUrl, {
        defaultUrl: (isAuthenticated && accountUser?.avatar) || accountDefaultAvatar
    });
    const hideNonSearchButtons = false;
    const isPosterPicker = pickerMode && pickerContext === 'poster';
    // 日记选点：除了标记与搜索结果，还可以用地图中心的图钉选择任意位置
    const canPickPoint = pickerMode && typeof onPickPoint === 'function';
    // 聚餐选点只能选站内已有地点：不搜高德，高德结果不能选
    const externalSearchAllowed = !(pickerMode && pickerPlacesOnly);
    const pickCenterPoint = () => {
        const center = mapRef?.current?.getCenter?.();
        if (!center) return;
        const lng = Number(typeof center.getLng === 'function' ? center.getLng() : center.lng);
        const lat = Number(typeof center.getLat === 'function' ? center.getLat() : center.lat);
        if (Number.isFinite(lng) && Number.isFinite(lat)) onPickPoint({ lng, lat });
    };
    const normalizedPickedPlaces = Array.isArray(pickedPlaces) ? pickedPlaces : [];
    const selectedPlaceAlreadyPicked = !!selectedPlace && normalizedPickedPlaces.some((place) => getPlaceKey(place) === getPlaceKey(selectedPlace));
    const popupActionButtonStyle = {
        background: 'var(--skin-action-bg, transparent)',
        border: '1px solid var(--skin-action-border-color, var(--color-border))',
        color: 'var(--color-text-primary)',
        padding: '9px 10px',
        minWidth: 44,
        minHeight: 44,
        borderRadius: 'var(--radius-sm)',
        lineHeight: 1,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
        touchAction: 'manipulation'
    };
    const popupActionIconStyle = { display: 'inline-block', fontSize: 20 };
    // “更多功能”行前的皮肤图标
    const panelIconStyle = { marginRight: 10, verticalAlign: 'middle' };
    const popupActionLabelStyle = { fontSize: 11, fontWeight: 600, lineHeight: 1, whiteSpace: 'nowrap' };
    const popupSecondaryActionStyle = { ...popupActionButtonStyle, flexDirection: 'column', gap: 3, padding: '4px 6px' };
    const mobileNavButtonStyle = {
        flex: 1,
        minWidth: 0,
        minHeight: 58,
        padding: '6px 2px',
        border: 0,
        borderRadius: 'var(--radius-sm)',
        background: 'transparent',
        color: 'var(--color-text-primary)',
        display: 'inline-flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 2,
        fontSize: 11,
        lineHeight: 1.1,
        touchAction: 'manipulation'
    };

    const openAlongRoute = () => {
        setRandomFoodOpen(false);
        setUserPlacesOpen(false);
        setPickedPageOpen(false);
        setMobileMoreOpen(false);
        setFavoritesOwner(null);
        clearSearch?.({ resetTerm: true, closeSearchUi: true, reloadPlaces: false });
        if (nativeAlongRouteEnabled) {
            // 原生面板自带呈现与收起；网页只保留路线与结果，不再渲染 AlongRoutePanel
            setAlongRouteOpen(false);
            nativeAlongRoute.open();
            return;
        }
        setAlongRouteOpen(true);
    };

    const closeAlongRoute = () => {
        nativeAlongRoute.close();
        setAlongRouteOpen(false);
    };

    const randomFood = useRandomFood({
        open: randomFoodOpen && !pickerMode,
        mapRef, backendUrl, token: isAuthenticated ? token : null, feedback, origin: randomFoodOrigin,
        onSelectPlace: onSelectRandomPlace, onClose: () => setRandomFoodOpen(false)
    });

    const changeRandomCenter = (point, source, label) => {
        if (!point || randomFood.busy) return;
        setRandomFoodOrigin({ ...point, source, label, key: `random-center-${++randomCenterRevision.current}` });
    };
    const pickRandomCenter = () => {
        if (randomFood.busy) return;
        props.onPickListCenter?.(randomFood.activeOrigin || currentMapCenter(mapRef), point => {
            setRandomCustomCenter(point);
            changeRandomCenter(point, 'custom', t('places:list.center.custom'));
        });
    };
    const randomCenterOptions = [
        props.locatedCenter && { id: 'location', label: t('places:list.center.location'), icon: 'my_location', symbol: sfSymbol('centerLocation'),
            select: () => changeRandomCenter(props.locatedCenter, 'location', t('places:list.center.location')) },
        { id: 'map', label: t('places:list.center.map'), icon: 'map', symbol: sfSymbol('centerMap'),
            select: () => changeRandomCenter(currentMapCenter(mapRef), 'map', t('places:list.center.map')) },
        randomCustomCenter && { id: 'custom', label: t('places:list.center.custom'), icon: 'location_on', symbol: sfSymbol('place'),
            select: () => changeRandomCenter(randomCustomCenter, 'custom', t('places:list.center.custom')) },
        randomFood.activeOrigin && !randomFood.activeOrigin.source && { id: 'origin', label: randomFood.activeOrigin.label, icon: 'location_on', symbol: sfSymbol('place'), select: () => {} }
    ].filter(Boolean);

    const openRandomFoodAt = (origin) => {
        setAlongRouteOpen(false);
        setPickedPageOpen(false);
        setMobileMoreOpen(false);
        setFavoritesOwner(null);
        closePopup?.();
        if (addMode) handleToggleAddMode();
        clearSearch?.();
        if (nativeChrome) setFilterOpen(false);
        setRandomFoodOrigin(origin || null);
        setRandomFoodOpen(true);
    };
    const openRandomFood = () => openRandomFoodAt(null);

    // 展会面板的“展会附近随机美食”：收起展会面板，以展会地点为本轮中心抽取
    const openExhibitionRandom = () => {
        const origin = exhibitionRandomOrigin(exhibition);
        if (!origin) return;
        onCloseExhibition?.();
        openRandomFoodAt(origin);
    };

    // 展会面板的地址：收起展会面板与地点卡片，地图移到展会地点并插上图钉。
    // 图钉点关闭钮或地图空白处取消；添加地点、地点卡片打开时地图点按留给它们
    // 展会地点：收起展会面板，地图移到展会地点，复用高德临时地点的标记与卡片（卡片只有导航）
    const showExhibitionVenue = () => {
        const venue = exhibitionVenue(exhibition);
        if (!venue) return;
        onCloseExhibition?.();
        props.onShowExhibitionVenue?.(venue);
    };

    // 打开展会面板时收起菜单类浮层（原生模式下它们与展会面板共用同一个系统面板位置）
    useEffect(() => {
        if (!exhibitionOpen) return;
        setMobileMoreOpen(false);
        setFavoritesOwner(null);
    }, [exhibitionOpen]);

    useEffect(() => {
        if (!mapReady || !randomFoodRequestId || handledRandomFoodRequest.current === randomFoodRequestId) return;
        handledRandomFoodRequest.current = randomFoodRequestId;
        openRandomFood();
    }, [randomFoodRequestId, mapReady]);

    const handledAlongRouteRequest = useRef(0);
    useEffect(() => {
        if (!mapReady || !alongRouteRequestId || handledAlongRouteRequest.current === alongRouteRequestId) return;
        handledAlongRouteRequest.current = alongRouteRequestId;
        openAlongRoute();
    }, [alongRouteRequestId, mapReady]);

    const toggleMobileMore = () => {
        setRandomFoodOpen(false);
        setMobileMoreOpen((open) => !open);
        setFavoritesOwner(null);
    };

    const runMobileMoreAction = (action) => {
        setMobileMoreOpen(false);
        action?.();
    };

    // 操作指引：第一次打开地图时自动出现（见下方 canAutoOnboard），也可以从“更多”里再次打开
    const [onboardingOpen, setOnboardingOpen] = useState(false);
    // 每次打开从第一步开始：关闭动画还没结束就再次打开时，浮层会复用退出中的实例，靠场次号重置步骤
    const [onboardingSession, setOnboardingSession] = useState(0);
    const handledOnboardingRequest = useRef(0);
    // 指引当前一步（iOS 原生工具栏据此高亮对应控件）；每次打开从空开始，免得原生先高亮上一场停下的那一步
    const [onboardingStep, setOnboardingStep] = useState(null);
    const showOnboarding = () => {
        setOnboardingSession((session) => session + 1);
        setOnboardingStep(null);
        setOnboardingOpen(true);
    };
    const openOnboarding = () => {
        setMobileMoreOpen(false);
        setFavoritesOwner(null);
        if (addMode) handleToggleAddMode();
        showOnboarding();
    };
    const closeOnboarding = () => {
        rememberOnboardingSeen();
        setOnboardingOpen(false);
    };

    const openMobileProfile = () => {
        setRandomFoodOpen(false);
        setFavoritesOwner(null);
        setMobileMoreOpen(false);
        if (isAuthenticated) props.onOpenProfile?.(currentUser?.id);
        else onRequireAuth?.();
    };

    const externalSearch = useExternalSearch(searchTerm, searchResetKey, backendUrl);

    // 添加地点默认查询高德；短暂停顿后预览，提交仍可立即查询。
    useEffect(() => {
        if (!addMode || !mapReady || !searchResultsVisible || !searchTerm.trim()) return undefined;
        const timer = window.setTimeout(() => {
            void externalSearch.search({ center: currentMapCenter(mapRef), source: 'map_manual' });
        }, 400);
        return () => window.clearTimeout(timer);
    }, [addMode, mapReady, searchResultsVisible, searchTerm, externalSearch.search]);

    useEffect(() => {
        if (addMode) setSearchExpanded(false);
    }, [addMode]);

    // ---- 搜索输入：两端共用；普通模式搜站内，添加地点时默认搜高德 ----
    const handleSearchInput = (value) => {
        feedback?.beginSearch();
        setSearchTerm(value);
        if (!value || !value.trim()) {
            setSearchResultsVisible(false);
            clearSearch();
        } else {
            setSearchResultsVisible(true);
        }
    };

    const submitSearch = (value) => {
        if (!value || !value.trim()) return;
        feedback?.beginSearch();
        feedback?.record('search', 'search');
        setSearchResultsVisible(true);
        if (addMode) {
            setSearchTerm(value);
            void externalSearch.search({ q: value, center: currentMapCenter(mapRef), source: 'map_manual' });
            return;
        }
        searchServer({ q: value, autoFit: false });
    };

    const requestNativeSearchFocus = (focus) => setNativeFocusRequest((prev) => ({ token: prev.token + 1, focus }));

    const searchUnlistedPlaces = () => {
        if (!mapReady || !searchTerm.trim()) return;
        inputRef.current?.blur();
        requestNativeSearchFocus(false);
        void externalSearch.search({ center: currentMapCenter(mapRef), source: 'map_manual' });
    };

    const openCompactSearch = () => {
        setSearchExpanded(true);
        setSearchResultsVisible(true);
    };

    // 网页控件：同步渲染输入框后在同一次点按内聚焦，iOS 才会弹出键盘
    const openWebCompactSearch = () => {
        flushSync(() => {
            openCompactSearch();
            setWebSearchEditing(true);
        });
        inputRef.current?.focus({ preventScroll: true });
        stabilizeMobileSearchViewport();
    };

    const closeCompactSearch = () => {
        window.clearTimeout(webBlurTimerRef.current);
        setSearchExpanded(false);
        setWebSearchEditing(false);
        setSearchFocused(false);
        setSearchResultsVisible(false);
        inputRef.current?.blur();
        if (searchTerm || pendingNativeTextsRef.current.length || Array.isArray(searchResults)) {
            feedback?.beginSearch();
            setSearchTerm('');
            clearSearch();
        }
    };

    const blurWebSearch = () => {
        window.clearTimeout(webBlurTimerRef.current);
        setWebSearchEditing(false);
        inputRef.current?.blur();
    };

    // 收起键盘：还没输入内容时同时退出搜索
    const dismissWebSearchKeyboard = () => {
        if (!searchTerm.trim()) closeCompactSearch();
        else blurWebSearch();
    };

    const handleNativeSearch = (event) => {
        if (event.type === 'result' || event.type === 'exposure') {
            if (event.token !== nativeSearchResults?.token || !chrome.showing) return;
            const entry = nativeSearchEntries.find(({ id }) => id === event.rowId);
            if (!entry || entry.disabled) return;
            if (entry.place) {
                if (event.type === 'exposure') {
                    if (entry.trackExposure && document.visibilityState === 'visible') {
                        feedback?.record('exposure', 'search', entry.place.id, { card_id: entry.cardId, search_cards: nativeSearchCards });
                    }
                } else {
                    handleSelectSpItem(entry.place, entry.cardId, nativeSearchCards);
                }
            } else if (event.type === 'result') {
                entry.action?.();
            }
            return;
        }
        switch (event.type) {
            case 'input': {
                const text = event.text || '';
                const pending = pendingNativeTextsRef.current;
                pending.push(text);
                if (pending.length > 20) pending.shift();
                handleSearchInput(text);
                return;
            }
            case 'submit':
                submitSearch(event.text || '');
                return;
            case 'focus':
                setSearchFocused(!!event.focused);
                if (event.focused && (event.text || '').trim()) setSearchResultsVisible(true);
                return;
            case 'close':
                closeCompactSearch();
                return;
            default:
        }
    };

    // ---- iOS 原生玻璃控件：按钮快照与动作白名单（网页工具栏的同一组操作） ----
    // sheetWhenNative：原生模式下打开系统面板（未登录时仍是网页登录浮层）。“更多”不在工具栏里：原生工具栏上滑展开（drawer）
    // ---- iOS 原生地点表单（NativePlaceFormPlugin.swift）：添加地点与修改地点，提交走 MapView 的同一组流程 ----
    // 添加地点的草稿与网页表单相同（addPlaceDraft.js）：同一来源直接恢复；关掉时把填写内容存回草稿
    const addDraft = useMemo(() => {
        if (!addingPos) return null;
        const baseline = emptyPlaceContent({ name: addingPrefill?.name || '', category: addingPrefill?.category || '', description: addingPrefill?.description || '' });
        const source = placeDraftSource({ name: addingPrefill?.name || '', address: addingPrefill?.address || '' });
        return { baseline, source, opening: openPlaceDraft(currentUser?.id, baseline, source) };
    }, [addingPos, addingPrefill, currentUser?.id]);
    const draftFromFormValues = (values) => ({
        name: values.name, category: values.category, description: values.description, perPersonCost: values.perPersonCost,
        chosenRating: values.rating, exteriorImages: values.exteriorImages, menuImages: values.menuImages
    });
    const editFromFormValues = (values) => ({
        ...manageEdit,
        name: values.name,
        category: values.category,
        description: values.description,
        per_person_cost: values.perPersonCost ? parseInt(values.perPersonCost, 10) : null,
        rating:values.rating,no_experience:values.noExperience===true,
        exterior_images: values.exteriorImages,
        menu_images: values.menuImages
    });
    const coordinateText = (longitude, latitude) => t('map:manage.coordinates', {
        longitude: Number(longitude).toFixed(6), latitude: Number(latitude).toFixed(6)
    });
    let nativeFormSpec = null;
    if (addingPos && addDraft && !pickerMode && !hideNonSearchButtons) {
        const content = addDraft.opening.content;
        nativeFormSpec = {
            mode: 'create',
            key: addingPos.join(','),
            values: { ...content, rating: content.chosenRating },
            address: addingPrefill?.address || '',
            position: coordinateText(addingPos[0], addingPos[1])
        };
    } else if (manageOpen && selectedPlace && manageEdit && !pickerMode && !props.managePositionOpen) {
        const direct = canDirectManage();
        nativeFormSpec = {
            mode: 'edit',
            ratingRequired:!manageEdit.has_rating,
            original:selectedPlace,
            originalPosition:coordinateText(selectedPlace.longitude,selectedPlace.latitude),
            key: `${selectedPlace.id}@${manageEdit.longitude},${manageEdit.latitude}`,
            values: {
                name: manageEdit.name, category: manageEdit.category, description: manageEdit.description,
                perPersonCost: manageEdit.per_person_cost, exteriorImages: manageEdit.exterior_images, menuImages: manageEdit.menu_images,
                rating:manageEdit.rating,noExperience:manageEdit.no_experience
            },
            position: coordinateText(manageEdit.longitude, manageEdit.latitude),
            canDirect: direct,
            canDelete: direct,
            canPickPosition: true
        };
    } else if (commentForm.ready && selectedPlace && !pickerMode) {
        // 评论：同一个原生表单的 comment 模式，只有评论与评价；等评价加载完再打开（快照里才有自己的评价与次数）
        nativeFormSpec = {
            mode: 'comment',
            ratingRequired: true,
            key: `comment:${selectedPlace.id}`,
            values: { comment: commentForm.form.content, rating: commentForm.form.rating },
            commentStatus: commentForm.form.status || '',
            canDelete: commentForm.form.commentId != null,
            ratingDisabled: RATING_TIERS.map((tier) => tier.score).filter((score) => commentForm.tierDisabled(score)),
            ratingNote: commentForm.ratingState.note
        };
    }
    const nativePlaceFormActive = useNativePlaceForm({
        open: !!nativeFormSpec,
        form: nativeFormSpec,
        backendUrl,
        token,
        onSubmit: (values) => {
            // 清空已有评论时原生已经确认过，网页不再确认
            if (nativeFormSpec?.mode === 'comment') return commentForm.submit({ content: values.comment, rating: values.rating }, { confirmed: true });
            if (nativeFormSpec?.mode === 'create') {
                // 评价必须自己选（上一版原生表单没选时会带上按分类预选的一档，标为 default，这里一并拒绝）
                // “待探索”的地点还没去过，不评价
                const exploring = hasExploreTag(values.category);
                if (!exploring && (values.rating == null || values.ratingInputKind === 'default')) return { ok: false, message: t('map:addForm.ratingRequired') };
                if (placeDescriptionTooShort(values.description)) return { ok: false, message: t('map:addForm.descriptionTooShort', { min: PLACE_DESCRIPTION_MIN_LENGTH }) };
                const payload = {
                    name: values.name,
                    category: values.category,
                    description: values.description,
                    ...(addingPrefill?.address ? { address: addingPrefill.address } : {}),
                    per_person_cost: values.perPersonCost ? parseInt(values.perPersonCost, 10) : null,
                    ...(exploring ? {} : { rating: values.rating, rating_input_kind: values.ratingInputKind }),
                    exterior_images: values.exteriorImages,
                    menu_images: values.menuImages,
                    longitude: addingPos[0],
                    latitude: addingPos[1]
                };
                return onAddSubmit(payload, { onCreated: () => discardPlaceDraft(currentUser?.id), silent: true, announceTags: true });
            }
            return props.onManageSubmitWith(editFromFormValues(values));
        },
        onDelete: () => (nativeFormSpec?.mode === 'comment' ? commentForm.remove() : props.onManageDeleteConfirmed?.()),
        onFinish: (action, values) => {
            if (nativeFormSpec?.mode === 'comment') {
                if (action !== 'submitted' && action !== 'deleted') commentForm.close();
                return;
            }
            if (nativeFormSpec?.mode === 'create') {
                if (action === 'submitted') return;
                if (values && currentUser?.id && addDraft) persistPlaceDraft(currentUser.id, draftFromFormValues(values), addDraft.baseline, addDraft.source);
                onAddCancel?.();
                return;
            }
            if (action === 'pickPosition') {
                if (values) setManageEdit(editFromFormValues(values));
                onManagePickPosition?.();
                return;
            }
            onManageClose?.();
        }
    }) && !!nativeFormSpec;
    // 原生表单的「修改位置」：表单收起到原生选点页升起、选点页收起到表单回来的空档里，店卡等原生控件继续让位，不先冒出来
    const nativePositionPicking = manageOpen && !!selectedPlace && !!props.managePositionOpen && !pickerMode && supportsNativePlaceForm();
    useOverlayEntry(nativePositionPicking ? { kind: 'native-place-form', label: t('map:manage.modifyPosition'), modal: false, closeOnEscape: false, consumeBack: false } : null);

    // 定位开关的四种样子（locationTracking.js）：关 / 获取中（可点取消）/ 开·跟随（点按停止）/ 开·地图已拖走（点按回到蓝点）。
    // 「开」的两种样子都有定位蓝外圈（原生为选中底），主题色接近定位蓝或用了皮肤图标时也分得清开关
    const locateView = locateState?.mode === 'acquiring' ? 'acquiring'
        : locateState?.mode === 'on' ? (locateState.following ? 'following' : 'free') : 'off';
    const locateCopy = {
        off: { title: t('map:ui.locate'), tip: t('map:ui.locateTooltip'), label: t('map:ui.locateLabel') },
        acquiring: { title: t('map:ui.locating'), tip: t('map:ui.locatingTooltip'), label: t('map:ui.locatingLabel') },
        following: { title: t('map:ui.locateStop'), tip: t('map:ui.locateFollowingTooltip'), label: t('map:ui.locateFollowingLabel') },
        free: { title: t('map:ui.locateRecenter'), tip: t('map:ui.locateRecenter'), label: t('map:ui.locateRecenter') }
    }[locateView];
    const locateIconName = locateView === 'off' ? 'locate' : 'locateActive';
    const locateButtonColors = {
        off: { background: customThemeColor, color: mapControlIconColor, ring: false },
        acquiring: { background: 'var(--color-success)', color: 'var(--color-on-emphasis)', ring: false },
        following: { background: 'var(--color-location)', color: 'var(--color-on-scrim)', ring: true },
        free: { background: customThemeColor, color: 'var(--color-location)', ring: true }
    }[locateView];
    const locateRing = '0 0 0 2px var(--color-bg-surface), 0 0 0 4px var(--color-location)';

    const chromeItems = [
        { id: 'journey', title: t('map:ui.diary'), symbol: sfSymbol('journey'), ...nativeIcon('toolbar.icons.journey'), disabled: authPending, opensOverlay: true },
        // iOS 的随机美食也在工具栏。
        { id: 'random', title: t('map:ui.randomFood'), symbol: sfSymbol('random'), ...nativeIcon('expanded.panel.icons.random'), disabled: !mapReady, selected: randomFoodOpen, opensOverlay: true, sheetWhenNative: true },
        {
            id: 'add',
            title: addMode ? t('map:ui.cancelAdd') : t('map:ui.add'),
            symbol: addMode ? sfSymbol('addCancel') : sfSymbol('add'),
            ...nativeIcon(addMode ? 'toolbar.icons.addCancel' : 'toolbar.icons.add'),
            tone: addMode ? 'danger' : 'accent',
            selected: addMode,
            disabled: !mapReady || authPending,
            opensOverlay: false
        },
        { id: 'search', title: t('common:action.search'), symbol: sfSymbol('search'), ...nativeIcon('toolbar.icons.search'), selected: searchExpanded, disabled: !mapReady, opensOverlay: false },
        {
            id: 'account',
            title: isAuthenticated ? t('map:ui.myProfile') : t('map:ui.login'),
            symbol: isAuthenticated ? sfSymbol('unblock') : sfSymbol('account'),
            // 默认头像（含皮肤的默认头像）交给原生时按原生能读的格式准备；住民上传的头像原样
            avatarURL: iosApp && accountAvatarSrc === accountDefaultAvatar ? (nativeImageSource(accountDefaultAvatar) || defaultAvatar) : accountAvatarSrc,
            placement: 'account',
            badge: rejectedCount ? 'dot' : undefined,
            opensOverlay: true
        },
        // 列表 / 地图切换、筛选与定位在原生侧共用一个竖向圆角矩形（从上到下）
        { id: 'listView', title: listShown ? t('places:list.toMap') : t('places:list.toList'), symbol: listShown ? 'map' : 'list.bullet', placement: 'floating', selected: false, disabled: !mapReady, opensOverlay: false },
        { id: 'filter', title: filterActive ? t('places:filter.buttonActive') : t('places:filter.button'), symbol: filterActive ? sfSymbol('filterActive') : sfSymbol('filter'), placement: 'floating', selected: filterActive || filterOpen, disabled: !mapReady, opensOverlay: true, sheetWhenNative: true },
        // 定位开关：获取中转圈但仍可点（取消）；开时为选中底，跟随时图标实心
        {
            id: 'locate',
            title: locateCopy.title,
            symbol: sfSymbol(locateView === 'following' ? 'locateActive' : 'locate'),
            ...nativeIcon('toolbar.icons.locate'),
            placement: 'floating',
            busy: locateView === 'acquiring',
            selected: locateView === 'following' || locateView === 'free',
            disabled: !mapReady,
            opensOverlay: false
        }
    ];
    const handleChromeAction = (actionId) => {
        switch (actionId) {
            case 'more': toggleMobileMore(); return true;
            case 'journey':
                runMobileMoreAction(props.onOpenJourney);
                return true;
            case 'random':
                runMobileMoreAction(openRandomFood);
                return true;
            case 'add':
                if (addMode) {
                    requestNativeSearchFocus(false);
                    closeCompactSearch();
                }
                handleToggleAddMode();
                setMobileMoreOpen(false);
                return true;
            case 'alongRoute':
                if (nativeAlongRouteEnabled) {
                    if (nativeAlongRoute.active) nativeAlongRoute.close();
                    else openAlongRoute();
                } else if (alongRouteOpen) {
                    setAlongRouteOpen(false);
                } else {
                    openAlongRoute();
                }
                return true;
            case 'account': openMobileProfile(); return true;
            case 'search':
                if (nativeChrome) {
                    openCompactSearch();
                    requestNativeSearchFocus(true);
                } else if (compactSearch) {
                    openWebCompactSearch();
                } else {
                    setSearchResultsVisible(true);
                    inputRef.current?.focus({ preventScroll: true });
                }
                return true;
            case 'locate': onLocateButton?.(); return true;
            case 'filter': toggleFilter(); return true;
            case 'listView': toggleListMode(); return true;
            default: return false;
        }
    };

    // ---- 原生面板（原生玻璃或系统 sheet）：与网页面板同一组操作。原生只拿到展示字段，点按回传行 id，这里查表执行 ----
    const moreMenuEntries = [
        iosApp && { id: 'alongRoute', title: t('map:ui.alongRoute'), symbol: sfSymbol('alongRoute'), ...nativeIcon('expanded.panel.icons.alongRoute'), disabled: !mapReady, run: openAlongRoute },
        onOpenDinners && { id: 'dinners', title: t('map:ui.dinners'), symbol: sfSymbol('dinners'), ...nativeIcon('expanded.panel.icons.dinners'), run: onOpenDinners },
        isAdmin && { id: 'admin', title: t('map:ui.admin'), symbol: sfSymbol('admin'), ...nativeIcon('expanded.panel.icons.admin'), badge: adminAttention ? 'dot' : undefined, run: onOpenAdmin },
        { id: 'guide', title: t('map:onboarding.menuEntry'), symbol: sfSymbol('guide'), ...nativeIcon('expanded.panel.icons.guide'), run: openOnboarding },
        onOpenFeedback && { id: 'feedback', title: t('feedback:menuEntry'), symbol: sfSymbol('feedback'), ...nativeIcon('expanded.panel.icons.feedback'), run: onOpenFeedback },
        { id: 'language', title: t('common:language.menuEntry'), symbol: sfSymbol('language'), run: chooseLanguage }
    ].filter(Boolean);
    // 底部小字：用户协议与隐私权政策放在一起，后面是备案号
    const moreFootnoteEntries = [
        ...LEGAL_PAGE_IDS.map((page) => ({ id: page, title: legalPageTitle(page), symbol: legalPageSymbol(page), url: legalPageUrl(page) })),
        ICP_BEIAN && { id: 'icp', title: ICP_BEIAN.text, symbol: sfSymbol('icp'), url: ICP_BEIAN.url },
        GONGAN_BEIAN && { id: 'gongan', title: GONGAN_BEIAN.text, symbol: sfSymbol('gongan'), url: GONGAN_BEIAN.url }
    ].filter(Boolean);
    const toSheetRows = (entries) => entries.map(({ run, url, ...row }) => row);

    const openSheetId = (randomFoodOpen && !pickerMode) ? 'random'
        // 地图筛选（原生控件接管时）：从右侧按钮组展开，改动立即作用到地图
        : (filterOpen && !pickerMode) ? 'filter'
        // 展会面板盖在地点卡片之上：关闭后仍选中的地点卡片重新出现
        : (exhibitionOpen && exhibition && !pickerMode) ? 'exhibition'
        // 聚合成员列表（“此处有 N 家店”）：选中其中一家后关闭，让位给地点卡片
        : (clusterMembers && !pickerMode) ? 'clusterMembers'
        // 从店卡打开的评价、打卡：玻璃面板暂时代替店卡，关闭后店卡重新出现（设计参考 11.1）
        : (ratingOpen && ratingPlaceId != null && !pickerMode) ? 'rating'
        : (checkInOpen && !pickerMode) ? 'checkIn'
        : (selectedPlace && !pickerMode) ? 'place'
        : (favoritesOwner && !pickerMode) ? 'favorites'
        // 住民的地点列表：选中其中一个地点后让位给地点卡片
        : (userFilter && userPlacesOpen && !pickerMode) ? 'userPlaces'
        : null;
    // 筛选的首次说明：网页面板与原生面板都在 openSheetId 为 filter 时露出（随机美食开着时让位）
    const filterIntro = useFeatureIntro('filter', openSheetId === 'filter');
    // 每次打开面板分配新 token：用户在原生侧关闭后，同一 token 的旧快照不会再弹出，迟到的事件也不会作用到新面板
    const sheetTokenRef = useRef({ id: null, token: 0 });
    sheetTokenRef.current = nextNativeSheetIdentity(sheetTokenRef.current, openSheetId, exhibition?.id);
    let chromeSheet = null;
    if (openSheetId === 'favorites') {
        chromeSheet = {
            id: 'favorites',
            title: favoritesTitle,
            size: 'list',
            message: favoritesMessage || undefined,
            messageTone: !favoriteList ? 'loading' : favoriteList.error ? 'danger' : undefined,
            focusRow: favoriteFocusRow || undefined,
            sections: [{ id: 'places', rows: favoritePlaces.map((place) => ({
                id: favoriteRowId(place), title: place.name, subtitle: place.category, symbol: sfSymbol('placeRow')
            })) }]
        };
    } else if (openSheetId === 'random') {
        chromeSheet = randomFoodChromeSheet(randomFood, { centerOptions: randomCenterOptions });
    } else if (openSheetId === 'filter') {
        chromeSheet = filterChromeSheet({ filter: placeFilter, categories: filterDirectory.list, regions: filterRegions, showAll: filterShowAll, loading: filterDirectory.loading, error: filterDirectory.error, tagQuery: filterTagQuery, aliases: filterAliases, intro: filterIntro });
    } else if (openSheetId === 'exhibition') {
        chromeSheet = exhibitionChromeSheet(exhibition, { iconUrl: exhibitionIconSource(exhibition.icon_url, backendUrl) });
    } else if (openSheetId === 'place') {
        // 地点卡片：两段停靠。第一段是摘要（左上角分享、右上角关闭、一排等宽操作按钮），地图保持可操作，点其他地点时原地更新；
        // 上滑到全屏，显示完整简介、地址、相关日记与图片。操作按钮不收起面板：
        // 打开的网页浮层（分享、导航选择、编辑、日记）与原生反馈页（举报）期间原生面板暂时让位，关闭后回来。
        const unmarked = selectedPlace.isMarked === false;
        // 快照里的地点（marker_only）正在补全详情：简介先转圈、不出评论行；评价没拿到时不显示快照里的旧均分（打开后会跳成另一个数）
        const detailPending = !unmarked && selectedPlace.marker_only === true && !selectedPlace.detail_failed;
        const ratingPending = !unmarked && !placeRating.data && placeRating.loading && preloadedRatingPlace?.rating_estimate == null;
        // 高德临时地点的卡片只留“创建地点”；展会地点复用同一种卡片，只留“导航”
        const venueCard = unmarked && !!selectedPlace.exhibitionVenue;
        const favorited = !!(favoriteIds && favoriteIds.has(selectedPlace.id));
        // 评价：摘要高度只显示标题行与按钮，所以评价汇总放在副标题最前面；全屏详情里另有一行可点开评价面板
        const ratingTier = tierForAverage(ratingSummary.average);
        // 副标题：摘要高度只一行“评分 | 人均”（标签多时也不会把人均挤掉）；上滑展开后两行：“评分（人数） | 人均”与标签
        const rated = !unmarked && !ratingPending && ratingSummary.count > 0;
        const costText = selectedPlace.per_person_cost != null ? t('map:ui.perPersonCost', { per_person_cost: selectedPlace.per_person_cost }) : null;
        const tagsText = selectedPlace.category || t('common:label.uncategorized');
        const subtitleSeparator = t('map:ui.card.subtitleSeparator');
        const compactLine = [rated ? formatAverage(ratingSummary.average) : null, costText].filter(Boolean).join(subtitleSeparator);
        const expandedLine = [
            rated ? t('map:ui.card.ratingWithCount', { average: formatAverage(ratingSummary.average), count: ratingSummary.count }) : null,
            costText
        ].filter(Boolean).join(subtitleSeparator);
        const subtitlePrefix = [moderationShort, ratingRisk ? t('map:rating.riskLabel') : null].filter(Boolean);
        const predictedScore = personalizedRating?.kind === 'prediction' ? formatAverage(personalizedRating.average) : null;
        const nativeDetail = appendCommentsToDetail({
            plain: markdownToPlainText(shownDescription),
            markdown: markdownToNativeInline(shownDescription),
            comments: unmarked ? [] : shownComments
        });
        const ratingRow = !unmarked && !ratingPending && {
            id: 'rating',
            title: summaryText(ratingSummary),
            subtitle: [
                personalizedRating ? (predictedScore
                    ? t('map:rating.native.rowSubtitlePrediction', { tier: tierLabel(tierForAverage(personalizedRating.average)), average: predictedScore })
                    : t('map:rating.native.rowSubtitlePersonalized', { tier: tierLabel(tierForAverage(personalizedRating.average)), average: formatAverage(personalizedRating.average) })) : null,
                ratingRisk ? t('map:rating.riskLabel') : null,
                myRatingTier ? t('map:rating.native.rowSubtitleMine', { tier: tierLabel(myRatingTier) }) : t('map:rating.native.rowSubtitleRate')
            ].filter(Boolean).join(' · '),
            subtitleEmphasis: predictedScore,
            symbol: ratingTier ? ratingTier.symbol : sfSymbol('thumbUp'),
            ...nativeIcon(ratingTier ? `rating.${ratingTier.key}` : 'rating.none'),
            keepsOpen: true
        };
        chromeSheet = {
            id: 'place',
            title: selectedPlace.name || t('common:label.unnamedPlace'),
            // 没有评分也没有人均时摘要只显示标签
            subtitle: [...subtitlePrefix, compactLine || tagsText].filter(Boolean).join(' · '),
            subtitleExpanded: [[...subtitlePrefix, expandedLine].filter(Boolean).join(' · '), tagsText].filter(Boolean),
            size: 'card',
            leading: unmarked ? undefined : { id: 'share', title: t('map:ui.share.title'), symbol: sfSymbol('share'), ...nativeIcon('cardActions.share'), keepsOpen: true },
            // 简介支持基础 Markdown：detail 是去掉标记的纯文本（旧版 App 只认它），detailMarkdown 是原生可显示的行内格式
            // 住民评论按「住民名：评论」接在简介后面（appendCommentsToDetail 控制长度）
            detail: (!detailPending && nativeDetail.plain) || undefined,
            detailMarkdown: (!detailPending && nativeDetail.markdown) || undefined,
            messageTone: detailPending ? 'loading' : undefined,
            // 正文上方的「显示翻译」，译文直接换进 detail / detailMarkdown
            detailAction: translation.available ? {
                id: 'translate', title: translation.label, symbol: sfSymbol('translate'), disabled: translation.status === 'loading', keepsOpen: true
            } : undefined,
            caption: String(selectedPlace.address || '').trim() || undefined,
            actions: [
                (!unmarked || venueCard) && { id: 'navigate', title: t('map:ui.nav.title'), symbol: sfSymbol('navigate'), ...nativeIcon('cardActions.navigate'), tone: 'accent', disabled: !hasNavigationTarget, keepsOpen: true },
                // 高德临时地点还没有收录，不能收藏
                !unmarked && {
                    id: 'favorite',
                    title: favorited ? t('map:ui.favorited') : t('map:ui.favorites'),
                    symbol: favorited ? sfSymbol('favoriteFill') : sfSymbol('favorite'),
                    ...nativeIcon(favorited ? 'cardActions.favoriteActive' : 'cardActions.favorite'),
                    disabled: !!favoriteLoading,
                    keepsOpen: true
                },
                // 自己评过时按钮显示自己的评价
                !unmarked && {
                    id: 'rate',
                    title: myRatingTier ? tierLabel(myRatingTier) : t('map:rating.card.rate'),
                    symbol: myRatingTier ? myRatingTier.symbol : sfSymbol('thumbUp'),
                    ...nativeIcon(myRatingTier ? `rating.${myRatingTier.key}` : 'rating.none'),
                    keepsOpen: true
                },
                unmarked
                    ? (venueCard ? null : { id: 'create', title: t('map:ui.createPlace'), symbol: sfSymbol('create'), ...nativeIcon('cardActions.create'), keepsOpen: true })
                    : { id: 'edit', title: t('map:ui.edit'), symbol: sfSymbol('edit'), ...nativeIcon('cardActions.edit'), keepsOpen: true },
                !unmarked && { id: 'checkIn', title: t('map:checkIn.submit'), symbol: sfSymbol('centerLocation'), disabled: !canCheckIn, keepsOpen: true }
            ].filter(Boolean),
            detailFooterAction: canReportPlace ? { id: 'report', title: t('map:ui.report'), symbol: sfSymbol('report'), ...nativeIcon('cardActions.report'), keepsOpen: true } : undefined,
            sections: [
                // 评论列表在简介末尾，紧接着是“写评论 / 修改我的评论”
                commentAllowed && !detailPending && { id: 'comments', rows: [{ id: 'comment', title: commentLabel, symbol: sfSymbol('writeComment'), keepsOpen: true }] },
                ratingRow && { id: 'rating', title: t('map:rating.panel.title'), rows: [ratingRow] },
                {
                    id: 'meta',
                    // 能打开住民主页时“最近修改”是一行（点按后卡片收起、打开原生住民主页），否则仍是脚注
                    footer: lastModifier && !canOpenModifier ? t('map:ui.lastModified', { modifier: lastModifierText(lastModifier) }) : undefined,
                    rows: [
                        checkInCount > 0 && { id: 'checkInCount', title: t('map:checkIn.count', { count: checkInCount }), symbol: sfSymbol('centerLocation'), disabled: true },
                        moderationStatus && {
                            id: 'moderation', title: moderationFixable ? `${moderationShort} · ${t('map:ui.moderation.fix')}` : moderationShort,
                            subtitle: moderationNote, symbol: sfSymbol('hidden'), tone: 'warning',
                            ...(moderationFixable ? { keepsOpen: true } : { disabled: true })
                        },
                        diaryCount > 0 && { id: 'diaries', title: t('map:ui.diaryCount', { diaryCount }), symbol: sfSymbol('diaries'), keepsOpen: true },
                        dinnerCount > 0 && { id: 'dinners', title: t('map:ui.dinnerCount', { count: dinnerCount }), symbol: sfSymbol('dinners'), keepsOpen: true },
                        !unmarked && isAdmin && { id: 'comments', title: t('map:editEvidence.history'), symbol: sfSymbol('comments'), keepsOpen: true },
                        canOpenModifier && {
                            id: 'modifier',
                            title: t('map:ui.lastModified', { modifier: lastModifier.name }),
                            subtitle: t('map:ui.lastModifiedRow', { date: lastModifier.date || '-' }),
                            symbol: sfSymbol('account')
                        }
                    ].filter(Boolean)
                }
            ].filter(Boolean),
            gallery: unmarked ? [] : [
                nativeGalleryGroup('exterior', t('map:ui.exteriorImages'), selectedPlace.exterior_images),
                nativeGalleryGroup('menu', t('common:label.menu'), selectedPlace.menu_images),
                nativeGalleryGroup('checkin', t('map:checkIn.gallery'), parsePlaceImages(selectedPlace.checkin_images, backendUrl))
            ]
        };
        const closeIcon = nativeIcon('cardActions.close');
        if (closeIcon.image) Object.assign(chromeSheet, { closeImage: closeIcon.image, closeImageTemplate: closeIcon.imageTemplate });
    } else if (openSheetId === 'rating') {
        chromeSheet = ratingChromeSheet({
            place: preloadedRatingPlace, rating: placeRating, isAuthenticated, banned: !!currentUser?.is_banned,
            notice: ratingNoticeText, iconFor: nativeIcon
        });
    } else if (openSheetId === 'checkIn') {
        chromeSheet = checkInChromeSheet({ place: selectedPlace, checkIn });
    } else if (openSheetId === 'userPlaces') {
        chromeSheet = userPlacesChromeSheet(userFilter);
    } else if (openSheetId === 'clusterMembers') {
        chromeSheet = clusterMembersChromeSheet(clusterMembers);
    }
    if (chromeSheet) chromeSheet.token = sheetTokenRef.current.token;

    // 原生工具栏上滑展开的“更多功能”：网页“更多”菜单的同一组操作
    const chromeDrawer = {
        sections: [
            { id: 'actions', title: t('map:ui.moreFeatures'), rows: toSheetRows(moreMenuEntries) },
            { id: 'about', style: 'footnote', rows: toSheetRows(moreFootnoteEntries), footer: t('map:ui.versionFooter', { version: APP_VERSION }) }
        ]
    };


    // 列表 / 地图切换：宽屏在筛选按钮下方，窄屏在筛选按钮上方；列表模式时图标是地图
    const listToggleButton = (size) => (
        <Tooltip text={listShown ? t('places:list.toMap') : t('places:list.toList')} placement={isNarrow ? 'top' : undefined}>
            <div style={{ display: 'inline-block' }}>
                <Button
                    data-tour="listView"
                    onClick={toggleListMode}
                    disabled={!mapReady}
                    aria-label={listShown ? t('places:list.toMap') : t('places:list.toList')}
                    aria-pressed={listShown}
                    style={{
                        width: 44, height: 44, padding: 0, borderRadius: '50%',
                        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                        // 颜色不随状态变化，只换图标（列表 / 地图）
                        background: customThemeColor,
                        color: mapControlIconColor, border: 'none', boxShadow: 'var(--shadow-sm)', opacity: mapReady ? 1 : 0.6
                    }}
                >
                    <span className="material-symbols-outlined" style={{ fontSize: size }}>{listShown ? 'map' : 'view_list'}</span>
                </Button>
            </div>
        </Tooltip>
    );

    // 筛选按钮：宽屏在定位按钮下方，窄屏在定位按钮上方；有筛选时高亮并带小点
    const filterButton = (size) => (
        <Tooltip text={filterActive ? t('places:filter.buttonActive') : t('places:filter.button')} placement={isNarrow ? 'top' : undefined}>
            <div style={{ display: 'inline-block' }}>
                <Button
                    data-tour="filter"
                    onClick={toggleFilter}
                    disabled={!mapReady}
                    aria-label={filterActive ? t('places:filter.buttonActive') : t('places:filter.button')}
                    aria-pressed={filterOpen}
                    style={{
                        width: 44, height: 44, padding: 0, borderRadius: '50%', position: 'relative',
                        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                        background: filterActive || filterOpen ? 'var(--color-primary-active)' : customThemeColor,
                        color: mapControlIconColor, border: 'none', boxShadow: 'var(--shadow-sm)', opacity: mapReady ? 1 : 0.6
                    }}
                >
                    <span className="material-symbols-outlined" style={{ fontSize: size }}>filter_list</span>
                    {filterActive && <span aria-hidden="true" style={{ position: 'absolute', top: 6, right: 6, width: 8, height: 8, borderRadius: '50%', background: 'var(--color-bg-surface)' }} />}
                </Button>
            </div>
        </Tooltip>
    );

    const handleNativeDrawer = ({ rowId }) => {
        const entry = [...moreMenuEntries, ...moreFootnoteEntries].find((item) => item.id === rowId);
        if (!entry || entry.disabled) return;
        if (entry.url) openExternal(entry.url);
        else runMobileMoreAction(entry.run);
    };

    const handleNativeSheet = ({ type, sheetId, token, rowId, text }) => {
        if (sheetId !== sheetTokenRef.current.id || token !== sheetTokenRef.current.token) return;
        if (sheetId === 'rating') {
            if (type === 'dismiss') { setRatingOpen(false); return; }
            const action = type === 'select' ? ratingSheetAction(rowId) : null;
            const banned = !!currentUser?.is_banned;
            // 失败写进面板提示；成功时清掉旧提示（选中格本身就是结果）
            const placeId = ratingPlaceId;
            const notify = (message, tone) => setRatingNotice(tone === 'danger' ? { placeId, text: message } : null);
            if (action?.type === 'rate') chooseRating(placeRating, action.score, { isAuthenticated, banned, onRequireAuth, notify });
            else if (action?.type === 'withdraw' && !banned) withdrawRating(placeRating, { notify });
            else if (action?.type === 'login') onRequireAuth?.();
            else if (action?.type === 'retry') { setRatingNotice(null); placeRating.reload(); }
            return;
        }
        if (sheetId === 'checkIn') {
            // 提交、选图期间原生不让关闭；万一收到也不打断进行中的请求
            if (type === 'dismiss') { if (checkIn.closable) closeCheckIn(); return; }
            if (type === 'input') { if (rowId === 'description') checkIn.setDescription(text); return; }
            const action = checkInSheetAction(rowId);
            if (action?.type === 'score') checkIn.toggleScore(action.score);
            else if (action?.type === 'removePhoto') checkIn.removePhoto(action.id);
            else if (action?.type === 'addPhotos') checkIn.choosePhotos();
            else if (action?.type === 'submit') checkIn.submit();
            else if (action?.type === 'done') closeCheckIn();
            return;
        }
        if (sheetId === 'favorites') {
            if (type === 'dismiss') setFavoritesOwner(null);
            const place = type === 'select' && favoritePlaces.find((item) => favoriteRowId(item) === rowId);
            if (place) openFavoritePlace(place);
        } else if (sheetId === 'random') {
            if (type === 'dismiss') setRandomFoodOpen(false);
            else if (rowId === 'view') randomFood.selectPlace();
            else if (rowId === 'another') randomFood.drawNext();
            else if (rowId?.startsWith('radius:')) randomFood.changeRadius(Number(rowId.slice(7)));
            else if (rowId === 'center:pick') pickRandomCenter();
            else if (rowId?.startsWith('center:') && !randomFood.busy) randomCenterOptions.find(option => `center:${option.id}` === rowId)?.select();
        } else if (sheetId === 'filter') {
            if (type === 'dismiss') { setFilterOpen(false); return; }
            if (type === 'input') {
                const query = applyFilterSheetInput(rowId, text);
                if (query !== null) setFilterTagQuery(query);
                return;
            }
            const change = applyFilterSheetRow(placeFilter, rowId);
            if (change?.filter) onPlaceFilterChange?.(change.filter);
            else if (change?.toggleShowAll) setFilterShowAll((value) => !value);
        } else if (sheetId === 'exhibition') {
            if (type === 'dismiss') onCloseExhibition?.();
            else if (rowId === 'random') openExhibitionRandom();
            else if (rowId === 'venue') showExhibitionVenue();
        } else if (sheetId === 'place') {
            if (type === 'dismiss') {
                closePopup?.();
                return;
            }
            if (!selectedPlace) return;
            switch (rowId) {
                case 'navigate': handleNavigate(); break;
                case 'share': setShareOpen(true); break;
                case 'favorite':
                    if (selectedPlace.isMarked !== false && !favoriteLoading) onToggleFavorite?.(selectedPlace);
                    break;
                case 'create': openCreateFromPoi?.(); break;
                case 'edit': openManagePanel?.(); break;
                case 'moderation': if (moderationFixable) openManagePanel?.(); break;
                case 'comments': if (isAdmin) openCommentPanel?.(); break;
                case 'diaries': openDiaries(); break;
                case 'dinners': openDinners(); break;
                case 'checkIn': openCheckIn(); break;
                case 'comment': openCommentForm(); break;
                case 'rate':
                case 'rating': openRating(); break;
                case 'translate': translation.toggle(); break;
                case 'report': reportPlace(); break;
                case 'modifier': openModifierProfile(); break;
                default:
            }
        } else if (sheetId === 'userPlaces') {
            // 下滑、点地图或关闭钮只收起列表，筛选保留
            if (type === 'dismiss') { setUserPlacesOpen(false); return; }
            runUserPlacesRow(rowId);
        } else if (sheetId === 'clusterMembers') {
            const place = type === 'select' && findClusterMember(clusterMembers, rowId);
            if (place) onSelectClusterMember?.(place);
            else onCloseClusterMembers?.();
        }
    };

    const { results: spResults, resultTerm: spResultTerm, loading: spLoading, error: spError, retry: retrySpSearch } = useSearchPanel(addMode ? '' : searchTerm, mapRef, backendUrl, mapReady, places, token);
    const hasSubmittedSearch = Array.isArray(searchResults);
    const baseResults = hasSubmittedSearch ? searchResults : spResults;
    const showSearchResults = !!searchTerm && searchResultsVisible && (
        addMode || aiThinking || aiRecommendations.length > 0 || hasSubmittedSearch || searchFailed || spLoading || spError || Array.isArray(spResults)
    );
    const recommendations = addMode ? [] : aiRecommendations.filter(recommendation => recommendation?.place).slice(0, 3);
    const filterNote = aiRecommendationFilterText(recommendations);
    const recommendedIds = new Set(aiRecommendations.map(recommendation => String(recommendation?.place?.id)));
    const candidateResults = showSearchResults && !addMode && Array.isArray(baseResults)
        ? baseResults.filter(place => !recommendedIds.has(String(place.id))) : [];
    // 普通搜索结果不按地图筛选（筛选只作用在 AI 推荐上，由后端挑）
    const siteResults = candidateResults.filter(place => place.isMarked !== false);
    const amapResults = showSearchResults && externalSearchAllowed ? unmarkedExternalPlaces(externalSearch.results, [...(places || []), ...candidateResults.filter(place => place.isMarked !== false)], currentMapCenter(mapRef)) : [];
    const previewLoading = !Array.isArray(baseResults) && spLoading && !searchFailed;
    const noAiResults = !aiThinking && aiRecommendations.length === 0;
    const siteSearchFailed = searchFailed || (!hasSubmittedSearch && spError);
    const noSearchResults = !siteSearchFailed && !candidateResults.length && !amapResults.length && noAiResults && !spLoading;
    const showAiSearchHint = noAiResults && !hasSubmittedSearch && Array.isArray(spResults) && !spLoading;
    const retrySiteSearch = () => (searchFailed ? submitSearch(searchTerm) : retrySpSearch());
    const externalSearchDisabled = !mapReady || externalSearch.loading || externalSearch.loaded;
    const externalSearchLabel = externalSearch.loading ? t('map:ui.search.externalLoading') : externalSearch.loaded ? t('map:ui.search.externalLoaded')
        : externalSearch.error ? t('map:ui.search.externalRetry') : t('map:ui.search.findUnlisted');
    const resultDistance = item => Number.isFinite(item.dist) ? tx('map:ui.distance', {
        distance: item.dist < 1000 ? t('map:ui.metersShort', { dist: Math.round(item.dist) }) : t('map:ui.kilometersShort', { dist: (item.dist / 1000).toFixed(1) })
    }) : '';
    const resultSubtitle = item => item.address || item.category || markdownToPlainText(item.description) || '';
    const recommendationDisplay = (recommendation, index) => aiRecommendationDisplay(recommendation, index, recommendations.length);

    const previewMatchesSearch = addMode || hasSubmittedSearch || !Array.isArray(spResults) || spResultTerm === searchTerm;
    const nativeSearchEntries = [];
    if (compactSearch && searchExpanded && showSearchResults && previewMatchesSearch && chromeOwner && !nativeOverlayActive && !nativeAlongRoute.active) {
        const append = (id, kind, title, fields) => nativeSearchEntries.push({ id, kind, title, ...fields });
        const appendPlaces = (source, title, items, external = false) => {
            if (!items.length) return;
            append(`${source}-heading`, 'heading', title);
            items.forEach((place, index) => append(`${source}:${index}`, 'place', place.name || t('common:label.unnamedPlace'), {
                place, subtitle: resultSubtitle(place), detail: resultDistance(place), badge: external ? t('map:ui.nav.amap') : ''
            }));
        };
        if (addMode) {
            if (externalSearch.loading) append('external-loading', 'loading', externalSearchLabel);
            appendPlaces('external', t('map:ui.search.amapResults'), amapResults, true);
            if (externalSearch.loaded && !amapResults.length) append('external-empty', 'message', t('map:ui.search.externalEmpty'));
            if (externalSearch.error) {
                append('external-error', 'error', externalSearch.error);
                append('external-search', 'button', externalSearchLabel, { action: searchUnlistedPlaces, disabled: externalSearchDisabled });
            }
        } else {
            if (aiThinking) append('ai-loading', 'loading', t('map:ui.search.loadingFun'));
            if (filterNote) append('ai-filter', 'message', t('places:filter.aiAppliedTo', { filter: filterNote }));
            recommendations.forEach((recommendation, index) => {
                const { place, reason } = recommendation;
                const { heading, badge, subtitle } = recommendationDisplay(recommendation, index);
                append(`ai:${index}`, 'recommendation', place.name || t('common:label.unnamedPlace'), { place, detail: heading, badge, subtitle, reason });
            });
            if (previewLoading) {
                append('site-loading', 'loading', t('map:ui.search.loading'));
            } else {
                if (siteSearchFailed) {
                    append('site-error', 'error', t('map:ui.search.failed'));
                    append('site-retry', 'button', t('map:ui.search.retry'), { action: retrySiteSearch, disabled: searching });
                }
                appendPlaces('site', t('map:ui.search.sitePlaces'), siteResults);
                appendPlaces('external', t('map:ui.search.amapResults'), amapResults, true);
                if (noSearchResults) append('site-empty', 'message', t('map:ui.search.noResults'));
                if (showAiSearchHint) append('ai-hint', 'message', t('map:ui.search.aiHintMobile'));
                if (externalSearch.error) append('external-error', 'error', externalSearch.error);
                if (externalSearch.loaded && !amapResults.length) append('external-empty', 'message', t('map:ui.search.externalEmpty'));
                append('external-search', 'button', externalSearchLabel, { action: searchUnlistedPlaces, disabled: externalSearchDisabled });
            }
        }
    }
    const nativeSearchIdentity = useRef({ key: '', token: 0, presentation: 0 });
    const searchIdentityKey = nativeSearchEntries.length ? JSON.stringify([searchTerm, searchResetKey, addMode, feedback?.queryEpoch,
        nativeSearchEntries.filter(entry => entry.place).map(entry => [entry.id, placeKey(entry.place)])]) : '';
    if (nativeSearchIdentity.current.key !== searchIdentityKey) {
        const { key, token, presentation } = nativeSearchIdentity.current;
        nativeSearchIdentity.current = { key: searchIdentityKey, token: token + 1, presentation: presentation + (!key && searchIdentityKey ? 1 : 0) };
    }
    const nativeSearchCards = [];
    const nativeSearchResults = nativeSearchEntries.length ? {
        token: nativeSearchIdentity.current.token,
        entries: nativeSearchEntries.map(entry => {
            const { action, place, ...display } = entry;
            if (Number.isSafeInteger(place?.id) && nativeSearchCards.length < 200) {
                entry.cardId = `native:${nativeSearchIdentity.current.presentation}:${entry.id}:${place.id}`;
                nativeSearchCards.push({ id: place.id, cardId: entry.cardId });
                display.trackExposure = entry.trackExposure = !!feedback?.consent?.feedback;
            }
            return display;
        })
    } : null;

    // 非选点器的 MapView 只有 App 常驻的主地图：它持有原生会话，地图页被其他页面盖住时只收起原生控件
    const chrome = useMapChrome({
        enabled: iosMap,
        visible: chromeOwner && !nativeOverlayActive && !nativeAlongRoute.active,
        items: chromeItems,
        theme: { primary: customThemeColor, onPrimary: pickContrastTextColor(customThemeColor), dark },
        floatingGap: 14,
        search: compactSearch ? {
            expanded: searchExpanded,
            placeholder: addSearchPlaceholder ?? t('map:ui.searchPlaceholderShort'),
            hint: addMode ? t('map:ui.search.amapResults') : t('map:ui.search.nativeHint'),
            busyLabel: externalSearch.loading ? t('map:ui.search.externalLoading') : t('map:ui.search.loading'),
            busy: !!searching || externalSearch.loading,
            text: searchTerm,
            textVersion: searchTextVersion,
            focusToken: nativeFocusRequest.token,
            focus: nativeFocusRequest.focus,
            results: nativeSearchResults
        } : undefined,
        sheet: chromeSheet,
        drawer: chromeDrawer,
        skin: iosApp ? nativeSkinChrome() : undefined,
        // 指引打开期间始终下发（第一步报上来之前只变暗）：原生控件不收起，必须同时停止接收触摸
        tour: onboardingOpen ? { step: onboardingStep?.id || '', target: null, drawer: false, ...onboardingStep?.native } : null,
        onAction: handleChromeAction,
        onSearch: handleNativeSearch,
        onSheet: handleNativeSheet,
        onDrawer: handleNativeDrawer
    });
    // 原生控件接管输入框。旧版 App 继续用网页结果框。
    const nativeChrome = chrome.mode === 'native';
    // 仅卡片打开、展开或窗口重排时避让。之后用户可任意拖动地图。
    const tablet = chrome.tablet;
    useEffect(() => {
        const map = mapRef?.current;
        if (!tablet?.card || openSheetId !== 'place' || !selectedPlace || !map) return;
        const point = projectToContainer(map, [Number(selectedPlace.longitude), Number(selectedPlace.latitude)]);
        const shift = cardAvoidance(point, tablet, containerRef?.current?.getBoundingClientRect());
        if (shift) map.panBy(shift.x, shift.y);
    }, [tablet, selectedPlaceKey, openSheetId, mapReady]);
    // 右上角按钮组的位置交给 App：展会入口排在它下面，公告给它留出宽度
    const buttonsRect = tablet?.floating || null;
    const buttonsRectKey = JSON.stringify(buttonsRect);
    const onButtonsRectChangeRef = useRef(onButtonsRectChange);
    onButtonsRectChangeRef.current = onButtonsRectChange;
    useEffect(() => { onButtonsRectChangeRef.current?.(JSON.parse(buttonsRectKey)); }, [buttonsRectKey]);
    useEffect(() => () => onButtonsRectChangeRef.current?.(null), []);
    // 筛选从右上角展开，其余面板在工具栏上方，与横屏的列表同一列：面板开着时列表先让位，关掉后原样回来
    const columnPanelOpen = !!tablet && !!openSheetId && openSheetId !== 'filter' && openSheetId !== 'place';
    const columnCovered = columnPanelOpen && tablet.side;

    // 原生显示没有网页 Exposure 元素；只在原生弹窗实际可见并停留后记录曝光。
    useEffect(() => {
        const place = randomFood.result?.place;
        if (!nativeChrome || !chromeOwner || !chrome.showing || !randomFoodOpen || !place || !feedback?.consent?.feedback) return undefined;
        const timer = setTimeout(() => {
            if (document.visibilityState === 'visible') feedback.expose('random', place.id, 0, randomFood.result.decision_id, undefined);
        }, 800);
        return () => clearTimeout(timer);
    }, [nativeChrome, chromeOwner, chrome.showing, randomFoodOpen, randomFood.result, feedback]);
    // 网页工具栏、定位按钮、头像与底部输入框：原生接管后不渲染；原生面板（顺路吃 / 住民主页）打开期间也隐藏
    const webChromeHidden = nativeChrome || chrome.holdWeb || nativeAlongRoute.active || nativeOverlayActive;

    // 指引按当前布局介绍按钮：原生控件握手中先不弹出，免得指向随后被替换的网页工具栏
    const onboardingVariant = nativeChrome ? 'native' : (isNarrow ? (iosApp ? 'ios' : 'mobile') : 'desktop');
    const onboardingSteps = React.useMemo(
        () => buildOnboardingSteps({ variant: onboardingVariant }),
        [onboardingVariant]
    );
    const canAutoOnboard = chromeOwner && mapReady && !pickerMode && !chrome.connecting && !onboardingOpen
        && !selectedPlace && !addMode && !searchFocused && !searchExpanded && !favoritesOwner && !mobileMoreOpen;
    useEffect(() => {
        if (!canAutoOnboard || readOnboardingSeen()) return undefined;
        let timer = 0;
        // 其他浮层（登录框、分享链接打开的地点卡片、展会面板等）都关闭后，地图静置片刻再出现
        const schedule = (list) => {
            window.clearTimeout(timer);
            if (!list.length) timer = window.setTimeout(showOnboarding, 900);
        };
        schedule(getOverlayEntries());
        const unsubscribe = subscribeOverlays(schedule);
        return () => {
            window.clearTimeout(timer);
            unsubscribe();
        };
    }, [canAutoOnboard]);
    useEffect(() => {
        if (!mapReady || !onboardingRequestId || handledOnboardingRequest.current === onboardingRequestId) return;
        handledOnboardingRequest.current = onboardingRequestId;
        openOnboarding();
    }, [onboardingRequestId, mapReady]);
    // 离开地图页（例如从应用链接打开别的页面）时收起，不算看过
    useEffect(() => {
        if (!chromeOwner) setOnboardingOpen(false);
    }, [chromeOwner]);

    // 文本变化若不是原生刚回传的输入，就是网页自己改写的（选中建议、清空、分享链接等）：递增版本号让原生覆盖输入框。
    // 按队列比对而不是只比最新值：快速输入时较早一次渲染的提交可能晚于下一次回传。
    useEffect(() => {
        const pending = pendingNativeTextsRef.current;
        const index = pending.indexOf(searchTerm);
        if (index >= 0) {
            pending.splice(0, index + 1);
            return;
        }
        pending.length = 0;
        setSearchTextVersion((version) => version + 1);
    }, [searchTerm]);

    // 有进行中的搜索（例如分享链接定位到地点）时保持展开，否则搜索结果留在地图上却无处清除
    useEffect(() => {
        if (compactSearch && !searchExpanded && (searchTerm.trim() || Array.isArray(searchResults))) {
            setSearchExpanded(true);
        }
    }, [compactSearch, searchExpanded, searchTerm, searchResults]);

    // 展开时点地图：收起搜索结果与键盘，方便查看地图上的结果
    useEffect(() => {
        const el = containerRef?.current;
        if (!compactSearch || !searchExpanded || !el) return undefined;
        const onPointerDown = () => {
            setSearchResultsVisible(false);
            if (nativeChrome) {
                if (searchFocused) requestNativeSearchFocus(false);
            } else if (document.activeElement === inputRef.current) {
                inputRef.current.blur();
            }
        };
        el.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
        const nativeMap = chrome.searchResults && mapRef?.current?.isNativeMap ? mapRef.current : null;
        const nativeMapTapEvents = ['click', 'markerTap', 'clusterTap'];
        nativeMapTapEvents.forEach(event => nativeMap?.on(event, onPointerDown));
        return () => {
            el.removeEventListener('pointerdown', onPointerDown, { capture: true });
            nativeMapTapEvents.forEach(event => nativeMap?.off(event, onPointerDown));
        };
    }, [compactSearch, searchExpanded, nativeChrome, searchFocused, chrome.searchResults, mapReady]);

    useEffect(() => () => window.clearTimeout(webBlurTimerRef.current), []);

    const stabilizeMobileSearchViewport = () => {
        if (!isNarrow) return;
        const anchorViewport = () => {
            // Mobile browsers may scroll the layout viewport while revealing the keyboard.
            // The map is a fixed app surface, so always keep that viewport anchored at zero.
            window.scrollTo(0, 0);
            document.documentElement.scrollTop = 0;
            document.body.scrollTop = 0;
        };
        window.requestAnimationFrame(anchorViewport);
        window.setTimeout(anchorViewport, 250);
    };

    // 当外部通过 searchResetKey 信号要求关闭搜索建议面板时（如分享链接跳转），
    // 收起下拉建议让搜索框呈现"已提交"的外观
    useEffect(() => {
        if (searchResetKey > 0) {
            setSearchResultsVisible(false);
            // 外部清空了搜索（开始添加地点、顺路吃等）：收回工具栏
            if (!searchTerm) {
                setSearchExpanded(false);
                setWebSearchEditing(false);
            }
        }
    }, [searchResetKey]);

    // Keep the search bar centered in wide mode.
    useLayoutEffect(() => {
        if (isNarrow) return;
        const searchEl = searchBarRef.current;
        if (!searchEl) return;

        const updatePosition = () => {
            searchEl.style.left = '50%';
            searchEl.style.transform = 'translateX(-50%)';
        };

        updatePosition();
        window.addEventListener('resize', updatePosition);
        return () => window.removeEventListener('resize', updatePosition);
    }, [isNarrow, pickerMode]);

    useEffect(() => {
        if (!selectedPlace) {
            setNavPickerOpen(false);
            setShareOpen(false);
        }
    }, [selectedPlace]);

    // 按地点身份计时：同一地点的字段更新（例如评价汇总刷新）不重新触发防误触
    useEffect(() => { setCheckInTarget(null); }, [selectedPlaceKey, token]);
    useEffect(() => { setCheckInResult(null); }, [selectedPlaceKey, markerCheckInCount]);
    useEffect(() => { if (!chromeOwner) setCheckInTarget(null); }, [chromeOwner]);
    useLayoutEffect(() => {
        if (!selectedPlaceKey) {
            popupOpenedAtRef.current = 0;
            return;
        }
        popupOpenedAtRef.current = window.performance.now();
    }, [selectedPlaceKey]);

    // 原生展会面板第一段时地图仍可点选：选中另一个地点就收起展会面板，让地点卡片出现
    const exhibitionOpenRef = useRef(exhibitionOpen);
    exhibitionOpenRef.current = exhibitionOpen;
    useEffect(() => {
        if (selectedPlaceKey && exhibitionOpenRef.current) onCloseExhibition?.();
    }, [selectedPlaceKey]);

    const handlePopupButtonClickCapture = (event) => {
        const button = event.target.closest?.('button');
        if (!button || !event.currentTarget.contains(button)) return;
        const elapsed = window.performance.now() - popupOpenedAtRef.current;
        if (popupOpenedAtRef.current && elapsed < POPUP_GHOST_CLICK_GUARD_MS) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
    };

    // Close detail and rating panels if popup closes
    useEffect(() => {
        if (!selectedPlace) {
            setDetailOpen(false);
            setRatingOpen(false);
        }
    }, [selectedPlace]);

    // search bar stays open by default — collapse behaviors removed

    const navigateToPlace = (longitude, latitude) => {
        if (!longitude || !latitude || !mapRef?.current) return;
        if (typeof onProgrammaticMapMove === 'function') {
            onProgrammaticMapMove();
        }
        mapRef.current.setCenter([longitude, latitude]);
        mapRef.current.setZoom(16);
    };

    const hexToRgba = (hex, a = 1) => {
        try {
            let h = (hex || '').replace('#', '');
            if (h.length === 3) h = h.split('').map(c => c + c).join('');
            const bigint = parseInt(h, 16);
            const r = (bigint >> 16) & 255;
            const g = (bigint >> 8) & 255;
            const b = bigint & 255;
            return `rgba(${r},${g},${b},${a})`;
        } catch (e) {
            return `rgba(0,0,0,${a})`;
        }
    };

    const searchButtonLabel = hasSubmittedSearch
        ? (searchResultsVisible ? t('map:ui.collapseResults') : t('map:ui.expandResults'))
        : (tipText || t('common:action.search'));
    const searchButtonIconColor = whiteMapControlIcons ? mapControlIconColor : pickContrastTextColor(customThemeColor);

    const handleSearchButtonClick = () => {
        if (addMode) { submitSearch(searchTerm); return; }
        if (hasSubmittedSearch) {
            setSearchResultsVisible((visible) => !visible);
            return;
        }
        submitSearch(searchTerm);
    };

    const handleClearSearchInput = () => {
        feedback?.beginSearch();
        setSearchTerm('');
        setSearchResultsVisible(false);
        clearSearch();
        if (inputRef.current) inputRef.current.focus();
    };

    const handleSelectSpItem = (item, cardId, searchCards) => {
        feedback?.record('click', 'search', item.id, { card_id: cardId, search_cards: searchCards });
        setSearchTerm(item.name || item.address);
        setSearchResultsVisible(false);
        if (compactSearch) {
            // 选中后收起键盘，地点卡片接管底部
            if (nativeChrome) requestNativeSearchFocus(false);
            else blurWebSearch();
        }
        if (onSelectSuggestion) {
            onSelectSuggestion(item);
        }
        if (mapRef?.current && item.longitude && item.latitude) {
            if (typeof onProgrammaticMapMove === 'function') {
                onProgrammaticMapMove();
            }
            mapRef.current.setCenter([item.longitude, item.latitude]);
            mapRef.current.setZoom(16);
        }
    };

    const renderSpSection = (title, items, hasMore, onMore) => {
        if (!items || items.length === 0) return null;
        return (
            <div style={{ marginBottom: 12 }}>
                <div style={{ padding: '4px 12px', fontSize: 12, color: 'var(--color-text-secondary)', fontWeight: 700, display: 'flex', justifyContent: 'space-between' }}>
                    <span>{title}</span>
                    {hasMore && onMore && (
                        <span onClick={onMore} style={{ cursor: 'pointer', color: customThemeSecondary || customThemeColor }}>{t('map:ui.seeMore')}</span>
                    )}
                </div>
                {items.map((item, rank) => {
                    const isAmapResult = item.isMarked === false;
                    return (
                        <Exposure feedback={feedback} placeId={item.id} surface="search" rank={rank}
                            key={item.id}
                            onClick={(event) => handleSelectSpItem(item, event.currentTarget.dataset.feedbackCard)}
                            style={{
                                padding: '8px 12px',
                                cursor: 'pointer',
                                borderBottom: '1px solid var(--color-border)',
                                display: 'flex',
                                flexDirection: 'column',
                                background: isAmapResult ? 'var(--theme-secondary-0-12)' : 'transparent'
                            }}
                            onMouseEnter={(e) => e.currentTarget.style.backgroundColor = 'var(--color-bg-overlay)'}
                            onMouseLeave={(e) => e.currentTarget.style.backgroundColor = isAmapResult ? 'var(--theme-secondary-0-12)' : 'transparent'}
                        >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                                <span style={{ fontSize: 15, color: 'var(--color-text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{item.name}</span>
                                {isAmapResult && (
                                    <span style={{
                                        flexShrink: 0,
                                        padding: '1px 6px',
                                        borderRadius: 999,
                                        border: '1px solid var(--theme-secondary)',
                                        background: 'var(--color-bg-surface)',
                                        color: 'var(--theme-secondary)',
                                        fontSize: 11,
                                        fontWeight: 600
                                    }}>{t('map:ui.nav.amap')}</span>
                                )}
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
                                <span style={{ fontSize: 12, color: 'var(--color-text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 1, paddingRight: 8 }}>
                                    {resultSubtitle(item)}
                                </span>
                                {Number.isFinite(item.dist) && (
                                    <span style={{ fontSize: 11, color: 'var(--color-text-muted)', whiteSpace: 'nowrap', flexShrink: 0 }}>
                                        {resultDistance(item)}
                                    </span>
                                )}
                            </div>
                        </Exposure>
                    );
                })}
            </div>
        );
    };

    const renderAiRecommendations = () => {
        const cards = recommendations.map((recommendation, index) => {
            const place = recommendation.place;
            const { heading, badge, subtitle } = recommendationDisplay(recommendation, index);
            return (
                <Exposure feedback={feedback} placeId={place.id} surface="search" rank={index}
                    key={`ai-recommendation-${place.id ?? index}`}
                    onClick={(event) => handleSelectSpItem(place, event.currentTarget.dataset.feedbackCard)}
                    style={{
                        margin: `${index === 0 ? 10 : 0}px 10px 12px`,
                        padding: 12,
                        cursor: 'pointer',
                        borderRadius: 'var(--radius-lg)',
                        border: '1px solid var(--theme-primary)',
                        background: 'var(--color-bg-surface)',
                        boxShadow: '0 0 8px var(--theme-primary-0-25)',
                        animation: 'yuyuko-card-in 200ms ease-out both',
                        animationDelay: `${index * 60}ms`
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--color-text-primary)', fontWeight: 700, fontSize: 13 }}>
                            <span className="material-symbols-outlined" style={{ fontSize: 20, color: 'var(--theme-icon)' }}>restaurant_menu</span>
                            {heading}
                        </div>
                        <span style={{
                            color: 'var(--color-text-primary)',
                            background: 'var(--theme-secondary-0-12)',
                            border: '1px solid var(--theme-secondary)',
                            borderRadius: 999,
                            padding: '2px 7px',
                            fontSize: 12,
                            fontWeight: 700,
                            whiteSpace: 'nowrap'
                        }}>{badge}</span>
                    </div>
                    <div style={{ marginTop: 8, fontSize: 16, fontWeight: 700, color: 'var(--color-text-primary)' }}>{place.name}</div>
                    {subtitle && (
                        <div style={{ marginTop: 3, color: 'var(--color-text-secondary)', fontSize: 12 }}>
                            {subtitle}
                        </div>
                    )}
                    <div style={{ marginTop: 8, color: 'var(--color-text-primary)', fontSize: 13, lineHeight: 1.55 }}>
                        {/* 推荐语由后端固定模板拼成（模型只判断相关性并摘店铺介绍原文），不是 AI 生成内容，不标注 */}
                        {recommendation.reason}
                    </div>
                </Exposure>
            );
        });
        if (!filterNote) return cards;
        return [
            <div key="ai-filter-note" role="note" style={{ margin: '10px 12px 0', display: 'flex', alignItems: 'center', gap: 6, color: 'var(--color-text-secondary)', fontSize: 12 }}>
                <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 16, color: 'var(--theme-icon)' }}>filter_alt</span>
                <span>{t('places:filter.aiAppliedTo', { filter: filterNote })}</span>
            </div>,
            ...cards.map((card, index) => (index === 0 ? React.cloneElement(card, { style: { ...card.props.style, marginTop: 6 } }) : card))
        ];
    };

    const handlePickPlace = async () => {
        if (!selectedPlace) return;
        if (isPosterPicker && selectedPlaceAlreadyPicked) {
            if (typeof onRemovePickedPlace === 'function') onRemovePickedPlace(selectedPlace);
        } else if (typeof onPickPlace === 'function') {
            // 地图快照里的地点只有标记字段：交给饭局、日记、海报前先补全地址、图片等
            const place = ensurePlaceDetail ? await ensurePlaceDetail(selectedPlace) : selectedPlace;
            if (!place) return;
            if (place.marker_only === true) { showTip?.(t('map:main.markerLoadFailed')); return; }
            onPickPlace(place);
        }
        if (typeof closePopup === 'function') closePopup();
    };

    const openDetailPanel = () => {
        setDetailOpen(true);
    };

    const getPopupDescriptionPreview = (description) => {
        // 小卡只放一段摘要：去掉 Markdown 标记后压成一行
        const raw = markdownToPlainText(description).replace(/\s+/g, ' ').trim();
        if (!raw) return { text: '', hasMore: false };
        // 日文译文比中文原文长，放宽到同样的信息量
        const limit = translation.status === 'shown' ? 140 : 80;
        if (raw.length <= limit) return { text: raw, hasMore: false };
        return { text: `${raw.slice(0, limit).trimEnd()}…`, hasMore: true };
    };

    // 搜索结果下拉：窄屏搜索框在底部，结果向上展开
    const searchDropdownPreset = getPreset('dropdown', { ...motionFlags, opensUp: isNarrow });

    // 小卡上的评价摘要：档位词带颜色、分数、人数；登录后附带按口味加权与自己的评价。点开评价面板
    const renderRatingRow = () => {
        const tier = tierForAverage(ratingSummary.average);
        return (
            <button
                type="button"
                onClick={openRating}
                aria-label={t('map:rating.card.openLabel', { summary: summaryText(ratingSummary) })}
                className="fm-pressable"
                style={{
                    marginTop: 8, width: '100%', minHeight: 40, padding: '6px 8px', display: 'flex', alignItems: 'center', gap: 6,
                    border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', background: 'transparent',
                    color: 'var(--color-text-primary)', fontSize: 13, textAlign: 'left', cursor: 'pointer', touchAction: 'manipulation'
                }}
            >
                <SkinIcon slot={tier ? `rating.${tier.key}` : 'rating.none'} size={20}>
                    <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 20, flexShrink: 0, color: tier ? tier.tone : 'var(--color-text-muted)', fontVariationSettings: tier?.fill ? "'FILL' 1" : undefined }}>{tier ? tier.icon : 'rate_review'}</span>
                </SkinIcon>
                <span style={{ flex: 1, minWidth: 0, display: 'flex', flexWrap: 'wrap', columnGap: 8, rowGap: 2, alignItems: 'baseline' }}>
                    <span style={{ whiteSpace: 'nowrap' }}>
                        {ratingSummary.count > 0
                            ? tx('map:rating.card.summary', {
                                tier: <strong style={{ color: tier.tone }}>{tierLabel(tier)}</strong>,
                                average: formatAverage(ratingSummary.average),
                                count: ratingSummary.count
                            })
                            : t('map:rating.summary.none')}
                    </span>
                    {personalizedRating && (
                        <span style={{ whiteSpace: 'nowrap', fontSize: 12, color: 'var(--color-text-secondary)' }}>
                            {personalizedRating.kind === 'prediction'
                                ? tx('map:rating.card.prediction', { average: <RatingPredictionValue average={personalizedRating.average} /> })
                                : t('map:rating.card.personalized', { average: formatAverage(personalizedRating.average) })}
                        </span>
                    )}
                    {myRatingTier && <span style={{ whiteSpace: 'nowrap', fontSize: 12, color: myRatingTier.tone }}>{t('map:rating.card.mine', { tier: tierLabel(myRatingTier) })}</span>}
                    {ratingRisk && <span style={{ fontSize: 12, color: 'var(--color-warning)' }}>{t('map:rating.riskLabel')}</span>}
                </span>
                <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 18, flexShrink: 0, color: 'var(--color-text-muted)' }}>chevron_right</span>
            </button>
        );
    };

    // 地点卡片的“更多”：详情、分享、编辑、举报（主次之外的操作）
    const [cardMoreOpen, setCardMoreOpen] = useState(false);
    const cardMoreRef = useRef(null);
    useEffect(() => { setCardMoreOpen(false); }, [selectedPlaceKey]);
    const favorited = !!(selectedPlace && favoriteIds && favoriteIds.has(selectedPlace.id));
    const cardMoreEntries = [
        { id: 'details', title: t('map:ui.card.details'), icon: 'info', slot: 'cardActions.details', run: () => { setDetailFocus(null); setDetailOpen(true); } },
        { id: 'share', title: t('map:ui.share.title'), icon: 'share', slot: 'cardActions.share', run: () => setShareOpen(true) },
        { id: 'edit', title: t('map:ui.edit'), icon: 'edit', slot: 'cardActions.edit', run: () => openManagePanel?.() },
        // 评价在卡片的评价行也能打开；操作栏放评论
        {
            id: 'rating',
            title: myRatingTier ? t('map:rating.card.mine', { tier: tierLabel(myRatingTier) }) : t('map:rating.card.rate'),
            icon: myRatingTier ? myRatingTier.icon : 'rate_review',
            slot: myRatingTier ? `rating.${myRatingTier.key}` : 'rating.none',
            run: openRating
        },
        isAdmin && { id: 'comments', title: t('map:editEvidence.history'), icon: 'history', slot: 'cardActions.details', run: () => openCommentPanel?.() },
        !iosApp && canReportPlace && { id: 'report', title: t('map:ui.report'), icon: 'flag', slot: 'cardActions.report', run: reportPlace }
    ].filter(Boolean);

    // 地点卡片内容：宽屏卡片与窄屏底部面板共用。外框可由皮肤替换（窄屏面板的外框见 skins/skin.css 的 .fm-skin-card）；
    // App 内的底部面板是液态玻璃，不画主题边框
    const renderPlaceCard = (inSheet) => (
        <div
            ref={popupRef}
            onClickCapture={handlePopupButtonClickCapture}
            style={inSheet
                ? { padding: '2px 16px 14px', color: 'var(--color-text-primary)' }
                : {
                    backgroundColor: 'var(--skin-card-bg, var(--color-bg-surface))',
                    backgroundImage: 'var(--skin-card-texture, none)',
                    backgroundSize: 'var(--skin-card-texture-size, auto)',
                    color: 'var(--color-text-primary)', padding: 12,
                    borderRadius: 'var(--skin-card-radius, var(--radius-lg))',
                    border: 'var(--skin-card-border-width, 1px) solid var(--skin-card-border-color, var(--color-border))',
                    boxShadow: 'var(--skin-card-shadow, var(--shadow-surface))',
                    minWidth: 200, width: 'min(92vw, 320px)', maxWidth: 'min(92vw, 320px)', boxSizing: 'border-box',
                    ...(cardFrameActive ? { position: 'relative' } : null)
                }}
        >
            <SkinFrame slot="placeCard.frame" disabled={inSheet && platform !== 'web'} />
            {/* 首屏：店名、分类与人均、简介、评价；修改人与日期放到最下面 */}
            {/* 关闭钮统一放在容器右上角（设计参考 7.6） */}
            <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                <strong style={{ flex: 1, minWidth: 0, fontSize: 17, fontWeight: 600, lineHeight: 1.35, paddingTop: 4, color: 'var(--color-text-primary)', overflowWrap: 'anywhere' }}>{selectedPlace.name}</strong>
                {!hideNonSearchButtons && (
                    <IconButton icon="close" label={t('common:action.close')} onClick={closePopup} style={{ flexShrink: 0 }} />
                )}
            </div>
            {/* 展会地点没有分类和人均，不显示这一行 */}
            {!selectedPlace.exhibitionVenue && (
                <div style={{ marginTop: 2, color: 'var(--color-text-secondary)', fontSize: 13, display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 10 }}>
                    <span>{selectedPlace.category || t('common:label.uncategorized')}</span>
                    {selectedPlace.per_person_cost != null && <span>{tx('map:ui.perPersonCost', { per_person_cost: selectedPlace.per_person_cost })}</span>}
                </div>
            )}
            <div style={{ marginTop: 6, fontSize: 13, color: 'var(--color-text-primary)', lineHeight: 1.5, wordBreak: 'break-word' }}>
                <TranslateToggle translation={translation} />
                {inSheet && showCardDetails ? (
                    <>
                        <Markdown text={shownDescription} style={{ lineHeight: 1.55 }} />
                        <PlaceCommentList comments={shownComments} onWrite={commentEntry} writeLabel={commentLabel} />
                    </>
                ) : (() => {
                    // 有评论时也给“展开”：评论在完整描述的末尾
                    const preview = getPopupDescriptionPreview(shownDescription);
                    const text = preview.text;
                    const hasMore = preview.hasMore || hasComments;
                    return (
                        <>
                            <span>{text}</span>
                            {hasMore && !pickerMode && (
                                <button
                                    type="button"
                                    onClick={inSheet && cardExpandable ? () => setCardExpanded(true) : openDetailPanel}
                                    style={{ marginLeft: 4, padding: 0, border: 0, background: 'transparent', font: 'inherit', color: 'var(--theme-primary)', cursor: 'pointer', whiteSpace: 'nowrap' }}
                                    title={t('map:ui.card.seeMoreTitle')}
                                >
                                    {t('map:ui.card.seeMore')}
                                </button>
                            )}
                        </>
                    );
                })()}
            </div>
            {ratingPlaceId != null && renderRatingRow()}
            {ratingPlaceId != null && checkInCount > 0 && (
                <div style={{ marginTop: 6, fontSize: 12, color: 'var(--color-text-secondary)' }}>
                    {t('map:checkIn.count', { count: checkInCount })}
                </div>
            )}

            {moderationNote && (
                <div role="note" style={{ marginTop: 6, display: 'flex', alignItems: 'flex-start', gap: 4, fontSize: 12, lineHeight: 1.5, color: 'var(--color-text-secondary)' }}>
                    <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 16, color: 'var(--color-warning)' }}>visibility_off</span>
                    {moderationHeld && moderationReasons.length ? (
                        <span style={{ minWidth: 0 }}>
                            <span style={{ display: 'block' }}>{t('map:ui.moderation.heldOwn')}</span>
                            {moderationReasons.map((text) => <span key={text} style={{ display: 'block', color: 'var(--color-text-primary)' }}>{text}</span>)}
                            <span style={{ display: 'block' }}>{t('map:ui.moderation.recheck')}</span>
                            {moderationDiary && <span style={{ display: 'block' }}>{t('map:ui.moderation.diaryHint')}</span>}
                        </span>
                    ) : <span>{moderationNote}</span>}
                    {moderationFixable && (
                        <button type="button" onClick={() => openManagePanel?.()}
                            style={{ flexShrink: 0, marginLeft: 'auto', padding: 0, border: 0, background: 'transparent', color: 'var(--theme-primary)', fontSize: 12, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                            {t('map:ui.moderation.fix')}
                        </button>
                    )}
                </div>
            )}
            {!pickerMode && diaryCount > 0 && (
                <button
                    type="button"
                    onClick={openDiaries}
                    style={{ marginTop: 6, padding: 0, border: 0, background: 'transparent', color: 'var(--theme-primary)', fontSize: 13, cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3 }}
                >
                    {tx('map:ui.diaryCount', { diaryCount })}
                </button>
            )}
            {dinnerCount > 0 && (
                <button
                    type="button"
                    onClick={openDinners}
                    style={{ display: 'block', marginTop: 6, padding: 0, border: 0, background: 'transparent', color: 'var(--theme-primary)', fontSize: 13, cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3 }}
                >
                    {t('map:ui.dinnerCount', { count: dinnerCount })}
                </button>
            )}

            {pickerMode ? (
                <div style={{ marginTop: 10, textAlign: 'right' }}>
                    {!hideNonSearchButtons && (externalSearchAllowed || selectedPlace.isMarked !== false) && (
                        <Button
                            onClick={handlePickPlace}
                            aria-label={isPosterPicker && selectedPlaceAlreadyPicked ? t('map:ui.card.unpick') : t('map:ui.card.pick')}
                            style={{
                                ...(isPosterPicker && selectedPlaceAlreadyPicked ? { background: 'var(--color-danger)' } : {}),
                                color: isPosterPicker && selectedPlaceAlreadyPicked ? 'var(--color-on-emphasis)' : 'var(--theme-on-primary)',
                                border: 0
                            }}
                        >
                            {isPosterPicker && selectedPlaceAlreadyPicked ? t('map:ui.card.unpickShort') : t('map:ui.card.pick')}
                        </Button>
                    )}
                </div>
            ) : (
                !hideNonSearchButtons && selectedPlace.isMarked === false ? (
                    // 高德临时地点只留“创建地点”；展会地点复用这种卡片，只留“导航”
                    <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 6 }}>
                        {selectedPlace.exhibitionVenue ? (
                            <Button onClick={handleNavigate} disabled={!hasNavigationTarget} aria-label={t('map:ui.card.navigateLabel')} style={popupActionButtonStyle}>
                                <SkinIcon slot="cardActions.navigate" size={20}>
                                    <span className="material-symbols-outlined" style={popupActionIconStyle}>near_me</span>
                                </SkinIcon>
                                <span style={popupActionLabelStyle}>{t('map:ui.nav.title')}</span>
                            </Button>
                        ) : (
                            <Button onClick={openCreateFromPoi} aria-label={t('map:ui.card.create')} style={popupActionButtonStyle}>
                                <SkinIcon slot="cardActions.create" size={20}>
                                    <span className="material-symbols-outlined" style={popupActionIconStyle}>add_circle</span>
                                </SkinIcon>
                                <span style={popupActionLabelStyle}>{t('map:ui.createPlace')}</span>
                            </Button>
                        )}
                    </div>
                ) : !hideNonSearchButtons && (
                    // 导航是主按钮；收藏、评价、打卡直接可用，其余操作收进“更多”。
                    <div style={{ marginTop: 10, display: 'flex', alignItems: 'stretch', gap: 6 }}>
                        <Tooltip text={hasNavigationTarget ? t('map:ui.card.navigateTooltip') : t('map:ui.card.noCoordinates')}>
                            <Button
                                onClick={handleNavigate}
                                disabled={!hasNavigationTarget}
                                aria-label={t('map:ui.card.navigateLabel')}
                                style={{
                                    ...popupActionButtonStyle,
                                    flex: '1 1 auto', gap: 6, border: 0,
                                    background: 'var(--theme-primary)', color: pickContrastTextColor(customThemeColor),
                                    opacity: hasNavigationTarget ? 1 : 0.55
                                }}
                            >
                                <SkinIcon slot="cardActions.navigate" size={20}>
                                    <span className="material-symbols-outlined" style={popupActionIconStyle}>near_me</span>
                                </SkinIcon>
                                <span style={{ ...popupActionLabelStyle, fontSize: 15 }}>{t('map:ui.nav.title')}</span>
                            </Button>
                        </Tooltip>
                        {/* 生效描述与修改评论从“更多”打开；自由评论发布继续沿用原有开关。 */}
                        <Tooltip text={favorited ? t('map:ui.card.favoritedTooltip') : (isAuthenticated ? t('map:ui.card.favoriteTooltip') : t('map:ui.card.loginToFavorite'))}>
                            <Button
                                onClick={() => onToggleFavorite && onToggleFavorite(selectedPlace)}
                                disabled={favoriteLoading}
                                aria-label={favorited ? t('map:ui.card.unfavoriteLabel') : t('map:ui.card.favoriteLabel')}
                                aria-pressed={favorited}
                                style={{ ...popupSecondaryActionStyle, color: favorited ? 'var(--color-primary)' : popupSecondaryActionStyle.color }}
                            >
                                <SkinIcon slot={favorited ? 'cardActions.favoriteActive' : 'cardActions.favorite'} size={20}>
                                    <span className="material-symbols-outlined" style={{ ...popupActionIconStyle, fontVariationSettings: favorited ? "'FILL' 1" : undefined }}>favorite</span>
                                </SkinIcon>
                                <span style={popupActionLabelStyle}>{favorited ? t('map:ui.favorited') : t('map:ui.favorites')}</span>
                            </Button>
                        </Tooltip>
                        <Button
                            onClick={openCommentForm}
                            disabled={!commentAllowed}
                            aria-label={commentLabel}
                            style={popupSecondaryActionStyle}
                        >
                            <span className="material-symbols-outlined" aria-hidden="true" style={popupActionIconStyle}>{materialIcon('writeComment')}</span>
                            <span style={popupActionLabelStyle}>{t('map:placeComments.action')}</span>
                        </Button>
                        <Button onClick={openCheckIn} disabled={!canCheckIn} aria-label={t('map:checkIn.submit')} style={popupSecondaryActionStyle}>
                            <span className="material-symbols-outlined" aria-hidden="true" style={popupActionIconStyle}>my_location</span>
                            <span style={popupActionLabelStyle}>{t('map:checkIn.submit')}</span>
                        </Button>
                        <span ref={cardMoreRef} style={{ display: 'inline-flex' }}>
                            <Button
                                onClick={() => setCardMoreOpen((open) => !open)}
                                aria-label={t('map:ui.card.moreLabel')}
                                aria-haspopup="menu"
                                aria-expanded={cardMoreOpen}
                                style={popupActionButtonStyle}
                            >
                                <SkinIcon slot="cardActions.details" size={20}>
                                    <span className="material-symbols-outlined" style={popupActionIconStyle}>more_horiz</span>
                                </SkinIcon>
                            </Button>
                        </span>
                        <AnchoredPopover
                            open={cardMoreOpen && !!selectedPlace}
                            onClose={() => setCardMoreOpen(false)}
                            anchorRef={cardMoreRef}
                            placement="bottom-end"
                            label={t('map:ui.card.moreLabel')}
                            title={selectedPlace.name}
                            sheetOnNarrow
                            style={{ padding: 7, minWidth: 168 }}
                        >
                            {cardMoreEntries.map((entry) => (
                                <Button
                                    key={entry.id}
                                    variant="menu"
                                    full
                                    role="menuitem"
                                    onClick={() => { setCardMoreOpen(false); entry.run(); }}
                                    style={{ minHeight: 44, justifyContent: 'flex-start', gap: 10, color: 'var(--color-text-primary)' }}
                                >
                                    <SkinIcon slot={entry.slot} size={20}>
                                        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 20, color: 'var(--color-text-secondary)' }}>{entry.icon}</span>
                                    </SkinIcon>
                                    {entry.title}
                                </Button>
                            ))}
                        </AnchoredPopover>
                    </div>
                )
            )}
            {lastModifier && !pickerMode && (
                <div style={{ marginTop: 10, color: 'var(--color-text-muted)', fontSize: 12 }}>
                    {canOpenModifier ? tx('map:ui.lastModified', {
                        modifier: (
                            <>
                                <button
                                    type="button"
                                    onClick={openModifierProfile}
                                    title={t('map:ui.lastModifiedProfile', { name: lastModifier.name })}
                                    aria-label={t('map:ui.lastModifiedProfile', { name: lastModifier.name })}
                                    style={{ padding: 0, border: 0, background: 'transparent', color: 'var(--theme-primary)', font: 'inherit', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3 }}
                                >
                                    {lastModifier.name}
                                </button>
                                {` · ${lastModifier.date || '-'}`}
                            </>
                        )
                    }) : t('map:ui.lastModified', { modifier: lastModifierText(lastModifier) })}
                </div>
            )}
            {inSheet && showCardDetails && <PlaceCardDetails place={selectedPlace} backendUrl={backendUrl}
                onReport={iosApp && canReportPlace ? reportPlace : undefined} />}
        </div>
    );

    // 搜索建议与结果：placement 决定相对输入框的位置（窄屏向上展开）
    const renderSearchDropdown = (placement) => (
        <AnimatePresence>
        {showSearchResults && (
            <ScrollableView
                key="search-results"
                ref={setSearchListEl}
                className="fm-search-results"
                data-native-cluster-occluder=""
                as={motion.div}
                initial={searchDropdownPreset.initial}
                animate={searchDropdownPreset.animate}
                exit={searchDropdownPreset.exit}
                style={{
                position: 'absolute',
                overscrollBehavior: 'contain',
                transformOrigin: isNarrow ? '50% 100%' : '50% 0%',
                background: 'var(--color-bg-surface)',
                borderRadius: 'var(--radius-md)',
                boxShadow: 'var(--shadow-sm)',
                border: `1px solid ${dark ? 'var(--color-border)' : hexToRgba(customThemeColor, 0.5)}`,
                zIndex: 2002,
                display: 'flex',
                flexDirection: 'column',
                color: 'var(--color-text-primary)',
                ...placement
            }}>
                {!addMode && aiThinking && (
                    <div style={{
                        padding: '10px 12px 6px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 7,
                        color: 'var(--color-text-secondary)',
                        fontSize: 12,
                        fontWeight: 700
                    }}>
                        <span className="material-symbols-outlined" style={{
                            color: 'var(--theme-icon)',
                            fontSize: 18,
                            animation: 'yuyuko-thinking-spin 1s linear infinite'
                        }}>progress_activity</span>
                        {t('map:ui.search.loadingFun')}
                    </div>
                )}
                {!addMode && renderAiRecommendations()}
                {(() => {
                    if (addMode) {
                        return <>
                            {externalSearch.loading && <div role="status" style={{ padding: 12 }}>{t('map:ui.search.externalLoading')}</div>}
                            {renderSpSection(t('map:ui.search.amapResults'), amapResults, false, null)}
                            {externalSearch.loaded && !amapResults.length && <div role="status" style={{ padding: 12 }}>{t('map:ui.search.externalEmpty')}</div>}
                            {externalSearch.error && <div role="alert" style={{ padding: 12 }}>
                                {externalSearch.error}
                                <Button size="sm" onClick={searchUnlistedPlaces}>{t('map:ui.search.externalRetry')}</Button>
                            </div>}
                        </>;
                    }
                    if (previewLoading) {
                        return <div style={{ padding: 12, textAlign: 'center', color: 'var(--color-text-muted)', fontSize: 13 }}>{t('map:ui.search.loading')}</div>;
                    }
                    // 请求失败与“没有结果”分开：提示连接问题，原位重试（提交过的搜索重新提交，输入预览重新请求）
                    return (
                        <>
                            {siteSearchFailed && (
                                <div role="alert" style={{ padding: '12px 12px 4px', display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 10, fontSize: 13, color: 'var(--color-text-secondary)' }}>
                                    <span>{t('map:ui.search.failed')}</span>
                                    <Button type="button" variant="secondary" size="sm" onClick={retrySiteSearch} disabled={searching}>
                                        {t('map:ui.search.retry')}
                                    </Button>
                                </div>
                            )}
                            {renderSpSection(t('map:ui.search.sitePlaces'), siteResults, false, null)}
                            {renderSpSection(t('map:ui.search.amapResults'), amapResults, false, null)}
                            {noSearchResults && (
                                <div style={{ padding: 12, textAlign: 'center', color: 'var(--color-text-muted)', fontSize: 13 }}>{t('map:ui.search.noResults')}</div>
                            )}
                            {showAiSearchHint && (
                                <div style={{ padding: '10px 12px 12px', textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: 12 }}>
                                    {compactSearch ? t('map:ui.search.aiHintMobile') : t('map:ui.search.aiHint')}
                                </div>
                            )}
                            {externalSearchAllowed && <div style={{ padding: '10px 12px 12px', borderTop: '1px solid var(--color-border)' }}>
                                {externalSearch.error && <p role="alert" style={{ margin: '0 0 8px', fontSize: 13, color: 'var(--color-text-secondary)' }}>{externalSearch.error}</p>}
                                {externalSearch.loaded && !amapResults.length && <p role="status" style={{ margin: '0 0 8px', fontSize: 13, color: 'var(--color-text-muted)' }}>{t('map:ui.search.externalEmpty')}</p>}
                                <Button type="button" onClick={searchUnlistedPlaces}
                                    disabled={externalSearchDisabled}
                                    aria-busy={externalSearch.loading}
                                    style={{ width: '100%', textAlign: 'center', padding: '10px 12px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)' }}>
                                    {externalSearchLabel}
                                </Button>
                            </div>}
                        </>
                    );
                })()}
            </ScrollableView>
        )}
        </AnimatePresence>
    );

    // 结果列表最多占到页眉下方：键盘弹出时 --app-height 随 WebView 缩小
    const compactDropdownMaxHeight = (bottomPx) => `min(60vh, calc(var(--app-height, 100vh) - var(--safe-top, 0px) - ${bottomPx + 88}px))`;

    // iOS App 窄屏搜索。旧原生壳的输入框在原生层，网页渲染其上方的结果；
    // 网页控件：与原生同样的布局——工具栏位置换成输入框，输入中头像位置换成“收起键盘”。
    const renderCompactSearch = () => {
        if (nativeChrome) {
            if (chrome.searchResults) return null;
            const bottom = chrome.bottomOccupied + 8;
            return (
                <div className="fm-map-search" style={{ position: 'absolute', zIndex: 2100, left: 12, right: 12, bottom, height: 0 }}>
                    {renderSearchDropdown({ left: 0, right: 0, bottom: 0, maxHeight: compactDropdownMaxHeight(bottom) })}
                </div>
            );
        }
        if (!searchExpanded || chrome.holdWeb) return null;
        const editing = webSearchEditing;
        return (
            <div data-map-search-bar data-map-occluder="" className="fm-compact-search" style={{ position: 'absolute', zIndex: 2050, left: 12, right: 76, bottom: aboveBottomInset(4), height: 60 }}>
                {(!editing || addMode) && (
                    <button type="button" className="fm-compact-search__back fm-pressable" onClick={() => { closeCompactSearch(); if (addMode) handleToggleAddMode(); }} aria-label={addMode ? t('map:ui.cancelAdd') : t('map:ui.search.exit')}>
                        <span className="material-symbols-outlined" aria-hidden="true">{addMode ? 'close' : 'arrow_back_ios_new'}</span>
                    </button>
                )}
                <div className="fm-compact-search__field" style={{ left: editing && !addMode ? 0 : 62 }}>
                    <span className="material-symbols-outlined fm-compact-search__icon" aria-hidden="true">search</span>
                    <input
                        ref={inputRef}
                        className="fm-compact-search__input"
                        aria-label={t('map:ui.search.label')}
                        enterKeyHint="search"
                        placeholder={addSearchPlaceholder ?? t('map:ui.searchPlaceholderShort')}
                        value={searchTerm}
                        disabled={!mapReady}
                        onFocus={() => {
                            window.clearTimeout(webBlurTimerRef.current);
                            setSearchFocused(true);
                            setWebSearchEditing(true);
                            if (searchTerm.trim()) setSearchResultsVisible(true);
                            stabilizeMobileSearchViewport();
                        }}
                        onBlur={() => {
                            setSearchFocused(false);
                            window.clearTimeout(webBlurTimerRef.current);
                            webBlurTimerRef.current = window.setTimeout(() => setWebSearchEditing(false), 180);
                        }}
                        onChange={(e) => handleSearchInput(e.target.value)}
                        onKeyDown={(e) => {
                            // 输入法组字时的回车只是确认候选词
                            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                            e.preventDefault();
                            submitSearch(searchTerm);
                            blurWebSearch();
                        }}
                    />
                    {searching ? (
                        <span className="material-symbols-outlined fm-compact-search__trailing" role="status" aria-label={t('map:ui.search.searching')} style={{ animation: 'yuyuko-thinking-spin 1s linear infinite' }}>progress_activity</span>
                    ) : searchTerm ? (
                        <button
                            type="button"
                            className="fm-compact-search__trailing"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={handleClearSearchInput}
                            aria-label={t('map:ui.search.clear')}
                        >
                            <span className="material-symbols-outlined" aria-hidden="true">cancel</span>
                        </button>
                    ) : null}
                </div>
                {renderSearchDropdown({ left: 0, right: -64, bottom: 68, maxHeight: compactDropdownMaxHeight(68) })}
            </div>
        );
    };

    const companionSearching = compactSearch && searchExpanded;
    // 按布局而不是平台判断：网页和 Android 窄屏的搜索框常驻在底栏上方，小伙伴站在它上面；
    // iOS 紧凑搜索（原生控件不可用时的网页版）只有一条底栏
    let companionBottom = nativeChrome
        ? chrome.bottomOccupied + 4
        : aboveBottomInset(compactSearch ? 52 : mobileFloatingBottom + (userFilter ? 52 : 0));
    if (companionSearching) {
        // 旧原生壳只回传 72pt 工具栏。52pt 搜索输入框在其中垂直居中。
        companionBottom = nativeChrome
            ? chrome.searchFieldBottom ?? Math.max(0, chrome.bottomOccupied - 10)
            : aboveBottomInset(60);
    }

    return (
        <div className="fm-map-root" style={{ width: "100%", height: "100%", position: "relative", overflow: "hidden" }}>
            {/* iOS App 中底图延伸到状态栏下方（见 overlay.css .fm-map-canvas），其余界面仍在安全区内 */}
            <div ref={containerRef} id="map" className="fm-map-canvas" style={{ width: "100%", height: "100%", position: "relative" }}></div>
            {/* 状态栏区域登记为遮挡：地图居中、聚合展开时避开它（网页中高度为 0，不生效） */}
            <div className="fm-statusbar-occluder" data-map-occluder="" aria-hidden="true" />
            {/* iPad 横屏的面板占住左侧一列：地图居中、调整视野时按剩下的宽度算（列表、工具栏同列，见 getMapSafeInsets） */}
            {columnCovered && <span data-map-occluder="" data-side="left" aria-hidden="true" style={{ position: 'absolute', top: 0, height: 1,
                left: tablet.toolbar.left, width: tablet.toolbar.right - tablet.toolbar.left, pointerEvents: 'none' }} />}
            {/* 小伙伴按手机底栏走位（companion.css 也只在窄屏显示）：iPad 的工具栏不满宽，不渲染 */}
            {layout.narrow && !chrome.tablet && mapReady && !chrome.connecting && (!nativeChrome || chrome.showing)
                && props.companion && !pickerMode && !selectedPlace && !addMode && !openSheetId && !mobileMoreOpen && !nativeOverlayActive && (
                // 游走、发呆、爬右侧按钮（网页按钮标了 data-companion-perch）、睡觉等见 companion/companionDirector.js；
                // 上拉更多功能或显示搜索结果时飞起，收起时落回
                <CompanionRoam backendUrl={backendUrl} token={token} companion={props.companion}
                    onOpen={props.onOpenCompanion}
                    bottom={companionBottom}
                    drawer={chrome.drawerMotion}
                    searching={companionSearching}
                    perch={chrome.searchResults ? null : searchListEl}
                    perchTop={nativeSearchResults ? chrome.searchResultsTop : null}
                    column={companionSearching ? null : nativeChrome ? chrome.floatingRect : undefined} />
            )}

            {addMode && !pickerMode && <Notice title={t('map:ui.addPlaceHint')} tone="warning"
                style={isNarrow ? noticeBesideButtons(buttonsRect) : { top: 64, width: 'min(560px, calc(100% - 140px))' }} />}
            {pickerMode && (
                <Notice title={pickerTitle || (isPosterPicker ? t('map:ui.picker.posterTitle', { count: normalizedPickedPlaces.length }) : t('map:ui.picker.dinnerTitle'))} tone="warning"
                    style={isNarrow ? undefined : { top: 64, width: 'min(560px, calc(100% - 140px))' }}>
                    {canPickPoint && (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
                            <span>{t('map:ui.picker.hint')}</span>
                            <Button size="sm" onClick={pickCenterPoint} disabled={!mapReady}>{t('map:ui.picker.useCenter')}</Button>
                        </div>
                    )}
                </Notice>
            )}
            {canPickPoint && (
                <span data-native-cluster-occluder="" aria-hidden="true" style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -100%)', zIndex: 1500, pointerEvents: 'none', fontSize: 32, lineHeight: 1, filter: 'drop-shadow(0 2px 3px rgba(0,0,0,.35))' }}>📍</span>
            )}

            {compactSearch && renderCompactSearch()}

            {!compactSearch && <div ref={searchBarRef} data-map-search-bar data-native-cluster-occluder="" data-tour="search" className="fm-map-search" style={(() => {
                const base = { position: "absolute", zIndex: isNarrow ? 2100 : 2000 };
                if (isNarrow) {
                    return {
                        ...base,
                        left: 12,
                        right: 12,
                        bottom: aboveBottomInset(pickerMode ? 12 : 78),
                        display: 'block'
                    };
                }
                return { ...base, top: 10, left: '50%', transform: 'translateX(-50%)' };
            })()}>
                <div style={{
                    position: 'relative', height: 44, zIndex: 2001,
                    width: isNarrow ? '100%' : 'min(472px, calc(100vw - 104px))'
                }}>
                    <input
                        ref={inputRef}
                        className="fm-map-search__input"
                        aria-label={t('map:ui.search.label')}
                        enterKeyHint="search"
                        placeholder={addSearchPlaceholder ?? t('map:ui.searchPlaceholder')}
                        value={searchTerm}
                        onFocus={() => { setSearchFocused(true); stabilizeMobileSearchViewport(); }}
                        onBlur={() => setSearchFocused(false)}
                        onChange={(e) => handleSearchInput(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                submitSearch(searchTerm);
                            }
                        }}
                        disabled={!mapReady}
                        style={{
                            position: 'absolute',
                            left: 12,
                            top: 0,
                            height: 44,
                            right: isNarrow ? 56 : 108,
                            boxSizing: 'border-box',
                            padding: '6px 34px 6px 12px',
                            borderRadius: 'var(--radius-full)',
                            // 底栏展开后的搜索框：边框与底纹默认延续底栏的皮肤（见 skins/slots.js）。
                            // 平时中性边框（浮在地图上，只留一层投影）；聚焦时主题色边框加一圈淡色描边
                            border: `1px solid ${searchFocused ? customThemeColor : 'var(--skin-search-border-color, var(--color-border))'}`,
                            backgroundColor: 'var(--skin-search-bg, var(--color-bg-overlay))',
                            backgroundImage: 'var(--skin-search-texture, none)',
                            backgroundSize: 'var(--skin-search-texture-size, auto)',
                            color: 'var(--color-text-primary)',
                            outline: 'none',
                            boxShadow: searchFocused
                                ? `0 0 0 3px ${hexToRgba(customThemeColor, 0.25)}, 0 2px 10px rgba(0, 0, 0, 0.12)`
                                : '0 2px 10px rgba(0, 0, 0, 0.12)',
                            transition: 'border-color 0.15s ease, box-shadow 0.15s ease',
                            zIndex: 2002
                        }}
                    />

                    {searchTerm && (
                        <Button
                            onClick={handleClearSearchInput}
                            title={t('map:ui.search.clear')}
                            disabled={!mapReady}
                            style={{
                                position: 'absolute',
                                right: isNarrow ? 64 : 116,
                                top: '50%',
                                transform: 'translateY(-50%)',
                                width: 20,
                                height: 20,
                                borderRadius: '50%',
                                border: 'none',
                                padding: 0,
                                minWidth: 20,
                                fontSize: 18,
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                background: 'transparent',
                                color: 'var(--color-text-secondary)',
                                cursor: !mapReady ? 'not-allowed' : 'pointer',
                                opacity: !mapReady ? 0.55 : 1,
                                zIndex: 2003
                            }}
                        >
                            ×
                        </Button>
                    )}

                    {renderSearchDropdown({ ...(isNarrow ? { bottom: 48 } : { top: 48 }), left: 0, width: isNarrow ? '100%' : 'calc(100% - 52px)', maxHeight: '60vh' })}

                    <div style={{ position: 'absolute', right: isNarrow ? 0 : 52, top: 0 }}>
                        <Tooltip text={searchButtonLabel} placement="top">
                            <Button
                                onClick={handleSearchButtonClick}
                                className="fm-map-search__submit"
                                disabled={!mapReady || !searchTerm.trim()}
                                aria-label={searchButtonLabel}
                                style={{
                                    width: 44,
                                    height: 44,
                                    padding: 0,
                                    borderRadius: '50%',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    background: customThemeColor,
                                    color: searchButtonIconColor,
                                    border: 'none',
                                    boxShadow: 'var(--shadow-sm)',
                                    transition: 'background 180ms ease, transform 220ms ease',
                                    cursor: (!mapReady || authPending) ? 'not-allowed' : 'pointer',
                                    opacity: (!mapReady || authPending) ? 0.6 : 1
                                }}
                            >
                                {searching ? (
                                    <span className="material-symbols-outlined" style={{ display: 'inline-block', fontSize: 32 }}>progress_activity</span>
                                ) : hasSubmittedSearch ? (
                                    <span className="material-symbols-outlined" style={{ display: 'inline-block', fontSize: 32 }}>
                                        {searchResultsVisible ? 'expand_less' : 'expand_more'}
                                    </span>
                                ) : (
                                    <span className="material-symbols-outlined" style={{ display: 'inline-block', fontSize: 32 }}>search</span>
                                )}
                            </Button>
                        </Tooltip>
                    </div>
                    {!isNarrow && !pickerMode && !hideNonSearchButtons && <div className="fm-map-search__filter" style={{ position: 'absolute', right: 0, top: 0 }}>{filterButton(28)}</div>}
                </div>
            </div>}

            <AlongRoutePanel
                open={alongRouteOpen}
                onClose={closeAlongRoute}
                mapRef={mapRef}
                backendUrl={backendUrl}
                customThemeColor={customThemeColor}
                customThemeSecondary={customThemeSecondary}
                isNarrow={layout.narrow}
                placement={desktopHeaderMenu === 'more' ? 'right' : 'left'}
                mapReady={mapReady}
                onResults={onAlongRouteResults}
                onSelectPlace={onSelectAlongRoutePlace}
            />

            {!pickerMode && <ExhibitionPanel
                open={exhibitionOpen && !nativeChrome}
                exhibition={exhibition}
                backendUrl={backendUrl}
                onClose={() => onCloseExhibition?.()}
                onRandomNearby={openExhibitionRandom}
                onShowVenue={showExhibitionVenue}
            />}

            {!pickerMode && <RandomFoodPanel
                open={randomFoodOpen && !nativeChrome && !chrome.holdWeb}
                origin={randomFoodOrigin}
                session={randomFood}
                centerOptions={randomCenterOptions}
                onPickCenter={pickRandomCenter}
                feedback={feedback}
                mapRef={mapRef} backendUrl={backendUrl} isNarrow={layout.narrow}
                token={isAuthenticated ? token : null}
                placement={desktopHeaderMenu === 'more' ? 'left' : 'right'}
                onClose={() => setRandomFoodOpen(false)} onSelectPlace={onSelectRandomPlace}
            />}

            {chromeOwner && <MapOnboarding
                open={onboardingOpen}
                session={onboardingSession}
                steps={onboardingSteps}
                accent={customThemeColor}
                onAccent={pickContrastTextColor(customThemeColor)}
                onClose={closeOnboarding}
                keepNative={onboardingVariant === 'native'}
                nativeTour={chrome.tour}
                onStepChange={setOnboardingStep}
            />}

            {!hideNonSearchButtons && isNarrow && !pickerMode && !webChromeHidden && !(compactSearch && searchExpanded) && (
                <div data-native-cluster-occluder="" data-companion-perch="" style={{ position: 'absolute', right: 12, bottom: aboveBottomInset(mobileFloatingBottom + 52), zIndex: 2000, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {listToggleButton(26)}
                    {filterButton(26)}
                </div>
            )}

            {!hideNonSearchButtons && isNarrow && !pickerMode && !webChromeHidden && !(compactSearch && searchExpanded) && (
                <div data-native-cluster-occluder="" data-companion-perch="" style={{ position: 'absolute', right: 12, bottom: aboveBottomInset(mobileFloatingBottom), zIndex: 2000 }}>
                    <Tooltip text={locateCopy.tip} placement="top">
                        <div style={{ display: 'inline-block' }}>
                            <Button
                                data-tour="locate"
                                data-locate-state={locateView}
                                onClick={onLocateButton}
                                disabled={!mapReady}
                                aria-label={locateCopy.label}
                                aria-pressed={locateView === 'following' || locateView === 'free'}
                                style={{
                                    width: 44,
                                    height: 44,
                                    padding: 0,
                                    borderRadius: '50%',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    background: locateButtonColors.background,
                                    color: locateButtonColors.color,
                                    border: 'none',
                                    boxShadow: locateButtonColors.ring ? `${locateRing}, var(--shadow-sm)` : 'var(--shadow-sm)',
                                    opacity: !mapReady ? 0.65 : 1
                                }}
                            >
                                <SkinIcon slot="toolbar.icons.locate" size={26}>
                                    <span className="material-symbols-outlined" style={{ fontSize: 24, fontVariationSettings: locateView === 'following' ? "'FILL' 1" : undefined }}>
                                        {materialIcon(locateIconName)}
                                    </span>
                                </SkinIcon>
                            </Button>
                        </div>
                    </Tooltip>
                </div>
            )}

            {/* 按住民筛选的筛选条：窄屏在定位按钮左侧同一行（地点卡片、列表打开时让位），宽屏在底部居中。点按打开 / 收起列表，× 退出筛选 */}
            {userFilter && !pickerMode && !addingPos && !(isNarrow && (selectedPlace || userPlacesOpen)) && !columnPanelOpen && !(compactSearch && searchExpanded) && (
                <div
                    className="fm-glass"
                    data-map-occluder=""
                    style={{
                        position: 'absolute', zIndex: 2000, height: 44, boxSizing: 'border-box',
                        display: 'flex', alignItems: 'center', gap: 2, padding: '0 4px 0 6px',
                        borderRadius: 'var(--radius-full)', background: 'var(--color-bg-surface)', color: 'var(--color-text-primary)',
                        border: '1px solid var(--color-border)', boxShadow: 'var(--shadow-surface)',
                        ...(nativeChrome
                            ? { left: tablet?.toolbar.left ?? 12, right: tablet ? undefined : 76,
                                width: tablet ? tablet.toolbar.right - tablet.toolbar.left : undefined, bottom: chrome.bottomOccupied + 17 }
                            : isNarrow
                                ? { left: 12, right: 68, bottom: aboveBottomInset(mobileFloatingBottom) }
                                : { left: '50%', bottom: 44, transform: 'translateX(-50%)', maxWidth: 'min(480px, calc(100% - 140px))' })
                    }}
                >
                    <button
                        type="button"
                        className="fm-pressable"
                        onClick={() => setUserPlacesOpen((open) => !open)}
                        aria-haspopup="dialog"
                        aria-expanded={userPlacesOpen}
                        title={t('map:userPlaces.chipOpen')}
                        style={{ flex: 1, minWidth: 0, height: 40, display: 'flex', alignItems: 'center', gap: 6, padding: '0 8px', border: 0, background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 15, cursor: 'pointer', textAlign: 'left' }}
                    >
                        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 20, color: 'var(--theme-primary)' }}>
                            {userFilter.status === 'loading' ? 'progress_activity' : 'person_pin_circle'}
                        </span>
                        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{userPlacesChipText(userFilter)}</span>
                        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 20, marginLeft: 'auto', color: 'var(--color-text-muted)' }}>list</span>
                    </button>
                    <button
                        type="button"
                        className="fm-pressable"
                        onClick={() => runUserPlacesRow('exit')}
                        aria-label={t('map:userPlaces.exit')}
                        title={t('map:userPlaces.exit')}
                        style={{ flexShrink: 0, width: 36, height: 36, padding: 0, border: 0, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'var(--color-bg-overlay)', color: 'var(--color-text-secondary)', cursor: 'pointer' }}
                    >
                        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 20 }}>close</span>
                    </button>
                </div>
            )}

            {!hideNonSearchButtons && pickerMode && !iosApp && (
                <div data-native-cluster-occluder="" ref={dinnerBtnRef} style={{ position: "absolute", left: 16, bottom: isNarrow ? 68 : 12, zIndex: 2000 }}>
                    <Tooltip text={isPosterPicker ? t('map:ui.picker.backToPoster') : pickerContext === 'manage' ? t('map:manage.backToEdit') : pickerContext === 'journey' ? t('map:ui.picker.backToDiary') : pickerContext === 'exhibition' ? t('map:ui.picker.backToExhibition') : pickerContext === 'venue' ? t('map:ui.picker.backToVenues') : pickerContext === 'listCenter' ? t('places:list.center.backToList') : t('map:ui.picker.backToDinner')} placement="top">
                        <div style={{ display: "inline-block" }}>
                            <Button
                                onClick={onPickerClose}
                                aria-label={t('common:action.back')}
                                style={{
                                    width: 64,
                                    height: 64,
                                    padding: 0,
                                    borderRadius: '50%',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    background: customThemeColor,
                                    color: 'var(--theme-on-primary)',
                                    border: 'none',
                                    boxShadow: 'var(--shadow-sm)',
                                    transition: 'background 180ms ease, transform 220ms ease',
                                    cursor: 'pointer'
                                }}
                            >
                                <span className="material-symbols-outlined" style={{ display: 'inline-block', fontSize: 32 }}>
                                    arrow_back
                                </span>
                            </Button>
                        </div>
                    </Tooltip>
                </div>
            )}

            {!hideNonSearchButtons && (!isNarrow || pickerMode) && (
                <div data-native-cluster-occluder="" style={{
                    position: "absolute",
                    ...(desktopHeaderMenu === 'more' ? { left: 8 } : { right: 8 }),
                    top: canPickPoint && isNarrow ? 128 : 72,
                    zIndex: 2000
                }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-end" }}>
                        {!pickerMode && (
                            <div style={{ display: "inline-block" }}>
                                <Tooltip text={addPlaceTipText}>
                                    <div style={{ display: "inline-block" }}>
                                        <Button
                                            data-tour="add"
                                            onClick={handleToggleAddMode}
                                            disabled={!mapReady || authPending}
                                            aria-label={addPlaceTipText}
                                            aria-pressed={addMode}
                                            style={{
                                                width: 44,
                                                height: 44,
                                                padding: 0,
                                                borderRadius: '50%',
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                justifyContent: 'center',
                                                background: addMode ? 'var(--color-danger)' : customThemeColor,
                                                color: addMode ? 'var(--color-on-emphasis)' : mapControlIconColor,
                                                border: 'none',
                                                boxShadow: addMode ? '0 4px 12px rgba(217,83,79,0.22)' : '0 4px 12px var(--color-glow)',
                                                transition: 'background 180ms ease, transform 220ms ease',
                                                cursor: (!mapReady || authPending) ? 'not-allowed' : 'pointer',
                                                opacity: (!mapReady || authPending) ? 0.6 : 1
                                            }}
                                        >
                                            <span className="material-symbols-outlined" style={{ display: 'inline-block', fontSize: 28 }}>{addMode ? 'close' : 'add_location_alt'}</span>
                                        </Button>
                                    </div>
                                </Tooltip>
                            </div>
                        )}

                        <Tooltip text={authPending ? t('map:ui.authPending') : t('map:ui.openDiary')}>
                            <div style={{ display: "inline-block" }}>
                                <Button
                                    data-tour="journey"
                                    onClick={props.onOpenJourney}
                                    disabled={authPending}
                                    aria-label={t('map:ui.openDiary')}
                                    style={{
                                        width: 44,
                                        height: 44,
                                        padding: 0,
                                        borderRadius: '50%',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        background: customThemeColor,
                                        color: mapControlIconColor,
                                        border: 'none',
                                        transition: 'background 180ms ease, transform 220ms ease',
                                        cursor: authPending ? 'not-allowed' : 'pointer',
                                        opacity: authPending ? 0.6 : 1
                                    }}
                                >
                                    <SkinIcon slot="toolbar.icons.journey" size={24}>
                                        <span className="material-symbols-outlined" style={{ fontSize: 28 }}>book_2</span>
                                    </SkinIcon>
                                </Button>
                            </div>
                        </Tooltip>

                        {isPosterPicker && (
                            <Tooltip text={pickedPageOpen ? t('map:ui.closePicked') : t('map:ui.viewPickedCount', { count: normalizedPickedPlaces.length })}>
                                <div style={{ display: "inline-block" }}>
                                    <Button
                                        onClick={() => {
                                            setPickedPageOpen((open) => !open);
                                        }}
                                        disabled={!mapReady}
                                        aria-label={pickedPageOpen ? t('map:ui.closePicked') : t('map:ui.viewPicked')}
                                        style={{
                                            width: 44,
                                            height: 44,
                                            padding: 0,
                                            borderRadius: '50%',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            position: 'relative',
                                            background: pickedPageOpen ? 'var(--color-primary-active)' : customThemeColor,
                                            color: pickedPageOpen ? 'var(--color-on-emphasis)' : 'var(--theme-on-primary)',
                                            border: 'none',
                                            transition: 'background 180ms ease, transform 220ms ease',
                                            cursor: !mapReady ? 'not-allowed' : 'pointer',
                                            opacity: !mapReady ? 0.6 : 1
                                        }}
                                    >
                                        <span className="material-symbols-outlined" style={{ display: 'inline-block', fontSize: 28 }}>format_list_numbered</span>
                                        <span style={{
                                            position: 'absolute',
                                            right: -3,
                                            top: -3,
                                            minWidth: 18,
                                            height: 18,
                                            padding: '0 4px',
                                            borderRadius: 'var(--radius-full)',
                                            boxSizing: 'border-box',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            background: 'var(--color-bg-surface)',
                                            color: customThemeColor,
                                            border: `1px solid ${customThemeColor}`,
                                            fontSize: 11,
                                            fontWeight: 700
                                        }}>
                                            {normalizedPickedPlaces.length}
                                        </span>
                                    </Button>
                                </div>
                            </Tooltip>
                        )}

                        {!pickerMode && (
                            <Tooltip text={locateCopy.tip}>
                                <div style={{ display: "inline-block" }}>
                                    <Button
                                        data-tour="locate"
                                        data-locate-state={locateView}
                                        onClick={onLocateButton}
                                        disabled={!mapReady}
                                        aria-label={locateCopy.label}
                                        aria-pressed={locateView === 'following' || locateView === 'free'}
                                        style={{
                                            width: 44,
                                            height: 44,
                                            padding: 0,
                                            borderRadius: '50%',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            background: locateButtonColors.background,
                                            color: locateButtonColors.color,
                                            border: 'none',
                                            boxShadow: locateButtonColors.ring ? locateRing : undefined,
                                            transition: 'background 180ms ease, box-shadow 180ms ease, transform 220ms ease',
                                            cursor: !mapReady ? 'not-allowed' : 'pointer',
                                            opacity: !mapReady ? 0.6 : 1
                                        }}
                                    >
                                        <SkinIcon slot="toolbar.icons.locate" size={28}>
                                            <span className="material-symbols-outlined" style={{ display: 'inline-block', fontSize: 28, fontVariationSettings: locateView === 'following' ? "'FILL' 1" : undefined }}>
                                                {materialIcon(locateIconName)}
                                            </span>
                                        </SkinIcon>
                                    </Button>
                                </div>
                            </Tooltip>
                        )}

                        {!pickerMode && listToggleButton(28)}
                    </div>
                </div>
            )}

            {!hideNonSearchButtons && isNarrow && !pickerMode && (
                <>
                    <ResponsivePanel
                        open={mobileMoreOpen && !nativeChrome}
                        onClose={() => setMobileMoreOpen(false)}
                        title={t('map:ui.moreFeatures')}
                        kind="more-menu"
                        mobile="sheet"
                        desktop="center"
                        surfaceClassName="fm-skin-panel"
                    >
                        <div role="menu" aria-label={t('map:ui.moreFeatures')} className="fm-menu" style={{ display: 'flex', flexDirection: 'column', padding: '4px 0' }}>
                            {/* 皮肤提供“更多功能”图标时显示在文字前；默认没有图标 */}
                            {iosApp && <Button variant="menu" full role="menuitem" style={{ minHeight: 48 }} disabled={!mapReady} onClick={() => runMobileMoreAction(openAlongRoute)}>
                                <SkinIcon slot="expanded.panel.icons.alongRoute" size={22} style={panelIconStyle} />
                                {t('map:ui.alongRoute')}
                            </Button>}
                            <Button variant="menu" full role="menuitem" style={{ minHeight: 48 }} disabled={!mapReady} onClick={() => runMobileMoreAction(openRandomFood)}>
                                <SkinIcon slot="expanded.panel.icons.random" size={22} style={panelIconStyle} />
                                {t('map:ui.randomFood')}
                            </Button>
                            {onOpenDinners && (
                                <Button variant="menu" full role="menuitem" style={{ minHeight: 48 }} onClick={() => runMobileMoreAction(onOpenDinners)}>
                                    <SkinIcon slot="expanded.panel.icons.dinners" size={22} style={panelIconStyle} />
                                    {t('map:ui.dinners')}
                                </Button>
                            )}
                            {isAuthenticated && !iosApp && (
                                <Button variant="menu" full role="menuitem" style={{ minHeight: 48 }} onClick={() => runMobileMoreAction(onOpenPosterExport)}>
                                    <SkinIcon slot="expanded.panel.icons.poster" size={22} style={panelIconStyle} />
                                    {t('map:ui.posterExport')}
                                </Button>
                            )}
                            {isAdmin && (
                                <Button variant="menu" full role="menuitem" style={{ minHeight: 48 }} onClick={() => runMobileMoreAction(onOpenAdmin)}>
                                    <SkinIcon slot="expanded.panel.icons.admin" size={22} style={panelIconStyle} />
                                    {t('map:ui.admin')}
                                    {adminAttention > 0 && <span aria-hidden="true" className="fm-red-dot" style={{ marginLeft: 'auto' }} />}
                                </Button>
                            )}
                            <Button variant="menu" full role="menuitem" style={{ minHeight: 48 }} onClick={openOnboarding}>
                                <SkinIcon slot="expanded.panel.icons.guide" size={22} style={panelIconStyle} />
                                {t('map:onboarding.menuEntry')}
                            </Button>
                            {onOpenFeedback && (
                                <Button variant="menu" full role="menuitem" style={{ minHeight: 48 }} onClick={() => runMobileMoreAction(onOpenFeedback)}>
                                    <SkinIcon slot="expanded.panel.icons.feedback" size={22} style={panelIconStyle} />
                                    {t('feedback:menuEntry')}
                                </Button>
                            )}
                            <Button variant="menu" full role="menuitem" style={{ minHeight: 48 }} onClick={() => runMobileMoreAction(chooseLanguage)}>
                                {t('common:language.menuEntry')}
                            </Button>
                            <div style={{ marginTop: 4, padding: '10px', borderTop: '1px solid var(--color-border)', color: 'var(--color-text-secondary)', fontSize: 12 }}>
                                <div>{tx('map:ui.versionFooter', { version: APP_VERSION })}</div>
                                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 5, marginTop: 6 }}>
                                    <LegalLinks linkStyle={{ color: 'inherit' }} onOpen={() => setMobileMoreOpen(false)} />
                                    {ICP_BEIAN && (
                                        <a
                                            href={ICP_BEIAN.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            onClick={() => setMobileMoreOpen(false)}
                                            style={{ color: 'inherit', textDecoration: 'none' }}
                                        >
                                            {ICP_BEIAN.text}
                                        </a>
                                    )}
                                    {GONGAN_BEIAN && (
                                        <a
                                            href={GONGAN_BEIAN.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            onClick={() => setMobileMoreOpen(false)}
                                            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'inherit', textDecoration: 'none' }}
                                        >
                                            <img src="/ghs.png" alt="" aria-hidden="true" style={{ width: 14, height: 14, objectFit: 'contain' }} />
                                            {GONGAN_BEIAN.text}
                                        </a>
                                    )}
                                </div>
                            </div>
                        </div>
                    </ResponsivePanel>

                    {!webChromeHidden && !(compactSearch && searchExpanded) && <nav
                        className="fm-map-toolbar"
                        aria-label={t('map:ui.mainActions')}
                        data-hide-when-keyboard=""
                        data-map-occluder=""
                        style={{
                            position: 'absolute',
                            left: 0,
                            right: 0,
                            bottom: 0,
                            zIndex: 2050,
                            minHeight: 66,
                            padding: '4px 6px calc(4px + var(--safe-bottom, env(safe-area-inset-bottom, 0px)))',
                            boxSizing: 'border-box',
                            display: 'flex',
                            alignItems: 'stretch',
                            gap: 2,
                            // 皮肤可换底板、浅底纹与上边框；App 内的液态玻璃由 overlay.css 固定（iOS 不叠底纹）
                            backgroundColor: 'var(--skin-toolbar-bg, color-mix(in srgb, var(--color-bg-surface) 94%, transparent))',
                            backgroundImage: 'var(--skin-toolbar-texture, none)',
                            backgroundSize: 'var(--skin-toolbar-texture-size, auto)',
                            borderTop: '1px solid var(--skin-toolbar-border-color, var(--color-border))',
                            boxShadow: '0 -6px 20px rgba(18, 16, 22, 0.10)',
                            backdropFilter: 'blur(12px)'
                        }}
                    >
                        <SkinOrnaments prefix="toolbar" />
                        <Button data-tour="more" onClick={toggleMobileMore} aria-pressed={mobileMoreOpen} style={{ ...mobileNavButtonStyle, color: mobileMoreOpen ? toolbarSelectedColor : mobileNavButtonStyle.color }}>
                            <span style={{ position: 'relative', display: 'inline-flex' }}>
                                <SkinIcon slot="toolbar.icons.more" size={24}>
                                    <span className="material-symbols-outlined" style={{ fontSize: 24 }}>more_horiz</span>
                                </SkinIcon>
                                {adminAttention > 0 && <span aria-hidden="true" className="fm-red-dot fm-red-dot--corner" />}
                            </span>
                            <span>{t('common:action.more')}</span>
                        </Button>
                        <Button data-tour="journey" onClick={() => runMobileMoreAction(props.onOpenJourney)} disabled={authPending} aria-label={t('map:ui.openDiary')} style={mobileNavButtonStyle}>
                            <SkinIcon slot="toolbar.icons.journey" size={24}>
                                <span className="material-symbols-outlined" style={{ fontSize: 24 }}>book_2</span>
                            </SkinIcon>
                            <span>{t('map:ui.diary')}</span>
                        </Button>
                        <Button
                            data-tour="add"
                            onClick={() => {
                                handleToggleAddMode();
                                setMobileMoreOpen(false);
                            }}
                            disabled={!mapReady || authPending}
                            aria-pressed={addMode}
                            style={{ ...mobileNavButtonStyle, color: addMode ? 'var(--color-danger)' : customThemeColor }}
                        >
                            <SkinIcon slot={addMode ? 'toolbar.icons.addCancel' : 'toolbar.icons.add'} size={25}>
                                <span className="material-symbols-outlined" style={{ fontSize: 24 }}>{addMode ? 'close' : 'add_location_alt'}</span>
                            </SkinIcon>
                            <span>{addMode ? t('map:ui.cancelAdd') : t('map:ui.add')}</span>
                        </Button>
                        {iosApp ? <Button
                            data-tour="search"
                            onClick={() => handleChromeAction('search')}
                            disabled={!mapReady}
                            aria-pressed={searchFocused}
                            style={{ ...mobileNavButtonStyle, color: searchFocused ? toolbarSelectedColor : mobileNavButtonStyle.color }}
                        >
                            <SkinIcon slot="toolbar.icons.search" size={24}>
                                <span className="material-symbols-outlined" style={{ fontSize: 24 }}>search</span>
                            </SkinIcon>
                            <span>{t('common:action.search')}</span>
                        </Button> : <Button
                            data-tour="alongRoute"
                            onClick={() => alongRouteOpen ? setAlongRouteOpen(false) : openAlongRoute()}
                            disabled={!mapReady}
                            aria-pressed={alongRouteOpen}
                            aria-label={alongRouteOpen ? t('map:ui.alongRouteClose') : t('map:ui.alongRouteOpen')}
                            style={{ ...mobileNavButtonStyle, color: alongRouteOpen ? toolbarSelectedColor : mobileNavButtonStyle.color }}
                        >
                            <SkinIcon slot="toolbar.icons.alongRoute" size={24}>
                                <span className="material-symbols-outlined" style={{ fontSize: 24 }}>route</span>
                            </SkinIcon>
                            <span>{t('map:ui.alongRoute')}</span>
                        </Button>}
                        {!iosApp && <Button
                            data-tour="account"
                            onClick={openMobileProfile}
                            aria-label={isAuthenticated ? t('map:ui.myProfile') : t('map:ui.openLoginEntry')}
                            style={mobileNavButtonStyle}
                        >
                            {isAuthenticated && accountUser ? (
                                <span style={{ position: 'relative', display: 'inline-flex' }}>
                                    <SkinAvatarFrame size={25}>
                                        <img
                                            src={accountAvatarSrc}
                                            alt={accountUser.username || t('map:ui.avatarAlt')}
                                            style={{ width: 25, height: 25, borderRadius: '50%', objectFit: 'cover', border: `1px solid ${customThemeColor}` }}
                                        />
                                    </SkinAvatarFrame>
                                    {rejectedCount > 0 && <span aria-hidden="true" className="fm-red-dot fm-red-dot--corner" />}
                                </span>
                            ) : isAuthenticated ? (
                                <span className="material-symbols-outlined" style={{ fontSize: 24 }}>person</span>
                            ) : (
                                <SkinIcon slot="toolbar.icons.login" size={24}>
                                    <span className="material-symbols-outlined" style={{ fontSize: 24 }}>login</span>
                                </SkinIcon>
                            )}
                            <span style={{ maxWidth: '64px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {isAuthenticated ? (accountUser?.username || t('map:ui.resident')) : t('map:ui.login')}
                            </span>
                        </Button>}
                    </nav>}
                    {iosApp && !webChromeHidden && compactSearch && searchExpanded && webSearchEditing && <button
                        type="button"
                        className="fm-map-account fm-map-account--close fm-pressable"
                        data-map-occluder=""
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={dismissWebSearchKeyboard}
                        aria-label={t('map:ui.dismissKeyboard')}
                    >
                        <span className="material-symbols-outlined" aria-hidden="true">close</span>
                    </button>}
                    {iosApp && !webChromeHidden && !(compactSearch && searchExpanded && webSearchEditing) && <button
                        type="button"
                        className="fm-map-account fm-pressable"
                        data-map-occluder=""
                        data-hide-when-keyboard=""
                        data-tour="account"
                        onClick={openMobileProfile}
                        aria-label={isAuthenticated ? t('map:ui.myProfile') : t('map:ui.login')}
                    >
                        <SkinAvatarFrame>
                            <img
                                src={accountAvatarSrc}
                                alt=""
                                onError={(event) => { event.currentTarget.onerror = null; event.currentTarget.src = defaultAvatar; }}
                            />
                        </SkinAvatarFrame>
                        {rejectedCount > 0 && <span aria-hidden="true" className="fm-red-dot fm-red-dot--corner" />}
                    </button>}
                </>
            )}

            {!isNarrow && !pickerMode && (ICP_BEIAN || GONGAN_BEIAN) && (
                <div
                    data-native-cluster-occluder=""
                    style={{
                        position: 'absolute',
                        left: '50%',
                        bottom: 8,
                        zIndex: 1800,
                        transform: 'translateX(-50%)',
                        padding: '4px 9px',
                        border: '1px solid color-mix(in srgb, var(--color-border) 82%, transparent)',
                        borderRadius: 'var(--radius-full)',
                        background: 'color-mix(in srgb, var(--color-bg-surface) 82%, transparent)',
                        boxShadow: 'var(--shadow-sm)',
                        backdropFilter: 'blur(8px)',
                        color: 'var(--color-text-secondary)',
                        fontSize: 12,
                        lineHeight: 1.4,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        whiteSpace: 'nowrap'
                    }}
                >
                    {ICP_BEIAN && (
                        <a
                            href={ICP_BEIAN.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: 'inherit', textDecoration: 'none' }}
                        >
                            {ICP_BEIAN.text}
                        </a>
                    )}
                    {ICP_BEIAN && GONGAN_BEIAN && <span aria-hidden="true" style={{ opacity: 0.55 }}>·</span>}
                    {GONGAN_BEIAN && (
                        <a
                            href={GONGAN_BEIAN.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'inherit', textDecoration: 'none' }}
                        >
                            <img src="/ghs.png" alt="" aria-hidden="true" style={{ width: 14, height: 14, objectFit: 'contain' }} />
                            {GONGAN_BEIAN.text}
                        </a>
                    )}
                </div>
            )}

            {/* 地点卡片：宽屏由地图覆盖物承载、与图标同帧定位；窄屏固定为底部紧凑面板，不再假装跟随地理点。
                iOS 原生底图上没有网页覆盖物可挂，同样用底部面板（通常由原生卡片接管） */}
            {isNarrow || mapRef?.current?.isNativeMap ? (
                <ResponsivePanel
                    open={!!selectedPlace && !nativeChrome}
                    onClose={closePopup}
                    modal={false}
                    backdrop={false}
                    mobile="sheet"
                    desktop="center"
                    plain
                    showClose={false}
                    kind="place-card"
                    label={selectedPlace ? t('map:ui.placeIntroNamed', { name: selectedPlace.name }) : t('map:ui.placeIntro')}
                    maxHeight={showCardDetails ? 'calc(100% - 24px)' : 'min(62%, 520px)'}
                    expanded={showCardDetails}
                    onExpandedChange={cardExpandable ? setCardExpanded : undefined}
                    surfaceClassName="fm-skin-card"
                >
                    {selectedPlace && renderPlaceCard(true)}
                </ResponsivePanel>
            ) : (
                <MapAnchoredCard
                    show={!!selectedPlace && !!mapRef?.current}
                    cardKey={selectedPlace ? (placeKey(selectedPlace) || 'place') : 'none'}
                    map={mapRef?.current}
                    coordinate={selectedPlace ? [Number(selectedPlace.longitude), Number(selectedPlace.latitude)] : null}
                    onClose={closePopup}
                    onAutoPan={onProgrammaticMapMove}
                    label={selectedPlace ? t('map:ui.placeIntroNamed', { name: selectedPlace.name }) : t('map:ui.placeIntro')}
                >
                    {selectedPlace && renderPlaceCard(false)}
                </MapAnchoredCard>
            )}

            {!hideNonSearchButtons && !pickerMode && (
                <ManagePanel
                    // iOS 原生表单点「修改位置」时表单先收起、原生选点页随后升起：选点期间网页面板也不能顶上来垫在下面
                    open={manageOpen && !!selectedPlace && !nativePlaceFormActive && !nativePositionPicking}
                    backendUrl={backendUrl}
                    token={token}
                    selectedPlace={selectedPlace}
                    manageEdit={manageEdit}
                    setManageEdit={setManageEdit}
                    manageSubmitting={manageSubmitting}
                    manageMessage={manageMessage}
                    canDirectManage={canDirectManage}
                    onClose={onManageClose}
                    onSave={onManageSave}
                    onDelete={onManageDelete}
                    onSubmitRequest={onManageSubmitRequest}
                    onPickPosition={onManagePickPosition}
                />
            )}
            {/* iOS 原生评论表单在等评价加载时（commentForm.ready 之前），网页面板也不先弹出来 */}
            {!hideNonSearchButtons && !pickerMode && (
                <ManagePanel
                    mode="comment"
                    open={commentForm.open && !!selectedPlace && !nativePlaceFormActive && (commentForm.ready || !supportsNativePlaceForm())}
                    selectedPlace={selectedPlace}
                    commentForm={commentForm}
                    onClose={() => { if (!commentForm.form?.submitting) commentForm.close(); }}
                />
            )}

            <ResponsivePanel
                open={navPickerOpen && !!selectedPlace}
                onClose={() => setNavPickerOpen(false)}
                title={t('map:ui.nav.chooseApp')}
                kind="nav-picker"
                desktop="center"
                mobile="sheet"
                width="min(420px, 92vw)"
            >
                <div style={{ padding: 14 }}>
                    <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 10 }}>
                        {tx('map:ui.nav.goingTo', { name: selectedPlace?.name || t('map:ui.thisPlace') })}
                    </div>
                    <div role="menu" className="fm-menu" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {navigationTargets.map((target) => (
                            <Button
                                key={target.id}
                                role="menuitem"
                                onClick={() => {
                                    setNavPickerOpen(false);
                                    openNavigationTarget(target);
                                }}
                                style={{ background: 'transparent', border: '1px solid var(--color-border)', color: 'var(--color-text-primary)', padding: '10px 12px', minHeight: 44, borderRadius: 'var(--radius-sm)', textAlign: 'left' }}
                                full
                            >
                                {target.name}
                            </Button>
                        ))}
                    </div>
                </div>
            </ResponsivePanel>

            <ResponsivePanel
                open={shareOpen && !!selectedPlace}
                onClose={() => setShareOpen(false)}
                title={t('map:ui.share.panelTitle')}
                kind="share"
                desktop="center"
                mobile="sheet"
                width="min(420px, 92vw)"
            >
                {selectedPlace && (
                    <div style={{ padding: 14 }}>
                        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 10 }}>
                            {tx('map:ui.share.sharing', { name: selectedPlace.name || t('map:ui.thisPlace') })}
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            {/* 选项1: 分享到 QQ/微信 */}
                            <ShareOptionButton
                                icon="share"
                                label={t('map:ui.share.qqWechat')}
                                description={t('map:ui.share.qqWechatHint')}
                                onClick={() => handleSharePlace('place')}
                                dark={dark}
                            />

                            {/* 选项2: 复制地点信息到剪贴板 */}
                            <ShareOptionButton
                                icon="content_copy"
                                label={t('map:ui.share.copyInfo')}
                                description={t('map:ui.share.copyInfoHint')}
                                onClick={async () => {
                                    const record = recordSelectedPlaceBehavior;
                                    setShareOpen(false);
                                    const info = await buildPlaceClipboardText(selectedPlace, backendUrl);
                                    const result = await copyPlaceContent({ text: info, copy: copyToClipboard, record, channel: 'place_info' });
                                    if (result === 'copied' && showTip) showTip(t('map:ui.share.infoCopied'));
                                }}
                                dark={dark}
                            />

                            {/* 选项3: 分享高德导航链接 */}
                            <ShareOptionButton
                                icon="navigation"
                                label={t('map:ui.share.amapLink')}
                                description={t('map:ui.share.amapLinkHint')}
                                onClick={() => handleSharePlace('amap')}
                                dark={dark}
                            />

                            {/* 选项4: 生成以地图为中心的图片卡片 */}
                            <ShareOptionButton
                                icon="image"
                                label={t('map:ui.share.cardOption')}
                                description={t('map:ui.share.cardOptionHint')}
                                onClick={openShareCard}
                                dark={dark}
                            />
                        </div>
                    </div>
                )}
            </ResponsivePanel>

            <ResponsivePanel
                open={shareCard.visible}
                onClose={shareCard.close}
                title={t('map:ui.share.cardPanelTitle')}
                kind="share-card"
                desktop="center"
                mobile="center"
                width="min(440px, 92vw)"
            >
                <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div style={{ display: 'flex', gap: 8 }}>
                        {[
                            ['portrait', t('map:ui.share.cardPortrait')],
                            ['landscape', t('map:ui.share.cardLandscape')]
                        ].map(([key, label]) => {
                            const active = shareCard.orientation === key;
                            return (
                                <div key={key} style={{ flex: 1 }}>
                                    <Button
                                        full
                                        onClick={() => shareCard.switchTo(key)}
                                        disabled={shareCard.busy}
                                        aria-pressed={active}
                                        style={{
                                            background: active ? 'var(--theme-primary)' : 'transparent',
                                            color: active ? pickContrastTextColor(getThemeColor()) : 'var(--color-text-primary)',
                                            border: '1px solid var(--color-border)'
                                        }}
                                    >
                                        {label}
                                    </Button>
                                </div>
                            );
                        })}
                    </div>

                    <div style={{ minHeight: 220, display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: 13 }}>
                        {shareCard.busy && t('map:ui.share.cardGenerating')}
                        {!shareCard.busy && shareCard.failed && (
                            <span style={{ color: 'var(--color-danger)' }}>{t('map:ui.share.cardFailed')}</span>
                        )}
                        {!shareCard.busy && !shareCard.failed && shareCard.view && (
                            <img
                                src={shareCard.view.url}
                                alt={t('map:ui.share.cardPreviewAlt', { name: shareCard.view.name })}
                                style={{ maxWidth: '100%', maxHeight: '54vh', borderRadius: 'var(--radius-md)', display: 'block' }}
                            />
                        )}
                    </div>

                    {!shareCard.busy && shareCard.failed && (
                        <Button full onClick={shareCard.retry}>{t('map:ui.share.cardRetry')}</Button>
                    )}

                    <div style={{ display: 'flex', gap: 8 }}>
                        <div style={{ flex: 1 }}>
                            <Button full onClick={shareCard.share} disabled={!shareCard.view || shareCard.busy}>
                                {t('map:ui.share.cardShare')}
                            </Button>
                        </div>
                        <div style={{ flex: 1 }}>
                            <Button full onClick={shareCard.save} disabled={!shareCard.view || shareCard.busy}>
                                {t('map:ui.share.cardSave')}
                            </Button>
                        </div>
                    </div>
                </div>
            </ResponsivePanel>

            {/* 列表模式：盖住地图，工具栏与浮动按钮仍在上面 */}
            {listMode && !pickerMode && !hideNonSearchButtons && (
                <MapListMode
                    backendUrl={backendUrl}
                    token={isAuthenticated ? token : null}
                    filter={placeFilter}
                    locatedCenter={props.locatedCenter}
                    getMapCenter={props.getMapCenter}
                    onPickCenter={props.onPickListCenter}
                    sideToolbar={tablet?.side ? tablet.toolbar : null}
                    hidden={!listShown || columnCovered}
                    intro={listIntro}
                    onOpenPlace={(placeId) => props.onFocusPlaceFromList?.(placeId)}
                    insets={{
                        top: isNarrow ? 16 : 76,
                        bottom: nativeChrome ? chrome.bottomOccupied + 24 : (isNarrow ? 240 : 24)
                    }}
                />
            )}

            {/* 地图筛选：不挡地图（改动立即作用到标记）；宽屏为右侧侧板，窄屏为底部面板 */}
            <ResponsivePanel
                // 原生控件接管时用原生玻璃面板（filterChromeSheet），网页面板不打开
                open={filterOpen && !hideNonSearchButtons && !pickerMode && !nativeChrome}
                onClose={() => setFilterOpen(false)}
                title={t('places:filter.title')}
                kind="place-filter"
                desktop={desktopHeaderMenu === 'more' ? 'side-left' : 'side-right'}
                mobile="sheet"
                modal={false}
                backdrop={false}
                // 宽屏让开同侧的圆钮列（筛选、列表按钮本身也在那一列）
                sideInset={68}
                width="min(360px, calc(100vw - 96px))"
                bodyStyle={{ padding: 14 }}
            >
                <PlaceFilterPanel
                    backendUrl={backendUrl}
                    value={placeFilter}
                    onChange={(next) => onPlaceFilterChange?.(next)}
                    intro={filterIntro}
                />
            </ResponsivePanel>

            {/* 添加地点：窄屏先只露出下方三分之一（地图上能看到选中位置的标记），用户自己往上拉开完整表单 */}
            <ResponsivePanel
                open={!hideNonSearchButtons && !pickerMode && !!addingPos && !nativePlaceFormActive}
                onClose={onAddCancel}
                title={t('map:ui.addPlace')}
                headerExtra={(
                    <Button variant="plain" onClick={() => addFormActionRef.current && addFormActionRef.current()} disabled={addSubmitting} style={{ padding: '0 8px', fontWeight: 600 }}>
                        {addSubmitting ? t('map:placeForm.submitting') : t('map:addForm.submit')}
                    </Button>
                )}
                kind="add-place"
                desktop="center"
                mobile="sheet"
                snap="third"
                sheetHeight={layout.sheet ? 'calc(100% - 24px)' : undefined}
                backdrop={layout.sheet ? false : undefined}
                width="min(520px, calc(100vw - 24px))"
                bodyStyle={{ padding: 12 }}
            >
                {addingPos && (
                    <AddForm backendUrl={backendUrl} token={token} userId={currentUser?.id} defaultPos={addingPos} onCancel={onAddCancel} onSubmit={onAddSubmit} submitting={addSubmitting} actionRef={addFormActionRef} defaultName={addingPrefill?.name} defaultCategory={addingPrefill?.category} defaultDescription={addingPrefill?.description} defaultAddress={addingPrefill?.address} />
                )}
            </ResponsivePanel>

            {!hideNonSearchButtons && !pickerMode && (
                <>
                    <PlaceDetailPanel open={detailOpen && !!selectedPlace} place={selectedPlace} focus={detailFocus} backendUrl={backendUrl} onClose={() => setDetailOpen(false)} onNavigate={handleNavigate}
                        rating={ratingPlaceId != null ? { summary: ratingSummary, mine: myRatingTier } : null} onOpenRating={openRating}
                        onReport={canReportPlace ? reportPlace : undefined} reportAtBottom={iosApp}
                        translation={translation} comments={shownComments} onWriteComment={commentEntry} writeCommentLabel={commentLabel} />
                    <ResponsivePanel open={!!visitEvidence.prompt} onClose={()=>void visitEvidence.answer('later')} title={t('map:rating.visitQuestion')} kind="visit-confirmation" desktop="center" mobile="sheet">
                        <div style={{padding:20,display:'flex',gap:12}}>
                            <Button onClick={()=>void visitEvidence.answer('yes')}>{t('map:rating.visitYes')}</Button>
                            <Button onClick={()=>void visitEvidence.answer('no')}>{t('map:rating.visitNo')}</Button>
                            <Button onClick={()=>void visitEvidence.answer('later')}>{t('map:rating.visitLater')}</Button>
                        </div>
                    </ResponsivePanel>
                    {/* iOS 原生控件接管时，评价与打卡改用原生玻璃面板（ratingChromeSheet / checkInChromeSheet），网页面板不打开 */}
                    <PlaceRatingPanel
                        open={ratingOpen && ratingPlaceId != null && !nativeChrome}
                        onClose={() => setRatingOpen(false)}
                        place={preloadedRatingPlace}
                        rating={placeRating}
                        isAuthenticated={isAuthenticated}
                        banned={!!currentUser?.is_banned}
                        onRequireAuth={onRequireAuth}
                        showTip={showTip}
                    />
                    <PlaceCheckInPanel open={checkInOpen && !nativeChrome} place={selectedPlace} checkIn={checkIn} onClose={closeCheckIn} />
                </>
            )}

            {/* 最大缩放下仍重合的地点：成员列表保证每家店都能访问；iOS 原生控件接管时用原生列表面板（clusterMembersChromeSheet） */}
            <ResponsivePanel
                open={!!clusterMembers && !nativeChrome}
                onClose={() => onCloseClusterMembers && onCloseClusterMembers()}
                title={clusterMembers ? clusterMembersTitle(clusterMembers) : ''}
                kind="cluster-members"
                desktop="center"
                mobile="sheet"
                width="min(400px, calc(100vw - 24px))"
                maxHeight="min(70%, 560px)"
            >
                {clusterMembers && (
                    <div role="list">
                        {clusterMembers.places.map((place) => (
                            <button
                                key={clusterMemberRowId(place)}
                                type="button"
                                role="listitem"
                                className="fm-pressable"
                                onClick={() => onSelectClusterMember && onSelectClusterMember(place)}
                                style={{
                                    display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, width: '100%',
                                    padding: '11px 16px', minHeight: 48, border: 0, borderBottom: '1px solid var(--color-border)',
                                    background: 'transparent', color: 'var(--color-text-primary)', textAlign: 'left', cursor: 'pointer',
                                    transition: 'background-color 120ms ease, transform 120ms ease'
                                }}
                            >
                                <span style={{ fontSize: 15, fontWeight: 600, overflowWrap: 'anywhere', color: isAvoidedPlace(place) ? 'var(--color-danger)' : undefined }}>{place.name || t('common:label.unnamedPlace')}</span>
                                <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{clusterMemberDetail(place)}</span>
                            </button>
                        ))}
                    </div>
                )}
            </ResponsivePanel>

            <MapPanel
                open={!!favoritesOwner && chromeOwner && !nativeChrome && !pickerMode && !(layout.sheet && selectedPlace)}
                onClose={() => setFavoritesOwner(null)}
                title={favoritesTitle}
                kind="favorites"
                desktopStyle={{ right: 60, top: 72, width: 300, maxHeight: '60vh' }}
            >
                {favoritesMessage ? (
                    <div role={favoriteList?.error ? 'alert' : 'status'} style={{ padding: 16, textAlign: 'center', fontSize: 13, color: favoriteList?.error ? 'var(--color-danger)' : 'var(--color-text-secondary)' }}>
                        {favoritesMessage}
                    </div>
                ) : favoritePlaces.map((place) => (
                    <Button key={place.id} variant="menu" full onClick={() => openFavoritePlace(place)}
                        aria-current={String(selectedPlace?.id) === String(place.id) ? 'true' : undefined}
                        style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', textAlign: 'left', padding: '10px 16px', minHeight: 48, borderBottom: '1px solid var(--color-border)' }}>
                        <span style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{place.name}</span>
                        {place.category && <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{place.category}</span>}
                    </Button>
                ))}
            </MapPanel>

            {/* 住民的地点列表（iOS 原生控件接管时为原生面板）：宽屏与收藏同一位置、地图可操作；窄屏为底部面板，选中地点后让位给卡片 */}
            <MapPanel
                open={!!userFilter && userPlacesOpen && !nativeChrome && !pickerMode && !(layout.sheet && selectedPlace)}
                onClose={() => setUserPlacesOpen(false)}
                title={userPlacesTitle(userFilter)}
                kind="user-places"
                desktopStyle={{ right: 60, top: 72, width: 300, maxHeight: '60vh' }}
            >
                {userFilter && (
                    <>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '8px 12px 8px 16px', borderBottom: '1px solid var(--color-border)', fontSize: 12, color: 'var(--color-text-secondary)' }}>
                            <span style={{ flex: '1 1 120px', minWidth: 0 }}>{userPlacesSummary(userFilter)}</span>
                            {userPlacesActions(userFilter).map((action) => (
                                <Button key={action.id} type="button" onClick={() => runUserPlacesRow(action.id)}
                                    style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 10px', fontSize: 12, color: action.tone === 'danger' ? 'var(--color-danger)' : 'var(--theme-primary)', background: 'transparent', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)' }}>
                                    <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 16 }}>{action.icon}</span>
                                    {action.title}
                                </Button>
                            ))}
                        </div>
                        {userPlacesMessage(userFilter) ? (
                            <div role={userFilter.status === 'error' ? 'alert' : 'status'} style={{ padding: 16, textAlign: 'center', fontSize: 13, color: userFilter.status === 'error' ? 'var(--color-danger)' : 'var(--color-text-secondary)' }}>
                                {userPlacesMessage(userFilter)}
                                {userFilter.status === 'error' && (
                                    <div style={{ marginTop: 10 }}>
                                        <Button type="button" variant="secondary" onClick={() => runUserPlacesRow('retry')}>{t('map:userPlaces.retry')}</Button>
                                    </div>
                                )}
                            </div>
                        ) : (
                            <div role="list">
                                {userFilter.places.map((place) => {
                                    const current = !!selectedPlace && String(selectedPlace.id) === String(place.id);
                                    return (
                                        <button
                                            key={place.id}
                                            type="button"
                                            role="listitem"
                                            className="fm-pressable"
                                            onClick={() => runUserPlacesRow(userPlaceRowId(place))}
                                            aria-current={current ? 'true' : undefined}
                                            style={{
                                                display: 'flex', alignItems: 'center', gap: 8, width: '100%',
                                                padding: '10px 16px', minHeight: 48, border: 0, borderBottom: '1px solid var(--color-border)',
                                                background: current ? 'var(--color-bg-overlay)' : 'transparent',
                                                color: 'var(--color-text-primary)', textAlign: 'left', cursor: 'pointer'
                                            }}
                                        >
                                            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
                                                <span style={{ fontSize: 15, fontWeight: 600, overflowWrap: 'anywhere', color: isAvoidedPlace(place) ? 'var(--color-danger)' : undefined }}>{place.name || t('common:label.unnamedPlace')}</span>
                                                <span style={{ fontSize: 12, color: isHiddenPlace(place) ? 'var(--color-warning)' : 'var(--color-text-secondary)' }}>{userPlaceDetail(place)}</span>
                                            </span>
                                            {/* 被驳回的地点：右侧小标识 */}
                                            {userPlaceBadge(place) && <span className="fm-rejected-badge">{userPlaceBadge(place)}</span>}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </>
                )}
            </MapPanel>

            <MapPanel
                open={isPosterPicker && pickedPageOpen}
                onClose={() => setPickedPageOpen(false)}
                title={t('map:ui.pickedTitle', { count: normalizedPickedPlaces.length })}
                label={t('map:ui.pickedLabel')}
                kind="picked-places"
                desktopStyle={{ right: 60, top: 8, width: 'min(300px, calc(100vw - 80px))', maxHeight: '60vh' }}
            >
                {normalizedPickedPlaces.length === 0 ? (
                    <div style={{ padding: 16, textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: 13 }}>
                        {t('map:ui.pickedEmpty')}
                    </div>
                ) : (
                    normalizedPickedPlaces.map((item, index) => (
                        <div
                            key={getPlaceKey(item)}
                            onClick={() => {
                                navigateToPlace(item.longitude, item.latitude);
                                setPickedPageOpen(false);
                            }}
                            style={{
                                padding: '10px 12px 10px 16px',
                                cursor: (item.longitude && item.latitude) ? 'pointer' : 'default',
                                borderBottom: '1px solid var(--color-border)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: 9
                            }}
                            onMouseEnter={(event) => { event.currentTarget.style.backgroundColor = 'var(--color-bg-overlay)'; }}
                            onMouseLeave={(event) => { event.currentTarget.style.backgroundColor = 'transparent'; }}
                        >
                            <span style={{
                                width: 24,
                                height: 24,
                                borderRadius: '50%',
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                                background: customThemeColor,
                                color: 'var(--theme-on-primary)',
                                fontSize: 11,
                                fontWeight: 700
                            }}>
                                {index + 1}
                            </span>
                            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                                <span style={{ fontSize: 15, color: 'var(--color-text-primary)', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {item.name || item.address || t('common:label.unnamedPlace')}
                                </span>
                                <span style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 2 }}>
                                    {item.category || t('common:label.uncategorized')}
                                </span>
                            </div>
                            <Button
                                type="button"
                                onClick={(event) => {
                                    event.stopPropagation();
                                    if (typeof onRemovePickedPlace === 'function') onRemovePickedPlace(item);
                                }}
                                aria-label={t('map:ui.removePicked', { name: item.name || item.address || t('map:ui.thisPlaceShort') })}
                                style={{ padding: '3px 7px', background: 'transparent', border: 'none', color: 'var(--color-danger)', fontSize: 12 }}
                            >
                                {t('common:action.remove')}
                            </Button>
                        </div>
                    ))
                )}
            </MapPanel>
        </div>
    );
}
