import React, { useEffect, useState } from 'react';
import Button from '../../components/primitives/Button';
import Chip from '../../components/primitives/Chip';
import { materialIcon } from '../../platform/iconRegistry.js';
import RangeSlider from '../../components/forms/RangeSlider';
import SelectInput from '../../components/forms/SelectInput';
import TextInput from '../../components/forms/TextInput';
import InlineHint from '../../components/feedback/InlineHint';
import { loadCategoryAliases, loadCategoryDirectory } from '../categoryDirectory';
import { tagSearchView } from '../categoryMatch';
import { loadPlaceRegions, peekPlaceRegions, regionPath } from '../placeRegions';
import { COST_SLIDER, DEFAULT_PLACE_FILTER, cyclePlaceFilterTag, isDefaultPlaceFilter, normalizePlaceFilter, placeFilterTagState, setPlaceFilterRegion } from '../placeFilter';
import { getThemeColor, DEFAULT_PRIMARY } from '../../theme/theme';
import { t } from '../../i18n/index.js';
import { placeFilterCostText as costText } from '../placeFilterText.js';

// 标签的三种状态：未选 / 包含（绿）/ 排除（红）
// 包含为成功色、排除为危险色（iOS 原生筛选面板相同）
const TAG_TONES = { include: 'success', exclude: 'danger' };

/**
 * 筛选内容：标签（常用在前，可展开全部，可搜索）与人均拉杆。value / onChange 是 placeFilter.js 的筛选对象，改动立即生效。
 * 点一下标签变绿（包含，多个绿色命中任一即可），再点变红（排除，命中任一就不显示），再点取消。
 * intro：地图上第一次打开筛选时最上面的一句说明（MapUI 传入；/places 页没有地图搜索，不传）。
 */
export default function PlaceFilterPanel({ backendUrl, value = DEFAULT_PLACE_FILTER, onChange, intro = null }) {
    const [categories, setCategories] = useState([]);
    const [loadError, setLoadError] = useState('');
    const [showAll, setShowAll] = useState(false);
    const [tagQuery, setTagQuery] = useState('');
    const [aliases, setAliases] = useState([]);
    const [regions, setRegions] = useState(() => peekPlaceRegions() || []);
    const [regionError, setRegionError] = useState('');
    const accent = getThemeColor() || DEFAULT_PRIMARY;
    const filter = normalizePlaceFilter(value);

    useEffect(() => {
        let cancelled = false;
        loadPlaceRegions(backendUrl)
            .then((list) => { if (!cancelled) setRegions(list); })
            .catch((error) => { if (!cancelled) setRegionError(error.message || t('places:filter.regionLoadFailed')); });
        return () => { cancelled = true; };
    }, [backendUrl]);

    useEffect(() => {
        let cancelled = false;
        loadCategoryDirectory(backendUrl)
            .then((list) => { if (!cancelled) setCategories(list); })
            .catch((error) => { if (!cancelled) setLoadError(error.message || t('places:filter.tagsLoadFailed')); });
        loadCategoryAliases(backendUrl).then((list) => { if (!cancelled) setAliases(list); });
        return () => { cancelled = true; };
    }, [backendUrl]);

    // 已选的标签（展开后选的、搜索时选的）任何时候都显示在前面，能看到、能取消
    const picked = [...filter.tags, ...filter.excludeTags];
    const { shown, othersCount, alias, searching, matchCount } = tagSearchView({ categories, picked, showAll, query: tagQuery, aliases });

    const toggleTag = (tag) => onChange(cyclePlaceFilterTag(filter, tag));
    const sliderValue = [filter.minCost ?? COST_SLIDER.min, filter.maxCost ?? COST_SLIDER.max];
    const setCost = ([low, high]) => onChange(normalizePlaceFilter({ ...filter, minCost: low, maxCost: high }));

    // 省 → 市 → 区三个下拉栏：上一层选了才能选下一层（窄屏三栏并排，选项只写名称，按地点数从多到少排）
    const [provinceNode, cityNode] = regionPath(regions, filter);
    const cities = provinceNode ? provinceNode.children || [] : [];
    const districts = cityNode ? cityNode.children || [] : [];
    const regionSelect = (level, label, options, selected, disabled) => (
        <label style={{ flex: '1 1 0', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--color-text-secondary)' }}>
            {label}
            <SelectInput
                value={selected || ''}
                disabled={disabled}
                onChange={(event) => onChange(setPlaceFilterRegion(filter, level, event.target.value))}
                style={{ width: '100%', minWidth: 0 }}
            >
                <option value="">{t('places:filter.regionAny')}</option>
                {/* 已选但不在列表里的（地区数据还没加载 / 已没有地点）也要显示出来 */}
                {selected && !options.some((item) => item.name === selected) && <option value={selected}>{selected}</option>}
                {options.map((item) => (
                    <option key={item.name} value={item.name}>{item.name}</option>
                ))}
            </SelectInput>
        </label>
    );

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, color: 'var(--color-text-primary)' }}>
            {intro && <InlineHint>{intro}</InlineHint>}
            <section>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, margin: '0 0 8px' }}>
                    <h3 style={{ margin: 0, fontSize: 15 }}>{t('places:filter.regionTitle')}</h3>
                    <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{t('places:filter.regionHint')}</span>
                </div>
                {regionError && <div style={{ fontSize: 12, color: 'var(--color-danger)' }}>{regionError}</div>}
                <div role="group" aria-label={t('places:filter.regionTitle')} style={{ display: 'flex', gap: 8 }}>
                    {regionSelect('province', t('places:filter.regionProvince'), regions, filter.province, false)}
                    {regionSelect('city', t('places:filter.regionCity'), cities, filter.city, !filter.province)}
                    {regionSelect('district', t('places:filter.regionDistrict'), districts, filter.district, !filter.city)}
                </div>
            </section>
            <section>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, margin: '0 0 8px' }}>
                    <h3 style={{ margin: 0, fontSize: 15 }}>{t('places:filter.tagsTitle')}</h3>
                    <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{t('places:filter.tagsHint')}</span>
                </div>
                {loadError && <div style={{ fontSize: 12, color: 'var(--color-danger)' }}>{loadError}</div>}
                <TextInput
                    type="search"
                    value={tagQuery}
                    maxLength={16}
                    onChange={(event) => setTagQuery(event.target.value)}
                    placeholder={t('places:filter.tagSearchPlaceholder')}
                    aria-label={t('places:filter.tagSearchPlaceholder')}
                    style={{ width: '100%', marginBottom: 8 }}
                />
                <div role="group" aria-label={t('places:filter.tagsTitle')} style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: showAll || searching ? 220 : undefined, overflowY: showAll || searching ? 'auto' : undefined }}>
                    {shown.map((tag) => {
                        const state = placeFilterTagState(filter, tag);
                        return (
                            <Chip
                                key={tag}
                                selected={state !== null}
                                tone={state ? TAG_TONES[state] : undefined}
                                icon={state ? materialIcon(state) : undefined}
                                aria-pressed={state === null ? false : (state === 'include' ? true : 'mixed')}
                                aria-label={state === 'include' ? t('places:filter.tagIncluded', { tag }) : state === 'exclude' ? t('places:filter.tagExcluded', { tag }) : tag}
                                onClick={() => toggleTag(tag)}
                            >
                                {tag}
                            </Chip>
                        );
                    })}
                </div>
                {searching && alias && (
                    <button type="button" onClick={() => toggleTag(alias.target)} style={{ marginTop: 6, padding: 0, border: 0, background: 'none', color: accent, fontSize: 13, cursor: 'pointer', textAlign: 'left' }}>
                        {t('places:filter.tagAlias', { tag: alias.name, target: alias.target })}
                    </button>
                )}
                {searching && !alias && matchCount === 0 && (
                    <div style={{ marginTop: 6, fontSize: 13, color: 'var(--color-text-secondary)' }}>{t('places:filter.tagSearchEmpty')}</div>
                )}
                {!searching && othersCount > 0 && (
                    <button type="button" onClick={() => setShowAll((value) => !value)} style={{ marginTop: 6, padding: 0, border: 0, background: 'none', color: accent, fontSize: 13, cursor: 'pointer' }}>
                        {showAll ? t('places:filter.tagsCollapse') : t('places:filter.tagsExpand', { count: othersCount })}
                    </button>
                )}
            </section>
            <section>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 4 }}>
                    <h3 style={{ margin: 0, fontSize: 15 }}>{t('places:filter.costTitle')}</h3>
                    <span style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
                        {t('places:filter.costRange', { min: costText(filter.minCost, 'min'), max: costText(filter.maxCost, 'max') })}
                    </span>
                </div>
                <RangeSlider
                    min={COST_SLIDER.min}
                    max={COST_SLIDER.max}
                    step={COST_SLIDER.step}
                    value={sliderValue}
                    onChange={setCost}
                    accent={accent}
                    labels={[t('places:filter.costMinLabel'), t('places:filter.costMaxLabel')]}
                    formatValue={(cost) => (cost >= COST_SLIDER.max ? t('places:filter.costNoMax') : t('places:filter.costValue', { cost }))}
                />
            </section>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <Button onClick={() => onChange(DEFAULT_PLACE_FILTER)} disabled={isDefaultPlaceFilter(filter)}>{t('places:filter.reset')}</Button>
            </div>
        </div>
    );
}
