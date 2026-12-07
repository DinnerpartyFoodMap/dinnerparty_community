import React from 'react';
import { materialIcon } from '../platform/iconRegistry.js';
import './translation.css';

/** 住民文字最上方的一行「显示翻译」；没有需要翻译的文字时不显示 */
export default function TranslateToggle({ translation, style }) {
    if (!translation.available) return null;
    const loading = translation.status === 'loading';
    return (
        <button type="button" className="fm-translate fm-pressable" style={style} disabled={loading} aria-busy={loading} onClick={() => translation.toggle()}>
            <span className="material-symbols-outlined" aria-hidden="true">{materialIcon('translate')}</span>
            <span aria-live="polite">{translation.label}</span>
        </button>
    );
}
