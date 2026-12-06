// “更多 → 语言”：弹出语言列表，选好后记住并整页重新加载。
import { requestActionSheet } from './ActionSheet.jsx';
import { LANGUAGE_NAMES, SUPPORTED_LANGUAGES, getLanguage, setLanguage, t } from '../../i18n/index.js';

export async function chooseLanguage() {
    const current = getLanguage();
    const chosen = await requestActionSheet({
        title: t('common:language.title'),
        actions: SUPPORTED_LANGUAGES.map((language) => ({
            value: language,
            label: language === current ? t('common:language.current', { name: LANGUAGE_NAMES[language] }) : LANGUAGE_NAMES[language]
        }))
    });
    if (chosen) setLanguage(chosen);
}
