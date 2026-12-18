import React, { useEffect, useRef, useState } from 'react';
import {
    createDinner, deleteDinner, deleteDinnerComment, DINNER_PAGE_SIZE, fetchDinnerById, fetchDinners, postDinnerComment,
    saveDinnerProposal, saveDinnerSchedule, setDinnerParticipation
} from '../api/client.js';
import { t } from '../i18n/index.js';
import { getPlatform, isPluginAvailable } from '../platform/env.js';
import { nativeThemeColors } from '../theme/theme.js';
import { resolveAvatarUrl } from '../auth/avatarUrl.js';
import { FullScreenMapPicker } from '../map/MapView';
import { canUseNativeMapPicker } from '../platform/nativeMapPicker.js';
import { pickedPlacePayload, proposalPlaceRefs } from './nativeDinnerRefs.js';
import { QQ_GROUP_TOOL_URL, validateQqGroupFields } from './qqGroup.js';
import { markdownToNativeInline, markdownToPlainText } from '../components/markdown/markdownText.js';
import { removeQueryParams } from '../platform/navigation.js';
import { DINNER_PROPOSAL_PARAM } from './dinnerReturn.js';
import { dinnerCardState, showsDinnerAlbum } from './dinnerMemories.js';
import {
    DINNER_COMMENT_PREVIEW, dinnerCommentErrorText, dinnerProposalsMode, formatDinnerCommentTime, normalizeDinnerComment, ownProposalCommentCount
} from './dinnerComments.js';
import { dinnerReportPrefill } from '../feedback/feedbackTypes.js';
import { ContentTranslation, dinnerTexts, translateDinner } from '../translation/contentTranslation.js';
import { fetchTranslation } from '../translation/translationApi.js';

export function supportsNativeDinners() {
    return getPlatform() === 'ios' && isPluginAvailable('NativeDinner');
}

let nextSession = 0;

function dinnerLabels() {
    const labels = {
        back: t('common:action.back'), retry: t('common:action.retry'), confirm: t('common:confirm.confirm'),
        loadError: t('dinner:loadFailed'), actionError: t('dinner:updateFailed'), saving: t('dinner:saving'),
        title: t('dinner:list.title'), create: t('dinner:list.create'), search: t('dinner:list.search'),
        submitSearch: t('common:action.search'),
        showEnded: t('dinner:list.showEnded'), loading: t('dinner:list.loading'), empty: t('dinner:list.empty'),
        noResults: t('dinner:list.noResults'), more: t('dinner:list.loadMore'), viewDetail: t('dinner:list.viewDetail'),
        titleField: t('dinner:create.titlePlaceholder'), placeField: t('dinner:create.placePlaceholder'),
        timeField: t('dinner:create.timeOptional'), max: t('dinner:create.maxParticipantsPlaceholder'),
        contactLabel: t('dinner:detail.contactLabel'),
        description: t('dinner:create.descriptionPlaceholder'),
        submit: t('dinner:create.submit'), detail: t('dinner:detail.title'), join: t('dinner:detail.join'),
        leave: t('dinner:detail.leave'), confirmLeave: t('dinner:detail.confirmLeave'), full: t('dinner:detail.full'),
        share: t('dinner:detail.shareTitle'), delete: t('dinner:detail.delete'), confirmDelete: t('dinner:detail.confirmDelete'),
        cancel: t('common:action.cancel'), proposal: t('dinner:proposal.title'), proposalHint: t('dinner:proposal.hint'),
        saveProposal: t('dinner:proposal.save'), proposalSaved: t('dinner:proposal.saved'),
        suggestions: t('dinner:proposal.suggested'), noSuggestions: t('dinner:proposal.empty'),
        places: t('dinner:proposal.places'), times: t('dinner:proposal.times'),
        schedule: t('dinner:schedule.title'), saveSchedule: t('dinner:schedule.save'), scheduleSaved: t('dinner:schedule.saved'),
        schedulePlace: t('dinner:schedule.place'), scheduleTime: t('dinner:schedule.time')
    };
    Object.assign(labels, {
        acceptProposals: t('dinner:proposal.accept'), proposalsClosed: t('dinner:proposal.closed'),
        members: t('dinner:detail.members'), organizer: t('dinner:detail.organizer'),
        viewProposal: t('dinner:detail.viewProposal'), noProposal: t('dinner:detail.noProposal'),
        pickPlace: t('dinner:create.pickPlaceTooltip'), pickTime: t('dinner:create.pickTimeTooltip'),
        clearTime: t('dinner:schedule.clearTime'), timeTbd: t('dinner:timeTbd'),
        usePlace: t('dinner:proposal.usePlace'), useTime: t('dinner:proposal.useTime'), adopted: t('dinner:proposal.adopted')
    });
    // 私密聚餐、QQ 群（2026-11-29）
    Object.assign(labels, {
        private: t('dinner:create.privateLabel'), privateHint: t('dinner:create.privateHint'),
        privateBadge: t('dinner:detail.privateBadge'), privateShareHint: t('dinner:detail.privateShareHint'),
        qqGroupField: t('dinner:create.qqGroupPlaceholder'), qqLinkField: t('dinner:create.qqLinkPlaceholder'),
        qqLinkHint: t('dinner:create.qqLinkHint'), qqLinkTool: t('dinner:create.qqLinkTool'),
        qqTitle: t('dinner:qq.title'), qqCopy: t('dinner:qq.copy'), qqCopied: t('dinner:qq.copied'), qqJoin: t('dinner:qq.join'),
        qqSave: t('dinner:qq.save'), qqSaved: t('dinner:qq.saved'),
        makePublic: t('dinner:detail.makePublic'), confirmMakePublic: t('dinner:detail.confirmMakePublic'), madePublic: t('dinner:detail.madePublic'),
        clearContact: t('dinner:detail.clearContact'), contactCleared: t('dinner:detail.contactCleared')
    });
    // 成员提案平铺、提案评论、举报（2026-12-04）；viewProposal / noProposal / proposalTitle 留给旧安装包的弹窗
    Object.assign(labels, {
        proposalsMembersOnly: t('dinner:proposal.membersOnly'),
        commentPlaceholder: t('dinner:comments.placeholder'), commentSend: t('dinner:comments.send'),
        commentDelete: t('dinner:comments.delete'), confirmDeleteComment: t('dinner:comments.confirmDelete'),
        reportDinner: t('dinner:detail.reportNative')
    });
    // 纪念卡与相册（2026-12-11）：原生详情只放入口，页面是网页
    Object.assign(labels, { memoriesTitle: t('dinner:memories.title') });
    for (let number = 1; number <= 3; number += 1) {
        labels[`proposalPlace${number}`] = t('dinner:proposal.place', { number });
        labels[`proposalTime${number}`] = t('dinner:proposal.time', { number });
    }
    return labels;
}

function validId(value) {
    return Number.isSafeInteger(value) && value > 0;
}

const QQ_ERRORS = {
    invalidGroup: () => t('dinner:qq.invalidGroup'),
    invalidLink: () => t('dinner:qq.invalidLink'),
    groupRequired: () => t('dinner:qq.groupRequired')
};

/** 原生页提交的 QQ 群两栏：和网页同一规则，不合格时报错（文案给原生的错误提示） */
function qqFields(values) {
    const qq = validateQqGroupFields(values.qqGroup ?? '', values.qqGroupLink ?? '');
    if (qq.error) throw new Error(QQ_ERRORS[qq.error]());
    return { qq_group: qq.group || '', qq_group_link: qq.link || '' };
}

function shareLink(backendUrl, id, key) {
    return `${backendUrl.replace(/\/+$/, '')}/dinners/${id}/share${key ? `?key=${encodeURIComponent(key)}` : ''}`;
}

/** 原生详情里的纪念卡、相册两行和发起人的提示（与网页 DinnerMemoriesSection 同一套状态） */
function nativeMemories(item) {
    const card = dinnerCardState(item);
    const hints = [card === 'needsTime' ? t('dinner:memories.needsTime') : card === 'prepare' ? t('dinner:memories.cardPrepare') : ''];
    // 发起人开始前就能传相册，照片这时只有发起人看得到
    if (item.is_organizer && !item.has_started && showsDinnerAlbum(item)) hints.push(t('dinner:memories.albumOrganizerOnly'));
    return {
        cardLabel: card === 'prepare' ? t('dinner:memories.prepareCard') : card === 'ready' ? t('dinner:memories.openCard') : '',
        albumLabel: showsDinnerAlbum(item) ? t('dinner:memories.albumTitle', { count: item.album.photo_count || 0 }) : '',
        memoriesHint: hints.filter(Boolean).join('\n')
    };
}

function nativeDinner(item, backendUrl, currentUserId, isAdmin, linkKey = '') {
    const start = Date.parse(item.start_time);
    // 私密聚餐：成员从详情拿到密钥；拿着分享链接打开的人用链接里的密钥
    const isPrivate = item.visibility === 'private';
    const shareKey = isPrivate ? (item.share_key || linkKey) : '';
    // 管理员从举报链接（不带密钥）打开别人的私密聚餐：不能加入，也给不出能打开的分享链接
    const canJoin = !isPrivate || !!shareKey || !!item.is_joined;
    const shareUrl = shareLink(backendUrl, item.id, shareKey);
    const ownComments = ownProposalCommentCount(item, currentUserId);
    const toProposal = proposal => ({
        places: proposal.places,
        times: proposal.times.map(value => Date.parse(value)).filter(Number.isFinite),
        // 地图选中的站内地点：index 是在 places 里的位置
        placeRefs: (proposal.place_refs || []).filter(ref => validId(ref?.id) && typeof ref?.name === 'string')
            .map(ref => ({ id: ref.id, name: ref.name, index: Number.isInteger(ref.index) ? ref.index : proposal.places.indexOf(ref.name) }))
            .filter(ref => ref.index >= 0)
    });
    return {
        id: item.id, title: item.title, description: markdownToPlainText(item.description), place: item.place_name,
        // 说明是 Markdown：原生只显示行内格式（粗体、斜体、链接、代码）；旧安装包仍读纯文本 description
        descriptionMarkdown: markdownToNativeInline(item.description),
        isPrivate, canShare: !isPrivate || !!shareKey, canJoin,
        // 提案区：list 平铺提案，membersOnly 只有「加入后可见」的提示，hidden 不显示
        proposalsMode: dinnerProposalsMode(item, { canJoin }),
        canComment: item.can_comment === true, canReport: true, commentPreview: DINNER_COMMENT_PREVIEW,
        // 清空自己的提案会删掉这份提案下的评论：有评论时原生页先用这句确认
        clearProposalConfirm: ownComments ? t('dinner:proposal.confirmClear', { count: ownComments }) : '',
        qqGroup: item.qq_group || '', qqGroupLink: item.qq_group_link || '',
        start: Number.isFinite(start) ? start : null,
        timeLabel: Number.isFinite(start) ? '' : t('dinner:timeTbd'),
        placeLabel: item.place_name || t('dinner:placeTbd'),
        status: t('dinner:list.meta', {
            status: item.is_ended ? t('dinner:detail.statusEnded') : t('dinner:detail.statusOpen'),
            creator_name: item.creator_name || t('dinner:anonymous')
        }),
        detailTime: t('dinner:detail.timeLine', { time: '' }),
        detailPlace: t('dinner:detail.placeLine', { place: item.place_name || t('dinner:placeTbd') }),
        detailStatus: t('dinner:detail.statusLine', { status: item.is_ended ? t('dinner:detail.statusEnded') : t('dinner:detail.statusOpen') }),
        contact: item.contact_info,
        participants: item.max_participants
            ? t('dinner:detail.participantsLimited', { count: item.participant_count, max: item.max_participants })
            : t('dinner:detail.participants', { count: item.participant_count }),
        isEnded: !!item.is_ended, isOrganizer: item.is_organizer, isJoined: item.is_joined,
        // 站内地点关联（正式安排保存时回传）与纪念卡、相册入口：标签为空就不显示那一行
        placeId: item.place_id || 0,
        ...nativeMemories(item),
        isFull: item.max_participants != null && item.participant_count >= item.max_participants,
        canDelete: item.is_organizer || (!!currentUserId && (item.creator_id === String(currentUserId) || isAdmin)),
        myProposal: item.my_proposal ? toProposal(item.my_proposal) : null,
        proposals: item.proposals.map(toProposal),
        acceptProposals: item.accept_proposals,
        members: item.members.map(member => ({
            id: member.id, name: member.username || t('dinner:anonymous'),
            avatar: resolveAvatarUrl(member, backendUrl, { serverFallback: true }),
            isOrganizer: member.is_organizer,
            proposal: member.proposal ? toProposal(member.proposal) : null,
            proposalTitle: t('dinner:detail.memberProposal', { name: member.username || t('dinner:anonymous') }),
            comments: (member.proposal?.comments || []).map(comment => ({
                id: comment.id, author: comment.author?.username || t('dinner:anonymous'), content: comment.content,
                time: formatDinnerCommentTime(comment.created_at), canDelete: comment.can_delete === true
            })),
            commentsTitle: t('dinner:comments.title', { count: member.proposal?.comments?.length || 0 }),
            moreComments: t('dinner:comments.showAll', { count: member.proposal?.comments?.length || 0 }),
            commentLabel: t('dinner:comments.inputLabel', { name: member.username || t('dinner:anonymous') })
        })),
        shareText: t('dinner:detail.shareText', {
            creator: item.creator_name || t('dinner:anonymous'),
            place: item.place_name ? t('dinner:detail.sharePlace', { place: item.place_name }) : '',
            url: shareUrl
        }),
        shareUrl
    };
}

/** 原生详情页的「显示翻译」：记住最近一次读到的原文，按当前状态换上译文再交给原生页 */
function createDetailPresenter(present, backendUrl, token, signal) {
    let latest = null;
    const translation = new ContentTranslation({ request: options => fetchTranslation(backendUrl, { token, ...options }) });
    signal.addEventListener('abort', () => translation.stop());
    const render = () => ({
        ...present(translateDinner(translation, latest.item), latest.key),
        translateTitle: translation.available ? translation.label : '', translateLoading: t('common:translation.loading')
    });
    const presentDetail = (item, key = '') => {
        latest = { item, key };
        translation.sync({ kind: 'dinner', id: item.id, key }, dinnerTexts(item));
        return render();
    };
    presentDetail.translate = async (dinnerId, key) => {
        if (latest?.item.id !== dinnerId) presentDetail(await fetchDinnerById(backendUrl, dinnerId, { token, signal, key }), key);
        await translation.toggle();
        return render();
    };
    presentDetail.originalTitle = dinnerId => (latest?.item.id === dinnerId ? latest.item.title : '');
    return presentDetail;
}

function schedule(values) {
    // 新版原生页在地图选中站内地点时带 placeId；不带时后端按地点名有没有变决定保留还是清掉关联
    return { place_name: values.place, start_time: values.start, ...(validId(values.placeId) ? { place_id: values.placeId } : {}) };
}

/**
 * present：列表里的一项；presentDetail：详情，带「显示翻译」（见 createDetailPresenter）。
 * link：从分享链接打开的聚餐 { dinnerId, key }。只有那一场的查看、加入带密钥，换到别的聚餐不带。
 */
async function dinnerAction({ type, values = {} }, backendUrl, token, signal, present, presentDetail, link = {}, onOpenFeedback) {
    if (type === 'list') {
        const offset = Number.isSafeInteger(values.offset) && values.offset >= 0 ? values.offset : 0;
        const query = typeof values.query === 'string' ? values.query.slice(0, 120) : '';
        const items = await fetchDinners(backendUrl, { query, includeEnded: values.includeEnded === true, offset, signal, token });
        return { items: items.map(item => present(item)), hasMore: items.length === DINNER_PAGE_SIZE, nextOffset: offset + items.length };
    }

    if (type === 'create' && token) {
        const item = await createDinner(backendUrl, token, {
            ...schedule(values), title: values.title, description: values.description,
            max_participants: values.max, accept_proposals: values.acceptProposals,
            visibility: values.isPrivate === true ? 'private' : 'public', ...qqFields(values)
        });
        return { item: present(item) };
    }

    const { dinnerId } = values;
    if (!validId(dinnerId)) throw new Error(t('dinner:updateFailed'));
    const key = link.dinnerId === dinnerId ? link.key || '' : '';
    if (type === 'detail') {
        try {
            return { item: presentDetail(await fetchDinnerById(backendUrl, dinnerId, { token, signal, key }), key) };
        } catch (error) {
            // 私密聚餐没有密钥时后端也回 404：提示可能需要分享链接
            if (error?.status === 404) throw new Error(t('dinner:detail.notFound'));
            throw error;
        }
    }
    // 游客也能看译文；原生页等这个请求的时间比其他动作长
    if (type === 'translate') return { item: await presentDetail.translate(dinnerId, key) };
    if (!token) throw new Error(t('dinner:updateFailed'));

    switch (type) {
        case 'join': return { item: presentDetail(await setDinnerParticipation(backendUrl, token, dinnerId, true, { key }), key) };
        case 'leave': return { item: presentDetail(await setDinnerParticipation(backendUrl, token, dinnerId, false)) };
        case 'proposal': {
            const slots = Array.isArray(values.slots) ? values.slots : null;
            const proposal = { places: values.places, times: values.times };
            // 新版原生页带三格原文（slots）与关联（placeRefs）；旧版只带 places，不动已有关联
            if (slots) proposal.place_refs = proposalPlaceRefs(values.placeRefs, slots);
            return { item: presentDetail(await saveDinnerProposal(backendUrl, token, dinnerId, proposal)) };
        }
        case 'schedule': return { item: presentDetail(await saveDinnerSchedule(backendUrl, token, dinnerId, schedule(values))) };
        case 'acceptProposals': return { item: presentDetail(await saveDinnerSchedule(backendUrl, token, dinnerId, { accept_proposals: values.acceptProposals })) };
        case 'qqGroup': return { item: presentDetail(await saveDinnerSchedule(backendUrl, token, dinnerId, qqFields(values))) };
        case 'makePublic': return { item: presentDetail(await saveDinnerSchedule(backendUrl, token, dinnerId, { visibility: 'public' })) };
        case 'clearContact': return { item: presentDetail(await saveDinnerSchedule(backendUrl, token, dinnerId, { contact_info: '' })) };
        case 'delete': await deleteDinner(backendUrl, token, dinnerId); return {};
        case 'comment': {
            // 与网页同一口径先检查（码位计数），后端为准
            const problem = dinnerCommentErrorText(values.content);
            if (problem) throw new Error(problem);
            const proposer = values.proposalUserId;
            if (typeof proposer !== 'string' || !proposer || proposer.length > 64) throw new Error(t('dinner:updateFailed'));
            return { item: presentDetail(await postDinnerComment(backendUrl, token, dinnerId, proposer, normalizeDinnerComment(values.content), { key }), key) };
        }
        case 'deleteComment': {
            if (!validId(values.commentId)) throw new Error(t('dinner:updateFailed'));
            return { item: presentDetail(await deleteDinnerComment(backendUrl, token, dinnerId, values.commentId), key) };
        }
        // 举报这场聚餐：意见反馈页叠在原生聚餐页上（和住民主页的举报一样），聚餐页不用关
        case 'report': {
            const title = presentDetail.originalTitle(dinnerId) || (typeof values.title === 'string' ? values.title.slice(0, 120) : '');
            onOpenFeedback?.(dinnerReportPrefill({ id: dinnerId, title }));
            return {};
        }
        default: throw new Error(t('dinner:updateFailed'));
    }
}

export default function NativeDinnerHost({ backendUrl, token, dinnerId, dinnerKey = '', proposal = '', create, dark, themeColor, currentUserId, isAdmin, onBack, onAuth, onUnavailable, onOpenPlace, onOpenMemory, onOpenFeedback, mapPicker: MapPicker = FullScreenMapPicker }) {
    const callbacks = useRef({ onBack, onAuth, onUnavailable, onOpenPlace, onOpenMemory, onOpenFeedback });
    callbacks.current = { onBack, onAuth, onUnavailable, onOpenPlace, onOpenMemory, onOpenFeedback };
    const latestTheme = useRef(null);
    latestTheme.current = { ...nativeThemeColors(), primary: themeColor, dark };
    const nativeSession = useRef(null);
    // 从提案里的地点回来时要重新打开的提案（住民 id）；不进依赖，地址里的参数用掉后不会重开聚餐页
    const latestProposal = useRef(proposal);
    latestProposal.current = proposal;
    const [picker, setPicker] = useState(null);
    const pickerPending = useRef(null);

    const finishPicker = async place => {
        if (!picker || !pickerPending.current) return;
        const pending = pickerPending.current;
        pickerPending.current = null;
        try {
            if (picker.hidden) await picker.plugin.update({ id: picker.id, mapPicker: false });
        } catch {
            if (nativeSession.current?.id === picker.id) callbacks.current.onUnavailable?.();
        } finally {
            setPicker(current => current?.id === picker.id ? null : current);
            pending?.(pickedPlacePayload(place));
        }
    };

    useEffect(() => {
        const id = `dinner-${Date.now()}-${++nextSession}`;
        const controller = new AbortController();
        const reopenProposal = !create && dinnerId ? latestProposal.current : '';
        if (reopenProposal) removeQueryParams([DINNER_PROPOSAL_PARAM]);
        const { signal } = controller;
        const present = (item, key) => nativeDinner(item, backendUrl, currentUserId, isAdmin, key);
        const presentDetail = createDetailPresenter(present, backendUrl, token, signal);
        let plugin;
        let listener;
        const removeListener = async () => {
            const handle = listener;
            listener = null;
            await handle?.remove().catch(() => {});
        };
        const start = async () => {
            try {
                const { registerPlugin } = await import('@capacitor/core');
                if (signal.aborted) return;
                plugin = registerPlugin('NativeDinner');
                listener = await plugin.addListener('dinnerEvent', async event => {
                    if (signal.aborted || event?.id !== id || typeof event.requestId !== 'string') return;
                    let response;
                    try {
                        let payload;
                        if (event.type === 'pickPlace') {
                            // 原生选点页盖在聚餐页上，聚餐页不用隐藏；网页选点器在 WebView 里，要先把聚餐页藏起来
                            const hidden = !canUseNativeMapPicker();
                            if (hidden) await plugin.update({ id, mapPicker: true });
                            if (signal.aborted) return;
                            payload = await new Promise(resolve => {
                                pickerPending.current = resolve;
                                setPicker({ id, plugin, hidden });
                            });
                        } else {
                            payload = await dinnerAction(event, backendUrl, token, signal, present, presentDetail, { dinnerId, key: dinnerKey },
                                prefill => callbacks.current.onOpenFeedback?.(prefill));
                        }
                        response = { ok: true, payload };
                    } catch (error) {
                        response = { ok: false, message: String(error?.message || t('dinner:updateFailed')).slice(0, 200) };
                    }
                    if (!signal.aborted) await plugin.respond({ id, requestId: event.requestId, ...response }).catch(() => {});
                });
                if (signal.aborted) return;

                const options = { id, labels: dinnerLabels(), canWrite: Boolean(token), create, dinnerId, qqToolUrl: QQ_GROUP_TOOL_URL };
                if (reopenProposal) options.proposal = reopenProposal;
                nativeSession.current = { id, plugin };
                let result;
                for (let attempt = 0; !signal.aborted; attempt += 1) {
                    try { result = await plugin.open({ ...options, theme: latestTheme.current }); break; }
                    catch (error) {
                        if (error?.code !== 'BUSY' || attempt >= 15) throw error;
                        await new Promise(resolve => setTimeout(resolve, 100));
                    }
                }
                if (signal.aborted) return;
                if (result?.id !== id) throw new Error(t('dinner:loadFailed'));
                const resultDinnerId = validId(result.dinnerId) ? result.dinnerId : null;
                // 登录回来仍带着分享密钥（只对从链接打开的那一场）
                if (result.action === 'login') callbacks.current.onAuth(result.create === true, resultDinnerId, resultDinnerId === dinnerId ? dinnerKey : '');
                // 提案里的站内地点：回地图打开这家店；新版带上是哪场聚餐、谁的提案，返回时回到这份提案
                else if (result.action === 'openPlace' && validId(result.placeId) && callbacks.current.onOpenPlace) {
                    callbacks.current.onOpenPlace(result.placeId, { dinnerId: resultDinnerId, proposal: result.proposal });
                }
                // 纪念卡、相册：结束原生页，网页打开对应页面，返回时回到这场聚餐
                else if ((result.action === 'openCard' || result.action === 'openAlbum') && resultDinnerId && callbacks.current.onOpenMemory) {
                    callbacks.current.onOpenMemory(result.action === 'openCard' ? 'card' : 'album', resultDinnerId,
                        { key: resultDinnerId === dinnerId ? dinnerKey : '' });
                }
                else callbacks.current.onBack();
            } catch {
                if (!signal.aborted) callbacks.current.onUnavailable();
            } finally {
                if (nativeSession.current?.id === id) nativeSession.current = null;
                await removeListener();
            }
        };
        void start();
        return () => {
            controller.abort();
            pickerPending.current?.({ place: null });
            pickerPending.current = null;
            setPicker(null);
            void removeListener();
            void plugin?.close({ id }).catch(() => {});
        };
    }, [backendUrl, token, dinnerId, dinnerKey, create, currentUserId, isAdmin]);

    useEffect(() => {
        const active = nativeSession.current;
        if (active) void active.plugin.update({ id: active.id, theme: latestTheme.current }).catch(() => {});
    }, [dark, themeColor]);

    // 原生选点页不可用、换成网页选点器时，先把聚餐页藏起来（网页选点器在 WebView 里）
    const hideForWebPicker = () => {
        const current = picker;
        if (!current || current.hidden) return;
        setPicker(value => (value?.id === current.id ? { ...value, hidden: true } : value));
        void current.plugin.update({ id: current.id, mapPicker: true }).catch(() => {});
    };

    return <MapPicker open={!!picker} context="dinner" backendUrl={backendUrl} token={token}
        isAuthenticated={!!token} onPickPlace={place => void finishPicker(place)} onClose={() => void finishPicker(null)}
        onNativeFallback={hideForWebPicker} />;
}
