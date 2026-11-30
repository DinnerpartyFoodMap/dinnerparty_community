import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import ScrollableView from "../../components/layout/ScrollableView";
import { getPreset } from "../../motion/presets";
import { useMotionFlags } from "../../motion/MotionProvider";
import { useConfirm } from "../../components/feedback/Confirm";
import { useTips } from "../../components/feedback/Tips";
import { useAuth } from "../../auth/AuthContext";
import useDarkMode from "../../theme/useDarkMode";
import { getThemeColor, DEFAULT_PRIMARY } from "../../theme/theme";
import "../../components/forms/field.css";
import {
    createCategory as createCategoryRecord,
    fetchCategories,
    fetchPlaceTagInfo
} from "../../api/client";
import { getCategoryLength, getMatchScore } from "../categoryMatch";
import { t } from "../../i18n/index.js";

function parseCategories(value) {
    return String(value || '')
        .split(/[,，]/)
        .map(item => item.trim())
        .filter(Boolean)
        .filter((item, index, items) => items.indexOf(item) === index);
}

function serializeCategories(categories) {
    return categories.join(', ');
}

// pending（待审）、search（只作搜索词）的词画成虚线：保存后不会显示成标签
function tagStyle(dark, themeColor, selected, hidden = false) {
    return {
        display: 'inline-flex',
        alignItems: 'center',
        height: 28,
        padding: '0 10px',
        borderRadius: 'var(--radius-full)',
        border: `1px ${hidden ? 'dashed' : 'solid'} ${selected ? 'var(--theme-secondary)' : 'var(--color-border)'}`,
        background: selected ? 'color-mix(in srgb, var(--theme-secondary) 16%, transparent)' : 'var(--color-bg-overlay)',
        color: selected ? 'var(--theme-secondary)' : 'var(--color-text-primary)',
        fontWeight: selected ? 600 : undefined,
        fontSize: 12,
        lineHeight: '28px',
        whiteSpace: 'nowrap',
        cursor: 'pointer',
        flex: '0 0 auto'
    };
}

function normalizeCategoryRecord(category) {
    return {
        ...category,
        id: category?.id == null ? null : Number(category.id),
        name: String(category?.name || '').trim(),
        is_common: !!category?.is_common
    };
}

// placeId：编辑已有地点时传入，表单下方只读显示这家店的搜索词和自己提交、还在待审的新标签（GET /places/:id/tag-info）
export default function CategorySelector({ backendUrl, token, value, onChange, placeId = null, placeholder = t('map:category.placeholder') }) {
    const dark = useDarkMode();
    const confirm = useConfirm();
    const showTip = useTips();
    const { token: contextToken } = useAuth();
    const authToken = token || contextToken;
    const rootRef = useRef(null);
    const inputRef = useRef(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [open, setOpen] = useState(false);
    const motionFlags = useMotionFlags();
    const [categories, setCategories] = useState([]);
    const [loading, setLoading] = useState(false);
    const [categoryError, setCategoryError] = useState('');
    const [creating, setCreating] = useState(false);
    // 这次输入里新建的词的状态（POST /categories 的 status）：pending / search 保存后不显示成标签
    const [wordStatus, setWordStatus] = useState({});
    const [tagInfo, setTagInfo] = useState(null);
    const themeColor = getThemeColor() || DEFAULT_PRIMARY;
    const selectedCategories = useMemo(() => parseCategories(value), [value]);
    const normalizedQuery = searchQuery.trim();

    useEffect(() => {
        if (!backendUrl || !authToken || placeId == null) {
            setTagInfo(null);
            return undefined;
        }
        let cancelled = false;
        fetchPlaceTagInfo(backendUrl, authToken, placeId)
            .then((info) => { if (!cancelled) setTagInfo(info); })
            .catch(() => { if (!cancelled) setTagInfo(null); });
        return () => { cancelled = true; };
    }, [backendUrl, authToken, placeId]);

    useEffect(() => {
        if (!backendUrl) return undefined;
        let cancelled = false;
        setLoading(true);
        setCategoryError('');
        fetchCategories(backendUrl)
            .then((items) => {
                if (cancelled) return;
                setCategories(items.map(normalizeCategoryRecord).filter(item => item.id && item.name));
            })
            .catch((error) => {
                if (cancelled) return;
                setCategoryError(error?.message || t('map:category.loadFailed'));
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => { cancelled = true; };
    }, [backendUrl]);

    const availableCategories = useMemo(() => {
        const byName = new Map(categories.map(category => [category.name, category]));
        selectedCategories.forEach((name) => {
            if (!byName.has(name)) {
                byName.set(name, { id: null, name, is_common: false, created_by: null });
            }
        });
        return [...byName.values()];
    }, [categories, selectedCategories]);

    const displayedCategories = useMemo(() => {
        if (!normalizedQuery) {
            return availableCategories
                .filter(category => category.is_common)
                .sort((left, right) => Number(left.sort_order || 0) - Number(right.sort_order || 0));
        }
        return availableCategories
            .map(category => ({ category, score: getMatchScore(category.name, normalizedQuery) }))
            .filter(item => Number.isFinite(item.score))
            .sort((left, right) => left.score - right.score || left.category.name.localeCompare(right.category.name, 'zh-CN'))
            .map(item => item.category);
    }, [availableCategories, normalizedQuery]);

    useEffect(() => {
        const handleOutsideClick = (event) => {
            if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
        };
        document.addEventListener('mousedown', handleOutsideClick);
        return () => document.removeEventListener('mousedown', handleOutsideClick);
    }, []);

    const updateCategories = (nextCategories) => {
        if (typeof onChange === 'function') onChange(serializeCategories(nextCategories));
    };

    const removeSelectedCategory = async (category) => {
        if (!confirm || !(await confirm(t('map:category.confirmDeselect', { category })))) return;
        updateCategories(selectedCategories.filter(item => item !== category));
    };

    const selectCategory = (category) => {
        if (selectedCategories.includes(category.name)) {
            removeSelectedCategory(category.name);
            return;
        }
        updateCategories([...selectedCategories, category.name]);
        setSearchQuery('');
    };

    const upsertCategory = (category) => {
        const normalized = normalizeCategoryRecord(category);
        setCategories((items) => {
            const index = items.findIndex(item => item.id === normalized.id || item.name === normalized.name);
            if (index < 0) return [...items, normalized];
            const next = [...items];
            next[index] = normalized;
            return next;
        });
        return normalized;
    };

    const createCategory = async () => {
        const categoryName = normalizedQuery.replace(/\s+/g, ' ');
        if (!categoryName || creating) return;
        if (/[,，]/.test(categoryName)) {
            showTip && showTip(t('map:category.noComma'));
            return;
        }
        if (getCategoryLength(categoryName) > 16) {
            showTip && showTip(t('map:category.tooLong'));
            return;
        }
        if (selectedCategories.includes(categoryName)) {
            showTip && showTip(t('map:category.alreadySelected'));
            return;
        }
        if (!authToken) {
            showTip && showTip(t('map:category.loginRequired'));
            return;
        }

        setCreating(true);
        try {
            let categoryResponse;
            try {
                categoryResponse = await createCategoryRecord(backendUrl, authToken, categoryName);
            } catch (error) {
                if (error?.status !== 409 || !error.similarCategories?.length) throw error;
                const similarNames = error.similarCategories.map(category => category.name).filter(Boolean);
                const shouldCreate = confirm && await confirm(
                    t('map:category.confirmSimilar', { similarNames: similarNames.join(t('map:category.similarSeparator')), categoryName })
                );
                if (!shouldCreate) {
                    showTip && showTip(t('map:category.createCancelled'));
                    return;
                }
                categoryResponse = await createCategoryRecord(
                    backendUrl,
                    authToken,
                    categoryName,
                    { allowSimilar: true }
                );
            }

            // status：public 已有标签；merged 返回的是目标标签；pending 新词待审；search 只作搜索词（老后端没有 status，按 public）
            const status = categoryResponse?.status || 'public';
            const isTag = status === 'public' || status === 'merged';
            const savedName = isTag ? upsertCategory(categoryResponse).name : String(categoryResponse?.name || categoryName);
            if (!isTag) setWordStatus((current) => ({ ...current, [savedName]: status }));
            if (!selectedCategories.includes(savedName)) updateCategories([...selectedCategories, savedName]);
            if (status === 'merged') showTip && showTip(t('map:category.mergedInto', { target: savedName }));
            else if (status === 'pending') showTip && showTip(t('map:category.pendingReview', { tag: savedName }));
            else if (status === 'search') showTip && showTip(t('map:category.searchOnly', { tag: savedName }));
            setSearchQuery('');
            setOpen(true);
            window.setTimeout(() => inputRef.current?.focus(), 0);
        } catch (error) {
            if (error?.code === 'blocked_tag') {
                showTip && showTip(t('map:category.blocked', { tag: categoryName }));
                return;
            }
            showTip && showTip(error?.message || t('map:category.createFailed'));
        } finally {
            setCreating(false);
        }
    };

    const handleKeyDown = (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            createCategory();
        } else if (event.key === 'Escape' && open) {
            // 只收起分类下拉，不连带关闭所在的表单浮层
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            inputRef.current?.blur();
        }
    };

    const dropdownPreset = getPreset('dropdown', motionFlags);

    return (
        <div ref={rootRef} style={{ position: 'relative' }}>
            {/* 外框与输入框一致（field.css）：平时中性边框，里面的输入框聚焦时主题色；整块都能点进输入 */}
            <div
                role="group"
                aria-label={t('map:category.ariaLabel')}
                className="fm-field fm-field--group"
                onClick={() => {
                    setOpen(true);
                    inputRef.current?.focus();
                }}
                style={{
                    width: '100%',
                    minHeight: 44,
                    padding: '4px 10px',
                    boxSizing: 'border-box',
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 6,
                    borderRadius: 'var(--radius-md)',
                    cursor: 'text'
                }}
            >
                {selectedCategories.map(category => {
                    const status = wordStatus[category];
                    const label = status === 'pending' ? t('map:category.chipPending', { tag: category })
                        : status === 'search' ? t('map:category.chipSearch', { tag: category }) : category;
                    return (
                        <button
                            key={category}
                            type="button"
                            aria-pressed="true"
                            title={t('map:category.deselect', { category })}
                            onClick={(event) => {
                                event.stopPropagation();
                                removeSelectedCategory(category);
                            }}
                            style={tagStyle(dark, themeColor, true, Boolean(status))}
                        >
                            {label}
                        </button>
                    );
                })}
                <input
                    ref={inputRef}
                    type="search"
                    value={searchQuery}
                    maxLength={16}
                    placeholder={placeholder}
                    aria-label={t('map:category.inputAriaLabel')}
                    disabled={creating}
                    onFocus={() => setOpen(true)}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    onKeyDown={handleKeyDown}
                    style={{
                        flex: '1 1 100px',
                        minWidth: 100,
                        height: 34,
                        padding: 0,
                        border: 0,
                        outline: 'none',
                        background: 'transparent',
                        color: 'var(--color-text-primary)',
                        fontSize: 15
                    }}
                />
            </div>

            {tagInfo && (tagInfo.searchTerms.length > 0 || tagInfo.pendingTags.length > 0) && (
                <div style={{ marginTop: 6, display: 'grid', gap: 2, color: 'var(--color-text-secondary)', fontSize: 12, lineHeight: 1.5 }}>
                    {tagInfo.searchTerms.length > 0 && (
                        <div>{t('map:category.searchTermsLine', { terms: tagInfo.searchTerms.join(t('map:category.listJoiner')) })}</div>
                    )}
                    {tagInfo.pendingTags.length > 0 && (
                        <div>{t('map:category.pendingLine', { tags: tagInfo.pendingTags.join(t('map:category.listJoiner')) })}</div>
                    )}
                </div>
            )}

            <AnimatePresence>
            {open && (
                <motion.div
                    key="category-dropdown"
                    initial={dropdownPreset.initial}
                    animate={dropdownPreset.animate}
                    exit={dropdownPreset.exit}
                    style={{
                    position: 'absolute',
                    top: 'calc(100% + 5px)',
                    left: 0,
                    width: '100%',
                    zIndex: 20,
                    overflow: 'hidden',
                    border: '1px solid var(--color-border)',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--color-bg-surface)',
                    boxShadow: 'var(--shadow-surface)'
                }}>
                    <ScrollableView style={{ maxHeight: 220, padding: 10 }}>
                        <div style={{ marginBottom: 8, color: 'var(--color-text-secondary)', fontSize: 12, fontWeight: 600 }}>
                            {normalizedQuery ? t('map:category.matching') : t('map:category.frequent')}
                        </div>

                        {loading && <div style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>{t('map:category.loading')}</div>}
                        {!loading && categoryError && <div style={{ color: 'var(--color-danger)', fontSize: 12 }}>{categoryError}</div>}

                        {!loading && !categoryError && displayedCategories.length > 0 && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                                {displayedCategories.map(category => {
                                    const selected = selectedCategories.includes(category.name);
                                    return (
                                        <button
                                            key={category.id || category.name}
                                            type="button"
                                            aria-pressed={selected}
                                            onClick={() => selectCategory(category)}
                                            style={tagStyle(dark, themeColor, selected)}
                                        >
                                            {category.name}
                                        </button>
                                    );
                                })}
                            </div>
                        )}

                        {!loading && !categoryError && !normalizedQuery && displayedCategories.length === 0 && (
                            <div style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>{t('map:category.noFrequent')}</div>
                        )}

                        {!loading && !categoryError && !!normalizedQuery && (
                            <div style={{
                                marginTop: displayedCategories.length ? 10 : 0,
                                paddingTop: displayedCategories.length ? 9 : 0,
                                borderTop: displayedCategories.length ? '1px solid var(--color-border)' : 'none',
                                color: 'var(--color-text-secondary)',
                                fontSize: 12,
                                lineHeight: 1.5
                            }}>
                                {displayedCategories.length
                                    ? t('map:category.enterToCreate')
                                    : t('map:category.noMatchEnterToCreate')}
                            </div>
                        )}
                    </ScrollableView>
                </motion.div>
            )}
            </AnimatePresence>
        </div>
    );
}
