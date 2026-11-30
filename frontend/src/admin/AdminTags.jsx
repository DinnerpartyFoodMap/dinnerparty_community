import React, { useEffect, useState } from 'react';
import Button from '../components/primitives/Button';
import TextInput from '../components/forms/TextInput';
import StateMessage from '../components/feedback/StateMessage';
import { useTips } from '../components/feedback/Tips';
import { useConfirm } from '../components/feedback/Confirm';
import { useAuth } from '../auth/AuthContext';
import { TASTE_AXES, axisLabel } from '../profile/tasteAxes';
import { t } from '../i18n/index.js';
import { TAG_STATUS_TABS, decisionsFor, previewText, tagSubtitle, tagTabTitle } from './adminTagsModel.js';

// 标签管理（后端 /admin/tags*，权限 manage_tags，只有幽幽子、妖梦；说明见 backend modules/admin/doc/README.md）：
// 待审的新词、公开标签、只作搜索词、已并入、屏蔽五个分栏；每个决定先预览影响（改几家店的标签、几家的口味轴、几家要重抽搜索档案）再确认。
// 「按词查店」分栏管理每家店的搜索词（删掉的词后台不会再加回来）。
const TERMS_TAB = 'terms';

function axesEqual(left, right) {
    return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

export default function AdminTags({ backendUrl }) {
    const { token, onRequireAuth } = useAuth();
    const showTip = useTips();
    const confirm = useConfirm();
    const [tab, setTab] = useState('pending');
    const [query, setQuery] = useState('');
    const [submittedQuery, setSubmittedQuery] = useState('');
    const [page, setPage] = useState(1);
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [axesDrafts, setAxesDrafts] = useState({});
    const [mergeDrafts, setMergeDrafts] = useState({});
    const [publicNames, setPublicNames] = useState([]);
    const [busyId, setBusyId] = useState(null);
    const [reload, setReload] = useState(0);
    const [creating, setCreating] = useState({ name: '', axes: [], common: false });
    const [termForm, setTermForm] = useState({ placeId: '', term: '' });

    async function request(path, options = {}) {
        const res = await fetch(`${backendUrl}${path}`, {
            ...options,
            headers: { Authorization: `Bearer ${token}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers }
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (res.status === 401) onRequireAuth?.();
            throw new Error(body.error || t('admin:tags.requestFailed'));
        }
        return body;
    }

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setLoadError('');
        const params = new URLSearchParams({ page: String(page) });
        if (submittedQuery) params.set('q', submittedQuery);
        const path = tab === TERMS_TAB ? `/admin/search-terms?${params}` : `/admin/tags?${params}&status=${tab}`;
        request(path)
            .then((body) => { if (!cancelled) { setData(body); setAxesDrafts({}); setMergeDrafts({}); } })
            .catch((error) => { if (!cancelled) setLoadError(error.message); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tab, page, submittedQuery, reload, backendUrl, token]);

    // 「并入…」的目标只能是公开标签（GET /categories 只返回公开的）
    useEffect(() => {
        let cancelled = false;
        fetch(`${backendUrl}/categories`).then((res) => res.json()).then((list) => {
            if (!cancelled && Array.isArray(list)) setPublicNames(list.map((item) => item.name));
        }).catch(() => { /* 输入框没有候选，照样可以手填 */ });
        return () => { cancelled = true; };
    }, [backendUrl, reload]);

    // 换分栏先清掉旧数据：「按词查店」与标签分栏的条目结构不同，不能拿旧条目按新分栏渲染
    const switchTab = (next) => {
        if (next === tab) return;
        setData(null);
        setTab(next);
        setPage(1);
    };

    // 先预览、确认后执行；body 为 { status, target_id?, keep_as_term?, axes? } 或只有 { axes }
    const decide = async (item, body, { destructive = false } = {}) => {
        setBusyId(item.id);
        try {
            const preview = await request(`/admin/tags/${item.id}/preview`, { method: 'POST', body: JSON.stringify(body) });
            const ok = await confirm(previewText(item, body, preview), { destructive, confirmLabel: t('admin:tags.confirm') });
            if (!ok) return;
            await request(`/admin/tags/${item.id}/decision`, { method: 'POST', body: JSON.stringify(body) });
            showTip(t('admin:tags.done'));
            setReload((value) => value + 1);
        } catch (error) {
            showTip(error.message);
        } finally {
            setBusyId(null);
        }
    };

    const runDecision = (item, decision) => {
        const axes = axesDrafts[item.id] ?? item.axes;
        if (decision.status === 'merged') {
            const draft = mergeDrafts[item.id] || {};
            const targetName = String(draft.target || '').trim();
            const target = publicNames.find((name) => name.toLowerCase() === targetName.toLowerCase());
            if (!target) { showTip(t('admin:tags.mergeTargetMissing')); return; }
            resolveTargetId(target).then((id) => {
                if (!id) { showTip(t('admin:tags.mergeTargetMissing')); return; }
                decide(item, { status: 'merged', target_id: id, keep_as_term: draft.keep !== false }, decision);
            });
            return;
        }
        // 待审转公开时口味轴必填：没勾就是“不属于六类”
        const body = { status: decision.status };
        if (decision.status === 'public' && (item.status === 'pending' || !axesEqual(axes, item.axes))) body.axes = axes ?? [];
        decide(item, body, decision);
    };

    // 目标标签的 id：按名字查公开分栏
    async function resolveTargetId(name) {
        try {
            const body = await request(`/admin/tags?${new URLSearchParams({ status: 'public', q: name })}`);
            return (body.items || []).find((row) => row.name.toLowerCase() === name.toLowerCase())?.id ?? null;
        } catch (error) {
            showTip(error.message);
            return null;
        }
    }

    const toggleAxis = (item, axis) => {
        const current = axesDrafts[item.id] ?? item.axes ?? [];
        const next = current.includes(axis) ? current.filter((value) => value !== axis) : [...current, axis];
        setAxesDrafts((value) => ({ ...value, [item.id]: TASTE_AXES.filter((key) => next.includes(key)) }));
    };

    const toggleCommon = async (item) => {
        setBusyId(item.id);
        try {
            await request(`/admin/tags/${item.id}`, { method: 'PUT', body: JSON.stringify({ is_common: !item.is_common }) });
            setReload((value) => value + 1);
        } catch (error) {
            showTip(error.message);
        } finally {
            setBusyId(null);
        }
    };

    const createTag = async (event) => {
        event.preventDefault();
        const name = creating.name.trim();
        if (!name) return;
        try {
            await request('/admin/tags', { method: 'POST', body: JSON.stringify({ name, axes: creating.axes, is_common: creating.common }) });
            showTip(t('admin:tags.created', { name }));
            setCreating({ name: '', axes: [], common: false });
            setReload((value) => value + 1);
        } catch (error) {
            showTip(error.message);
        }
    };

    const removeTerm = async (term, place) => {
        if (!(await confirm(t('admin:tags.terms.confirmRemove', { term, name: place.name }), { destructive: true, confirmLabel: t('common:action.delete') }))) return;
        try {
            await request(`/admin/places/${encodeURIComponent(place.place_id)}/search-terms/${encodeURIComponent(term)}`, { method: 'DELETE' });
            showTip(t('admin:tags.terms.removed'));
            setReload((value) => value + 1);
        } catch (error) {
            showTip(error.message);
        }
    };

    const addTerm = async (event) => {
        event.preventDefault();
        const placeId = termForm.placeId.trim();
        const term = termForm.term.trim();
        if (!placeId || !term) return;
        try {
            await request(`/admin/places/${encodeURIComponent(placeId)}/search-terms`, { method: 'POST', body: JSON.stringify({ term }) });
            showTip(t('admin:tags.terms.added', { term }));
            setTermForm({ placeId: '', term: '' });
            setReload((value) => value + 1);
        } catch (error) {
            showTip(error.message);
        }
    };

    const items = data?.items || [];
    const counts = data?.counts || {};
    const totalPages = data ? Math.max(1, Math.ceil((data.total || 0) / (data.page_size || 30))) : 1;
    const axesBoxes = (value, onToggle, label) => (
        <div role="group" aria-label={label} style={{ display: 'flex', flexWrap: 'wrap', gap: 10, margin: '6px 0' }}>
            {TASTE_AXES.map((axis) => (
                <label key={axis} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13 }}>
                    <input type="checkbox" checked={(value || []).includes(axis)} onChange={() => onToggle(axis)} />
                    {axisLabel(axis)}
                </label>
            ))}
        </div>
    );

    return (
        <div>
            <h3 style={{ margin: '0 0 6px' }}>{t('admin:tags.title')}</h3>
            <p style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--color-text-secondary)' }}>{t('admin:tags.intro')}</p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                {[...TAG_STATUS_TABS, TERMS_TAB].map((id) => (
                    <Button key={id} onClick={() => switchTab(id)} aria-pressed={tab === id}
                        style={tab === id ? { fontWeight: 700 } : { background: 'transparent', color: 'var(--color-text-primary)', border: '1px solid var(--color-border)' }}>
                        {tagTabTitle(id, counts)}
                    </Button>
                ))}
                <form onSubmit={(event) => { event.preventDefault(); setSubmittedQuery(query.trim()); setPage(1); }} style={{ display: 'flex', gap: 6 }}>
                    <TextInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('admin:tags.searchPlaceholder')} style={{ width: 180 }} />
                    <Button type="submit">{t('admin:tags.search')}</Button>
                </form>
            </div>

            {tab === 'public' && (
                <form onSubmit={createTag} style={{ padding: 10, marginBottom: 10, border: '1px dashed var(--color-border)', borderRadius: 'var(--radius-sm)' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                        <TextInput value={creating.name} maxLength={16} onChange={(event) => setCreating((value) => ({ ...value, name: event.target.value }))} placeholder={t('admin:tags.create.placeholder')} style={{ width: 180 }} />
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13 }}>
                            <input type="checkbox" checked={creating.common} onChange={() => setCreating((value) => ({ ...value, common: !value.common }))} />
                            {t('admin:tags.common')}
                        </label>
                        <Button type="submit" disabled={!creating.name.trim()}>{t('admin:tags.create.submit')}</Button>
                    </div>
                    {axesBoxes(creating.axes, (axis) => setCreating((value) => ({
                        ...value, axes: TASTE_AXES.filter((key) => (value.axes.includes(axis) ? value.axes.filter((item) => item !== axis) : [...value.axes, axis]).includes(key))
                    })), t('admin:tags.axesLabel'))}
                </form>
            )}

            {tab === TERMS_TAB && (
                <form onSubmit={addTerm} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                    <TextInput value={termForm.placeId} inputMode="numeric" onChange={(event) => setTermForm((value) => ({ ...value, placeId: event.target.value }))} placeholder={t('admin:tags.terms.placeId')} style={{ width: 110 }} />
                    <TextInput value={termForm.term} maxLength={16} onChange={(event) => setTermForm((value) => ({ ...value, term: event.target.value }))} placeholder={t('admin:tags.terms.term')} style={{ width: 160 }} />
                    <Button type="submit" disabled={!termForm.placeId.trim() || !termForm.term.trim()}>{t('admin:tags.terms.add')}</Button>
                </form>
            )}

            {loading && <StateMessage kind="loading">{t('admin:tags.loading')}</StateMessage>}
            {loadError && <StateMessage kind="error">{loadError}</StateMessage>}
            {!loading && !loadError && !items.length && <StateMessage>{t('admin:tags.empty')}</StateMessage>}

            {tab === TERMS_TAB ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {items.map((item) => (
                        <div key={item.term} style={{ padding: 10, border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)' }}>
                            <strong>{item.term}</strong>
                            <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--color-text-secondary)' }}>{t('admin:tags.placeCount', { count: item.count })}</span>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                                {(item.places || []).map((place) => (
                                    <Button key={place.place_id} onClick={() => removeTerm(item.term, place)} title={t('admin:tags.terms.remove')}>
                                        {t('admin:tags.terms.placeChip', { name: place.name, id: place.place_id })}
                                    </Button>
                                ))}
                            </div>
                        </div>
                    ))}
                </div>
            ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {items.map((item) => {
                        const axes = axesDrafts[item.id] ?? item.axes;
                        const axesChanged = axesDrafts[item.id] !== undefined && !axesEqual(axesDrafts[item.id], item.axes);
                        const merge = mergeDrafts[item.id] || { target: '', keep: true };
                        const showAxes = !item.system && ['pending', 'public', 'search'].includes(item.status);
                        const busy = busyId === item.id;
                        return (
                            <div key={item.id} style={{ padding: 10, border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)' }}>
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline' }}>
                                    <strong>{item.name}</strong>
                                    <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{tagSubtitle(item)}</span>
                                </div>
                                {showAxes && axesBoxes(axes, (axis) => toggleAxis(item, axis), t('admin:tags.axesFor', { name: item.name }))}
                                {item.system ? (
                                    <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>{t('admin:tags.systemTag')}</div>
                                ) : (
                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                                        {item.status === 'public' && axesChanged && (
                                            <Button onClick={() => decide(item, { axes })} disabled={busy}>{t('admin:tags.action.saveAxes')}</Button>
                                        )}
                                        {decisionsFor(item).map((decision) => (
                                            <Button key={decision.status} onClick={() => runDecision(item, decision)} disabled={busy}
                                                variant={decision.destructive ? 'destructive' : 'primary'}>
                                                {decision.label}
                                            </Button>
                                        ))}
                                        {item.status === 'public' && (
                                            <Button onClick={() => toggleCommon(item)} disabled={busy}>
                                                {item.is_common ? t('admin:tags.action.uncommon') : t('admin:tags.action.common')}
                                            </Button>
                                        )}
                                    </div>
                                )}
                                {!item.system && item.status !== 'blocked' && (
                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 8 }}>
                                        <TextInput list={`fm-admin-tag-targets`} value={merge.target} maxLength={16}
                                            onChange={(event) => setMergeDrafts((value) => ({ ...value, [item.id]: { ...merge, target: event.target.value } }))}
                                            placeholder={t('admin:tags.mergePlaceholder')} style={{ width: 160 }} />
                                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13 }}>
                                            <input type="checkbox" checked={merge.keep !== false}
                                                onChange={() => setMergeDrafts((value) => ({ ...value, [item.id]: { ...merge, keep: merge.keep === false } }))} />
                                            {t('admin:tags.keepAsTerm')}
                                        </label>
                                        <Button onClick={() => runDecision(item, { status: 'merged' })} disabled={busy || !merge.target.trim()}>{t('admin:tags.action.merge')}</Button>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
            <datalist id="fm-admin-tag-targets">
                {publicNames.map((name) => <option key={name} value={name} />)}
            </datalist>

            {data && data.total > (data.page_size || 30) && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}>
                    <Button onClick={() => setPage((value) => Math.max(1, value - 1))} disabled={page <= 1}>{t('admin:tags.prev')}</Button>
                    <span style={{ fontSize: 13 }}>{t('admin:tags.page', { page, total: totalPages })}</span>
                    <Button onClick={() => setPage((value) => Math.min(totalPages, value + 1))} disabled={page >= totalPages}>{t('admin:tags.next')}</Button>
                </div>
            )}
        </div>
    );
}
