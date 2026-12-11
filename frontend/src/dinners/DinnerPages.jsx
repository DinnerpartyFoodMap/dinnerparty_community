import React, { useEffect, useRef, useState } from 'react';
import Button from "../components/primitives/Button";
import TextInput from "../components/forms/TextInput";
import TextArea from "../components/forms/TextArea";
import {
    createDinner, deleteDinner, deleteDinnerComment, DINNER_PAGE_SIZE, fetchDinnerById, fetchDinners, postDinnerComment,
    saveDinnerProposal, saveDinnerSchedule, setDinnerParticipation
} from "../api/client";
import { useTips } from "../components/feedback/Tips";
import ScrollableView from "../components/layout/ScrollableView";
import { copyText } from "../platform/share";
import { materialIcon } from '../platform/iconRegistry.js';
import { useConfirm } from "../components/feedback/Confirm";
import { t, tx } from "../i18n/index.js";
import { resolveAvatarUrl } from '../auth/avatarUrl.js';
import defaultAvatar from '../img/default.png';
import { DinnerDateField, DinnerPlaceField, DinnerPrivateSwitch, DinnerProposalSwitch, DinnerQqFields } from './DinnerFields';
import Markdown from '../components/markdown/Markdown';
import { markdownToPlainText } from '../components/markdown/markdownText';
import { openExternal, removeQueryParams } from '../platform/navigation';
import { DINNER_PROPOSAL_PARAM } from './dinnerReturn.js';
import { validateQqGroupFields } from './qqGroup.js';
import { dinnerInputDateTime, formatDinnerDateTime } from './dinnerDateTime.js';
import {
    DINNER_COMMENT_INPUT_MAX, dinnerCommentErrorText, dinnerProposalAnchor, dinnerProposalsMode, formatDinnerCommentTime,
    normalizeDinnerComment, ownProposalCommentCount, proposalMembers, visibleDinnerComments
} from './dinnerComments.js';
import { dinnerReportPrefill } from '../feedback/feedbackTypes.js';
import TranslateToggle from '../translation/TranslateToggle';
import useContentTranslation from '../translation/useContentTranslation.js';
import { dinnerTexts, translateDinner } from '../translation/contentTranslation.js';
import { DinnerMemoriesSection } from './DinnerMemoryPages';
import './dinner.css';

const formatDateTime = value => formatDinnerDateTime(value) || t('dinner:timeTbd');
const normalizeInputDateTime = dinnerInputDateTime;

function buildShareUrl(id, backendUrl, key = '') {
    const normalizedBackend = String(backendUrl || '').replace(/\/+$/, '');
    // 私密聚餐的分享链接带密钥（?key=），后端分享页没有密钥时当作不存在
    const query = key ? `?key=${encodeURIComponent(key)}` : '';
    // Use backend share endpoint so crawlers and direct opens always hit an existing HTML route with OG tags.
    if (normalizedBackend) {
        return `${normalizedBackend}/dinners/${id}/share${query}`;
    }

    const path = `/dinners/${id}/share${query}`;
    if (typeof window === 'undefined' || !window.location || !window.location.origin) {
        return path;
    }
    return `${window.location.origin}${path}`;
}

/** 地图选中的站内地点 → { id, name }；高德结果或手填返回 null */
function markedPlaceRef(picked) {
    const id = Number(picked?.id);
    return picked?.isMarked !== false && Number.isSafeInteger(id) && id > 0 && picked?.name ? { id, name: String(picked.name).trim() } : null;
}

function toStartTime(value) {
    return value ? new Date(value).toISOString() : null;
}

function dinnerStatus(item) {
    return item.is_ended ? t('dinner:detail.statusEnded') : t('dinner:detail.statusOpen');
}

function DinnerSummary({ item, detail = false }) {
    if (detail) return <>
        <p className="dinner-meta">{t('dinner:detail.timeLine', { time: formatDateTime(item.start_time) })}</p>
        <p className="dinner-meta">{t('dinner:detail.placeLine', { place: item.place_name || t('dinner:placeTbd') })}</p>
        <p className="dinner-meta dinner-caption">{t('dinner:detail.statusLine', { status: dinnerStatus(item) })}</p>
    </>;
    return <>
        <p className="dinner-meta">{formatDateTime(item.start_time)} · {item.place_name || t('dinner:placeTbd')}</p>
        <p className="dinner-meta dinner-caption">{tx('dinner:list.meta', {
            status: dinnerStatus(item), creator_name: item.creator_name || t('dinner:anonymous')
        })}</p>
    </>;
}

// QQ 群校验错误（qqGroup.js 返回的键）→ 文案
const QQ_ERRORS = {
    invalidGroup: () => t('dinner:qq.invalidGroup'),
    invalidLink: () => t('dinner:qq.invalidLink'),
    groupRequired: () => t('dinner:qq.groupRequired')
};

function DinnerPrivateBadge({ item }) {
    return item.visibility === 'private' ? <span className="dinner-private-badge">{t('dinner:detail.privateBadge')}</span> : null;
}

/** 「QQ 群：123456789」+ 复制群号 + 加群（有加群链接时） */
function DinnerQqGroup({ item, showTip }) {
    if (!item.qq_group) return null;
    return <div className="dinner-qq">
        <span className="dinner-meta">{t('dinner:qq.group', { group: item.qq_group })}</span>
        <Button variant="plain" onClick={async () => showTip((await copyText(item.qq_group)) ? t('dinner:qq.copied') : t('dinner:detail.copyFailed'))}>
            {t('dinner:qq.copy')}
        </Button>
        {!!item.qq_group_link && <Button variant="secondary" onClick={() => void openExternal(item.qq_group_link)}>{t('dinner:qq.join')}</Button>}
    </div>;
}

function DinnerPageHeading({ children }) {
    return <h1 className="fm-legacy-page-heading dinner-heading">{children}</h1>;
}

function DinnerPageHeader({ title, onBackList, onGoHome }) {
    return <header className="dinner-page-header">
        <DinnerPageHeading>{title}</DinnerPageHeading>
        <div className="dinner-header-actions">
            <Button onClick={onBackList}>{t('dinner:detail.backToList')}</Button>
            <Button variant="secondary" onClick={onGoHome}>{t('common:action.backToMap')}</Button>
        </div>
    </header>;
}

export function DinnerListPage({ backendUrl, token, onGoCreate, onOpenDetail }) {
    const [query, setQuery] = useState('');
    const [includeEnded, setIncludeEnded] = useState(false);
    const [offset, setOffset] = useState(0);
    const [retry, setRetry] = useState(0);
    const [debounceQuery, setDebounceQuery] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [items, setItems] = useState([]);
    const [hasMore, setHasMore] = useState(false);

    const resetList = (debounce = false) => {
        setOffset(0);
        setDebounceQuery(debounce);
        setItems([]);
        setHasMore(false);
        setError('');
        setLoading(true);
    };

    const submitSearch = event => {
        event.preventDefault();
        resetList();
        setRetry(value => value + 1);
    };

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(async () => {
            try {
                const data = await fetchDinners(backendUrl, { query, includeEnded, offset, signal, token });
                if (signal.aborted) return;
                setItems(previous => offset ? [...previous, ...data.filter(item => !previous.some(saved => saved.id === item.id))] : data);
                setHasMore(data.length === DINNER_PAGE_SIZE);
            } catch (e) {
                if (!signal.aborted) setError(e.message || t('dinner:loadFailed'));
            } finally {
                if (!signal.aborted) setLoading(false);
            }
        }, !offset && query && debounceQuery ? 250 : 0);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [backendUrl, token, query, includeEnded, offset, retry, debounceQuery]);

    return (
        <ScrollableView as="main" className="dinner-page">
            <div className="dinner-content">
                <DinnerPageHeading>{t('dinner:list.title')}</DinnerPageHeading>
                <div className="dinner-list-toolbar">
                    <Button onClick={onGoCreate}>{t('dinner:list.create')}</Button>
                    <form className="dinner-search" role="search" onSubmit={submitSearch}>
                        <TextInput type="search" maxLength={120} value={query} placeholder={t('dinner:list.search')}
                            aria-label={t('dinner:list.search')} onChange={event => { setQuery(event.target.value); resetList(true); }} />
                        <Button type="submit" className="dinner-search-submit" aria-label={t('common:action.search')} title={t('common:action.search')}>
                            <span className="material-symbols-outlined" aria-hidden="true">{materialIcon('search')}</span>
                        </Button>
                    </form>
                </div>
                <label className="dinner-switch">
                    {t('dinner:list.showEnded')}
                    <input type="checkbox" role="switch" checked={includeEnded}
                        onChange={event => { setIncludeEnded(event.target.checked); resetList(); }} />
                </label>
                <div className="dinner-list" aria-busy={loading}>
                    {items.map(item => <article className="dinner-card dinner-stack" key={item.id}>
                        <div className="dinner-card-heading">
                            <div className="dinner-title-row"><h2>{item.title}</h2><DinnerPrivateBadge item={item} /></div>
                            <Button variant="secondary" onClick={() => onOpenDetail(item.id)}>{t('dinner:list.viewDetail')}</Button>
                        </div>
                        <DinnerSummary item={item} />
                        {!!item.description && <p>{markdownToPlainText(item.description)}</p>}
                    </article>)}
                    {loading && <p role="status" className="dinner-meta">{t('dinner:list.loading')}</p>}
                    {error && <div className="dinner-actions">
                        <p role="alert" className="dinner-error">{error}</p>
                        <Button variant="secondary" onClick={() => { setError(''); setLoading(true); setRetry(value => value + 1); }}>{t('common:action.retry')}</Button>
                    </div>}
                    {!loading && !error && !items.length && <p className="dinner-meta">{query.trim() ? t('dinner:list.noResults') : t('dinner:list.empty')}</p>}
                    {!loading && !error && hasMore && <Button variant="secondary" onClick={() => { setLoading(true); setOffset(offset + DINNER_PAGE_SIZE); }}>
                        {t('dinner:list.loadMore')}
                    </Button>}
                </div>
            </div>
        </ScrollableView>
    );
}

export function DinnerCreatePage({ backendUrl, token, isAuth, onCreated, onRequireAuth, onMapPickerOpenChange, onBackList, onGoHome, mapPicker }) {
    const submitContext = useRef(null);
    const [title, setTitle] = useState('');
    const [description, setDescription] = useState('');
    const [placeName, setPlaceName] = useState('');
    // 从地图选中的站内地点：聚餐会出现在这家店的详情里；手改地点文字就不再关联
    const [placeRef, setPlaceRef] = useState(null);
    const [startTime, setStartTime] = useState('');
    const [maxParticipants, setMaxParticipants] = useState('');
    const [isPrivate, setIsPrivate] = useState(false);
    const [qqGroup, setQqGroup] = useState('');
    const [qqGroupLink, setQqGroupLink] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState('');
    const [acceptProposals, setAcceptProposals] = useState(true);

    useEffect(() => {
        const context = { active: true };
        submitContext.current = context;
        setSubmitting(false);
        return () => { context.active = false; };
    }, [backendUrl, token]);

    const submit = async (e) => {
        e.preventDefault();
        const context = submitContext.current;
        if (submitting || !context?.active) return;
        if (!isAuth || !token) {
            onRequireAuth && onRequireAuth();
            return;
        }
        const qq = validateQqGroupFields(qqGroup, qqGroupLink);
        if (qq.error) {
            setError(QQ_ERRORS[qq.error]());
            return;
        }
        setSubmitting(true);
        setError('');
        try {
            const payload = {
                title,
                description,
                place_name: placeName,
                ...(placeRef && placeRef.name === placeName.trim() ? { place_id: placeRef.id } : {}),
                start_time: toStartTime(startTime),
                max_participants: maxParticipants ? Number(maxParticipants) : null,
                accept_proposals: acceptProposals,
                visibility: isPrivate ? 'private' : 'public',
                qq_group: qq.group || '',
                qq_group_link: qq.link || ''
            };
            const created = await createDinner(backendUrl, token, payload);
            if (context.active) onCreated?.(created);
        } catch (err) {
            if (context.active) setError(err.message || t('dinner:create.failed'));
        } finally {
            if (context.active) setSubmitting(false);
        }
    };

    return (
        <ScrollableView as="main" className="dinner-page">
            <div className="dinner-content">
                <DinnerPageHeader title={t('dinner:list.create')} onBackList={onBackList} onGoHome={onGoHome} />

                <div className="dinner-card">
                    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        <TextInput value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('dinner:create.titlePlaceholder')} aria-label={t('dinner:create.titlePlaceholder')} required maxLength={120} />
                        <DinnerPlaceField value={placeName} onChange={value => { setPlaceName(value); setPlaceRef(null); }}
                            onPickMarkedPlace={picked => setPlaceRef(markedPlaceRef(picked))} label={t('dinner:create.placePlaceholder')}
                            backendUrl={backendUrl} token={token} onRequireAuth={onRequireAuth} onOpenChange={onMapPickerOpenChange} mapPicker={mapPicker} />
                        <DinnerDateField value={startTime} onChange={setStartTime} label={t('dinner:create.timeOptional')} />
                        <DinnerProposalSwitch checked={acceptProposals} onChange={setAcceptProposals} />
                        <DinnerPrivateSwitch checked={isPrivate} onChange={setIsPrivate} />
                        <TextInput type="number" min={2} max={1000} value={maxParticipants} onChange={(e) => setMaxParticipants(e.target.value)} placeholder={t('dinner:create.maxParticipantsPlaceholder')} />
                        <DinnerQqFields group={qqGroup} link={qqGroupLink} onGroupChange={setQqGroup} onLinkChange={setQqGroupLink} />
                        <TextArea
                            markdown
                            aria-label={t('dinner:create.descriptionPlaceholder')}
                            value={description}
                            onChange={(e) => setDescription(e.target.value)}
                            placeholder={t('dinner:create.descriptionPlaceholder')}
                            maxLength={1200}
                            rows={5}
                            style={{
                                borderRadius: 'var(--radius-md)',
                                padding: 12
                            }}
                        />

                        {!!error && <div style={{ color: 'var(--color-danger)' }}>{error}</div>}

                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <Button type="submit" disabled={submitting}>{submitting ? t('dinner:create.submitting') : t('dinner:create.submit')}</Button>
                        </div>
                    </form>
                </div>
            </div>

        </ScrollableView>
    );
}

function DinnerProposalForm({ proposal, busy, onSave, ...pickerProps }) {
    const [places, setPlaces] = useState(() => Array.from({ length: 3 }, (_, index) => proposal?.places[index] || ''));
    const [time, setTime] = useState(() => normalizeInputDateTime(proposal?.times[0]));
    const [placeRefs, setPlaceRefs] = useState(() => Array.from({ length: 3 }, (_, index) =>
        proposal?.place_refs?.find(ref => ref.name === proposal?.places[index] && (ref.index === undefined || ref.index === index)) || null));
    const updateOption = (setter, index, value) => setter(previous => previous.map((option, i) => i === index ? value : option));

    return <form className="dinner-card dinner-form" onSubmit={event => {
        event.preventDefault();
        onSave({ places: places.map(place => place.trim()).filter(Boolean), times: time ? [toStartTime(time)] : [],
            place_refs: places.flatMap((name, index) => placeRefs[index] && name.trim() ? [{ name: name.trim(), id: placeRefs[index].id,
                index: places.slice(0, index).filter(place => place.trim()).length }] : []) });
    }}>
        <h3>{t('dinner:proposal.title')}</h3>
        <p className="dinner-meta">{t('dinner:proposal.hint')}</p>
        <div className="dinner-form">
            {places.map((place, index) => <DinnerPlaceField key={index} value={place}
                label={t('dinner:proposal.place', { number: index + 1 })}
                onChange={value => {
                    updateOption(setPlaces, index, value);
                    updateOption(setPlaceRefs, index, null);
                }} onPickMarkedPlace={picked => {
                    if (picked?.isMarked !== false && Number.isSafeInteger(Number(picked?.id)) && Number(picked.id) > 0) {
                        updateOption(setPlaceRefs, index, { name: picked.name, id: Number(picked.id) });
                    }
                }} {...pickerProps} />)}
        </div>
        <DinnerDateField value={time} onChange={setTime} label={t('dinner:proposal.time', { number: 1 })} />
        <div><Button type="submit" disabled={busy}>{busy ? t('dinner:saving') : t('dinner:proposal.save')}</Button></div>
    </form>;
}

function DinnerScheduleForm({ item, busy, onSave, selection, ...pickerProps }) {
    const [place, setPlace] = useState(item.place_name);
    const [placeRef, setPlaceRef] = useState(() => (item.place_id ? { id: item.place_id, name: item.place_name } : null));
    const [time, setTime] = useState(normalizeInputDateTime(item.start_time));
    useEffect(() => {
        if (selection?.place !== undefined) {
            setPlace(selection.place);
            setPlaceRef(selection.placeId ? { id: selection.placeId, name: selection.place } : null);
        }
        if (selection?.time !== undefined) setTime(normalizeInputDateTime(selection.time));
    }, [selection]);

    return <form className="dinner-card dinner-form" onSubmit={event => {
        event.preventDefault();
        onSave({
            place_name: place,
            // 不带 place_id 且地点名没变时后端保留原关联，改了名就清掉
            ...(placeRef && placeRef.name === String(place || '').trim() ? { place_id: placeRef.id } : {}),
            start_time: time === normalizeInputDateTime(item.start_time) ? item.start_time : toStartTime(time)
        });
    }}>
        <h3>{t('dinner:schedule.title')}</h3>
        <DinnerPlaceField value={place} onChange={value => { setPlace(value); setPlaceRef(null); }}
            onPickMarkedPlace={picked => setPlaceRef(markedPlaceRef(picked))} label={t('dinner:schedule.place')} {...pickerProps} />
        <DinnerDateField value={time} onChange={setTime} label={t('dinner:schedule.time')} />
        <div><Button type="submit" disabled={busy}>{busy ? t('dinner:saving') : t('dinner:schedule.save')}</Button></div>
    </form>;
}

/** 发起人的 QQ 群与可见范围：改 QQ 群、清除旧联系方式、私密改为公开（不能改回私密） */
function DinnerOrganizerSettings({ item, busy, onSave }) {
    const confirm = useConfirm();
    const [group, setGroup] = useState(item.qq_group || '');
    const [link, setLink] = useState(item.qq_group_link || '');
    const [error, setError] = useState('');
    useEffect(() => { setGroup(item.qq_group || ''); setLink(item.qq_group_link || ''); }, [item.qq_group, item.qq_group_link]);

    return <form className="dinner-card dinner-form" onSubmit={event => {
        event.preventDefault();
        const qq = validateQqGroupFields(group, link);
        if (qq.error) { setError(QQ_ERRORS[qq.error]()); return; }
        setError('');
        onSave({ qq_group: qq.group || '', qq_group_link: qq.link || '' }, t('dinner:qq.saved'));
    }}>
        <h3>{t('dinner:qq.title')}</h3>
        <DinnerQqFields group={group} link={link} onGroupChange={setGroup} onLinkChange={setLink} />
        {!!error && <p role="alert" className="dinner-error">{error}</p>}
        <div className="dinner-actions">
            <Button type="submit" disabled={busy}>{busy ? t('dinner:saving') : t('dinner:qq.save')}</Button>
            {!!item.contact_info && <Button variant="secondary" disabled={busy}
                onClick={() => onSave({ contact_info: '' }, t('dinner:detail.contactCleared'))}>{t('dinner:detail.clearContact')}</Button>}
            {item.visibility === 'private' && <Button variant="secondary" disabled={busy} onClick={async () => {
                if (await confirm(t('dinner:detail.confirmMakePublic'))) onSave({ visibility: 'public' }, t('dinner:detail.madePublic'));
            }}>{t('dinner:detail.makePublic')}</Button>}
        </div>
    </form>;
}

/** 一份提案下的评论：默认显示最新几条，可以就地展开；能评论的人有输入框，出错就在输入框下面提示 */
function DinnerComments({ member, canComment, busy, onSend, onDelete }) {
    const comments = member.proposal.comments || [];
    const [expanded, setExpanded] = useState(false);
    const [draft, setDraft] = useState('');
    const [error, setError] = useState('');
    const shown = visibleDinnerComments(comments, expanded);
    const proposer = member.username || t('dinner:anonymous');

    const submit = async event => {
        event.preventDefault();
        if (busy) return;
        const problem = dinnerCommentErrorText(draft);
        if (problem) { setError(problem); return; }
        setError('');
        const result = await onSend(member, normalizeDinnerComment(draft));
        if (result?.ok) setDraft('');
        else if (result?.message) setError(result.message);
    };

    if (!comments.length && !canComment) return null;
    return <div className="dinner-stack dinner-comments">
        {!!comments.length && <h5>{t('dinner:comments.title', { count: comments.length })}</h5>}
        {!!comments.length && <ul className="dinner-comment-list">
            {shown.map(comment => {
                const author = comment.author?.username || t('dinner:anonymous');
                return <li className="dinner-comment" key={comment.id}>
                    <p>{tx('dinner:comments.line', { name: <strong>{author}</strong>, content: comment.content })}</p>
                    <div className="dinner-comment-meta">
                        <span className="dinner-meta dinner-caption">{formatDinnerCommentTime(comment.created_at)}</span>
                        {comment.can_delete && <Button variant="plain" className="dinner-comment-delete" disabled={busy}
                            aria-label={t('dinner:comments.deleteLabel', { name: author })}
                            onClick={() => onDelete(comment)}>{t('dinner:comments.delete')}</Button>}
                    </div>
                </li>;
            })}
        </ul>}
        {comments.length > shown.length && <Button variant="plain" className="dinner-comments-more" onClick={() => setExpanded(true)}>
            {t('dinner:comments.showAll', { count: comments.length })}
        </Button>}
        {canComment && <form className="dinner-comment-form" onSubmit={submit}>
            <TextInput value={draft} maxLength={DINNER_COMMENT_INPUT_MAX} placeholder={t('dinner:comments.placeholder')}
                aria-label={t('dinner:comments.inputLabel', { name: proposer })} aria-invalid={error ? true : undefined}
                onChange={event => { setDraft(event.target.value); if (error) setError(''); }}
                // 中文输入法按回车确认候选词时不发送
                onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }} />
            <Button type="submit" disabled={busy || !draft.trim()}>{t('dinner:comments.send')}</Button>
        </form>}
        {!!error && <p role="alert" className="dinner-error">{error}</p>}
    </div>;
}

/** 加入者下面的成员提案：每份提案平铺（地点、时间、评论），发起人在每一行右边采用 */
function DinnerProposals({ item, canJoin, commentBusy, onOpenPlace, onAdopt, onSendComment, onDeleteComment }) {
    const mode = dinnerProposalsMode(item, { canJoin });
    if (mode === 'hidden') return null;
    const members = proposalMembers(item);
    const canAdopt = item.is_organizer && !item.is_ended;
    return <section className="dinner-card dinner-form" aria-labelledby="dinner-proposals-title">
        <h3 id="dinner-proposals-title">{t('dinner:proposal.suggested')}</h3>
        {mode === 'membersOnly' && <p className="dinner-meta">{t('dinner:proposal.membersOnly')}</p>}
        {mode === 'list' && !members.length && <p className="dinner-meta">{t('dinner:proposal.empty')}</p>}
        {mode === 'list' && members.map(member => {
            const { proposal } = member;
            const title = t('dinner:detail.memberProposal', { name: member.username || t('dinner:anonymous') });
            return <article className="dinner-proposal dinner-stack" key={member.id} id={dinnerProposalAnchor(member.id)} aria-label={title}>
                <h4>{title}</h4>
                {!!proposal.places.length && <div className="dinner-stack">
                    <h5>{t('dinner:proposal.places')}</h5>
                    {proposal.places.map((place, index) => {
                        // 地图选中的站内地点：店名本身就是链接，回地图打开这家店
                        const ref = proposal.place_refs?.find(entry => entry.index === index);
                        return <div className="dinner-proposal-row" key={index}>
                            {ref && onOpenPlace ? <Button variant="plain" className="dinner-place-link"
                                aria-label={t('dinner:proposal.openPlace', { name: place })}
                                onClick={() => onOpenPlace(ref.id, { dinnerId: item.id, proposal: member.id })}>{place}</Button> : <p>{place}</p>}
                            {canAdopt && <Button onClick={() => onAdopt({ place, placeId: ref?.id })}>{t('dinner:proposal.usePlace')}</Button>}
                        </div>;
                    })}
                </div>}
                {!!proposal.times.length && <div className="dinner-stack">
                    <h5>{t('dinner:proposal.times')}</h5>
                    {proposal.times.map(time => <div className="dinner-proposal-row" key={time}>
                        <p>{formatDateTime(time)}</p>
                        {canAdopt && <Button onClick={() => onAdopt({ time })}>{t('dinner:proposal.useTime')}</Button>}
                    </div>)}
                </div>}
                <DinnerComments member={member} canComment={item.can_comment} busy={commentBusy}
                    onSend={onSendComment} onDelete={onDeleteComment} />
            </article>;
        })}
    </section>;
}

export function DinnerDetailPage({ backendUrl, dinnerId, dinnerKey = '', initialProposal = '', token, currentUserId, isAdmin, onBackList, onGoHome, onRequireAuth, onOpenPlace, onOpenMemory, onOpenFeedback, mapPicker }) {
    const confirm = useConfirm();
    const showTip = useTips();
    const session = useRef(null);
    const [item, setItem] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [actionError, setActionError] = useState('');
    const [scrollTarget, setScrollTarget] = useState('');
    const [scheduleSelection, setScheduleSelection] = useState(null);
    const [retry, setRetry] = useState(0);
    const [busy, setBusy] = useState(false);
    const [commentBusy, setCommentBusy] = useState(false);
    // 从提案里的地点回来时，详情读完后滚到那份提案；只用一次
    const pendingProposal = useRef(initialProposal);

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        session.current = signal;
        setLoading(true);
        setBusy(false);
        setCommentBusy(false);
        setError('');
        setActionError('');
        setScrollTarget('');
        setScheduleSelection(null);
        fetchDinnerById(backendUrl, dinnerId, { token, signal, key: dinnerKey }).then(data => {
            if (signal.aborted) return;
            setItem(data);
            if (pendingProposal.current) {
                setScrollTarget(pendingProposal.current);
                pendingProposal.current = '';
                removeQueryParams([DINNER_PROPOSAL_PARAM]);
            }
        }).catch(e => {
            // 私密聚餐没有密钥时后端也回 404：提示可能需要分享链接
            if (!signal.aborted) setError(e.status === 404 ? t('dinner:detail.notFound') : (e.message || t('dinner:loadFailed')));
        }).finally(() => {
            if (!signal.aborted) setLoading(false);
        });
        return () => controller.abort();
    }, [backendUrl, dinnerId, dinnerKey, token, retry]);

    // 提案渲染出来以后再滚过去；提案已经撤回（找不到）就不滚
    useEffect(() => {
        if (!scrollTarget || loading || !item) return;
        document.getElementById(dinnerProposalAnchor(scrollTarget))?.scrollIntoView({ block: 'start' });
        setScrollTarget('');
    }, [scrollTarget, loading, item]);

    // 私密聚餐：成员从详情拿到密钥，拿着链接打开的人用链接里的密钥
    const isPrivate = item?.visibility === 'private';
    const shareKey = isPrivate ? (item.share_key || dinnerKey) : '';
    // 管理员从举报链接（不带密钥）打开别人的私密聚餐：没有密钥就不能加入，也给不出能打开的分享链接
    const canShare = !isPrivate || !!shareKey;
    const canJoin = canShare || !!item?.is_joined;
    const shareUrl = item ? buildShareUrl(item.id, backendUrl, shareKey) : '';
    const shareText = item ? t('dinner:detail.shareText', {
        creator: item.creator_name || t('dinner:anonymous'),
        place: item.place_name ? t('dinner:detail.sharePlace', { place: item.place_name }) : '', url: shareUrl
    }) : '';
    // 只有标题、说明和提案评论显示译文；分享、举报和提案操作用 item
    const translation = useContentTranslation({
        backendUrl, token, object: item ? { kind: 'dinner', id: item.id, key: dinnerKey } : null, texts: dinnerTexts(item)
    });
    const shown = translateDinner(translation, item);
    const pickerProps = { backendUrl, token, onRequireAuth, mapPicker };
    const canDelete = !!(item && token && ((currentUserId && item.creator_id === String(currentUserId)) || isAdmin));

    const change = async (action, { confirmText, success } = {}) => {
        if (!token) { onRequireAuth?.(); return; }
        const signal = session.current;
        if (busy || !signal || signal.aborted) return;
        setBusy(true);
        setActionError('');
        try {
            if (confirmText && !await confirm(confirmText, { destructive: true })) return;
            if (signal.aborted) return;
            const updated = await action();
            if (signal.aborted) return;
            if (updated?.id && !updated.success) setItem(updated);
            success?.();
        } catch (e) {
            if (!signal.aborted) setActionError(e.message || t('dinner:updateFailed'));
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    };

    // 评论与其他表单分开占用：发评论不锁住安排、提案表单；错误交回给那份提案的输入框
    const sendComment = async (member, content) => {
        if (!token) { onRequireAuth?.(); return { ok: false }; }
        const signal = session.current;
        if (commentBusy || !signal || signal.aborted) return { ok: false };
        setCommentBusy(true);
        try {
            const updated = await postDinnerComment(backendUrl, token, item.id, member.id, content, { key: dinnerKey });
            if (!signal.aborted) setItem(updated);
            return { ok: !signal.aborted };
        } catch (e) {
            return { ok: false, message: signal.aborted ? '' : (e.message || t('dinner:updateFailed')) };
        } finally {
            if (!signal.aborted) setCommentBusy(false);
        }
    };

    const removeComment = async comment => {
        const signal = session.current;
        if (!token || commentBusy || !signal || signal.aborted) return;
        setCommentBusy(true);
        try {
            if (!await confirm(t('dinner:comments.confirmDelete'), { destructive: true, confirmLabel: t('dinner:comments.delete') }) || signal.aborted) return;
            const updated = await deleteDinnerComment(backendUrl, token, item.id, comment.id);
            if (signal.aborted) return;
            setItem(updated);
            showTip(t('dinner:comments.deleted'));
        } catch (e) {
            if (!signal.aborted) showTip(e.message || t('dinner:updateFailed'));
        } finally {
            if (!signal.aborted) setCommentBusy(false);
        }
    };

    const adopt = selection => {
        setScheduleSelection(selection);
        showTip(t('dinner:proposal.adopted'));
    };

    return <ScrollableView as="main" className="dinner-page">
        <div className="dinner-content dinner-list">
            <DinnerPageHeader title={t('dinner:detail.title')} onBackList={onBackList} onGoHome={onGoHome} />
            {loading && <p role="status" className="dinner-meta">{t('dinner:detail.loading')}</p>}
            {error && <div className="dinner-actions">
                <p role="alert" className="dinner-error">{error}</p>
                {!token && <Button onClick={() => onRequireAuth?.()}>{t('auth:panel.login')}</Button>}
                <Button variant="secondary" onClick={() => setRetry(value => value + 1)}>{t('common:action.retry')}</Button>
            </div>}
            {!loading && !error && item && <>
                <section className="dinner-card dinner-stack">
                    <div className="dinner-title-row">
                        <h2>{shown.title}</h2><DinnerPrivateBadge item={item} />
                        {!!onOpenFeedback && <Button variant="plain" className="dinner-report"
                            aria-label={t('dinner:detail.reportLabel', { title: item.title })}
                            onClick={() => onOpenFeedback(dinnerReportPrefill(item))}>{t('dinner:detail.report')}</Button>}
                    </div>
                    <TranslateToggle translation={translation} />
                    <DinnerSummary item={item} detail />
                    {!!item.description && <Markdown text={shown.description} className="dinner-description" />}
                    <p className="dinner-meta">
                        {item.max_participants
                            ? t('dinner:detail.participantsLimited', { count: item.participant_count, max: item.max_participants })
                            : t('dinner:detail.participants', { count: item.participant_count })}
                    </p>
                    <DinnerQqGroup item={item} showTip={showTip} />
                    {!!item.contact_info && <p className="dinner-meta">{t('dinner:detail.contactLine', { contact_info: item.contact_info })}</p>}
                    {!item.is_ended && !item.is_organizer && canJoin && <div>
                        {item.is_joined ? <Button variant="secondary" disabled={busy} onClick={() => change(
                            () => setDinnerParticipation(backendUrl, token, item.id, false),
                            { confirmText: t('dinner:detail.confirmLeave') }
                        )}>{t('dinner:detail.leave')}</Button> : <>
                            {item.max_participants && item.participant_count >= item.max_participants
                                ? <span className="dinner-meta">{t('dinner:detail.full')}</span>
                                : <Button disabled={busy} onClick={() => change(() => setDinnerParticipation(backendUrl, token, item.id, true, { key: dinnerKey }))}>{t('dinner:detail.join')}</Button>}
                        </>}
                    </div>}
                </section>
                {!!onOpenMemory && <DinnerMemoriesSection item={item} onOpenCard={() => onOpenMemory('card', item.id)}
                    onOpenAlbum={() => onOpenMemory('album', item.id, { key: dinnerKey })} />}
                <section className="dinner-card dinner-form">
                    <h3>{t('dinner:detail.members')}</h3>
                    <ul className="dinner-members">
                        {item.members.map(member => <li className="dinner-member" key={member.id}>
                            <img className="dinner-avatar" src={resolveAvatarUrl(member, backendUrl, { defaultUrl: defaultAvatar })}
                                alt="" onError={event => { event.currentTarget.onerror = null; event.currentTarget.src = defaultAvatar; }} />
                            <div className="dinner-member-name">
                                <span>{member.username || t('dinner:anonymous')}</span>
                                {member.is_organizer && <span className="dinner-organizer-badge">{t('dinner:detail.organizer')}</span>}
                            </div>
                        </li>)}
                    </ul>
                </section>
                <DinnerProposals item={shown} canJoin={canJoin} commentBusy={commentBusy} onOpenPlace={onOpenPlace}
                    onAdopt={adopt} onSendComment={sendComment} onDeleteComment={removeComment} />
                {!item.is_ended && !item.accept_proposals && <p className="dinner-meta">{t('dinner:proposal.closed')}</p>}
                {!item.is_ended && item.accept_proposals && item.is_joined && !item.is_organizer && <DinnerProposalForm
                    {...pickerProps}
                    proposal={item.my_proposal} busy={busy} onSave={proposal => {
                        // 清空提案会把这份提案下的评论一起删掉：有评论时先确认
                        const comments = !proposal.places.length && !proposal.times.length ? ownProposalCommentCount(item, currentUserId) : 0;
                        return change(
                            () => saveDinnerProposal(backendUrl, token, item.id, proposal),
                            {
                                confirmText: comments ? t('dinner:proposal.confirmClear', { count: comments }) : undefined,
                                success: () => showTip(t('dinner:proposal.saved'))
                            }
                        );
                    }} />}
                {!item.is_ended && item.is_organizer && <DinnerScheduleForm {...pickerProps} selection={scheduleSelection} item={item} busy={busy} onSave={schedule => change(
                    () => saveDinnerSchedule(backendUrl, token, item.id, schedule),
                    { success: () => showTip(t('dinner:schedule.saved')) }
                )} />}
                {!item.is_ended && item.is_organizer && <DinnerOrganizerSettings item={item} busy={busy} onSave={(changes, message) => change(
                    () => saveDinnerSchedule(backendUrl, token, item.id, changes),
                    { success: () => showTip(message) }
                )} />}
                {actionError && <p role="alert" className="dinner-error">{actionError}</p>}
                {(canShare || canDelete) && <section className="dinner-card dinner-form">
                    {canShare && <>
                        <h3>{t('dinner:detail.shareTitle')}</h3>
                        {isPrivate && <p className="dinner-field-hint">{t('dinner:detail.privateShareHint')}</p>}
                        <a className="dinner-link" href={shareUrl} target="_blank" rel="noreferrer">{t('dinner:detail.openSharePage')}</a>
                    </>}
                    <div className="dinner-actions">
                        {canShare && <Button variant="secondary" onClick={async () => showTip((await copyText(shareText))
                            ? t('dinner:detail.linkCopied') : t('dinner:detail.copyFailed'))}>{t('dinner:detail.copyLink')}</Button>}
                        {canDelete && <Button variant="destructive" disabled={busy} onClick={() => change(
                            () => deleteDinner(backendUrl, token, item.id),
                            { confirmText: t('dinner:detail.confirmDelete'), success: () => { showTip(t('dinner:detail.deleted')); onBackList?.(); } }
                        )}>{t('dinner:detail.delete')}</Button>}
                    </div>
                </section>}
            </>}
        </div>
    </ScrollableView>;
}

export function parseDinnerIdFromPath(pathname) {
    const m = String(pathname || '').match(/^\/dinners\/(\d+)(?:\/)?$/);
    return m ? Number(m[1]) : null;
}

export function isDinnerPath(pathname) {
    // 纪念卡与相册（/dinners/:id/card、/dinners/:id/album）也是聚餐页面
    return /^\/dinners(?:\/new|\/\d+(?:\/(?:card|album))?)?\/?$/.test(String(pathname || ''));
}
