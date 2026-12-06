import React from 'react';
import SkinIcon from "../../skins/SkinIcon";
import { t } from "../../i18n/index.js";
import { RATING_TIERS, tierLabel, tierHint } from "../rating";

// 评价四档：两列卡片，每格图标、档位名与一句说明，选中的一格语气色描边、浅底。
// 评价面板（选了就保存）与评论表单（提交时才保存）共用。
//   value：选中的分数；onChange(score)；isDisabled(score)：这一格能不能点；
//   invalid：提交时还没选，没选中的格子一起描红；ariaLabel / ariaLabelledBy：单选组的名字
export default function RatingTierPicker({ value, onChange, isDisabled = () => false, invalid = false, ariaLabel, ariaLabelledBy, style }) {
    return (
        <div role="radiogroup" aria-label={ariaLabel} aria-labelledby={ariaLabelledBy} aria-invalid={invalid || undefined}
            style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, ...style }}>
            {RATING_TIERS.map((item) => {
                const selected = value === item.score;
                const disabled = !!isDisabled(item.score);
                const idleBorder = invalid ? 'var(--color-danger)' : 'var(--color-border)';
                return (
                    <button
                        key={item.score}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={t('map:rating.panel.optionLabel', { tier: tierLabel(item), hint: tierHint(item) })}
                        disabled={disabled}
                        onClick={() => onChange(item.score)}
                        className="fm-pressable"
                        style={{
                            display: 'flex', alignItems: 'center', gap: 8, minHeight: 56, padding: '8px 10px', textAlign: 'left',
                            borderRadius: 'var(--radius-sm)', cursor: disabled ? 'default' : 'pointer',
                            border: `${selected ? 2 : 1}px solid ${selected ? item.tone : idleBorder}`,
                            background: selected ? `color-mix(in srgb, ${item.tone} 14%, transparent)` : 'transparent',
                            color: 'var(--color-text-primary)', opacity: disabled && !selected ? 0.5 : 1,
                            touchAction: 'manipulation'
                        }}
                    >
                        <SkinIcon slot={`rating.${item.key}`} size={24}>
                            <span className="material-symbols-outlined" style={{ fontSize: 24, color: item.tone, flexShrink: 0, fontVariationSettings: item.fill ? "'FILL' 1" : undefined }}>{item.icon}</span>
                        </SkinIcon>
                        <span style={{ minWidth: 0 }}>
                            <span style={{ display: 'block', fontSize: 15, fontWeight: 700, color: selected ? item.tone : undefined }}>{tierLabel(item)}</span>
                            <span style={{ display: 'block', fontSize: 11, color: 'var(--color-text-secondary)', marginTop: 1 }}>{tierHint(item)}</span>
                        </span>
                    </button>
                );
            })}
        </div>
    );
}
