import React from 'react';
import { materialIcon } from '../../platform/iconRegistry.js';

// 行内提示条（设计参考 7.8）：圆角 md，语义色 10% 淡底，左侧图标，15 号字；文字用语义色的文字变体（浅色模式下 ≥ 4.5:1），
// 与 iOS 原生面板的 note 提示块相同。
// 淡底混 transparent 而不是 bg-surface：App 里面板是玻璃材质，混实色会变成一块不透明的底（与 chip.css 相同）。
// 只说明、不需要处理，所以用 role="note"，不打断读屏（status / alert 会）。
const TONES = new Set(['info', 'warning', 'danger', 'success']);

export default function InlineHint({ children, tone = 'info', icon = 'hint', style }) {
    const name = TONES.has(tone) ? tone : 'info';
    const color = `var(--color-${name})`;
    return (
        <div
            role="note"
            style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                padding: '10px 12px',
                borderRadius: 'var(--radius-md)',
                background: `color-mix(in srgb, ${color} 10%, transparent)`,
                color: `var(--color-${name}-text)`,
                fontSize: 'var(--text-body-size)',
                lineHeight: 1.45,
                ...style
            }}
        >
            <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 20, lineHeight: '21px', color, flexShrink: 0 }}>
                {materialIcon(icon)}
            </span>
            <span style={{ minWidth: 0 }}>{children}</span>
        </div>
    );
}
