// 住民名格式问题（nameRules.js 的 normalizeName 结果）→ 提示文案。注册页和改名（网页、iOS 原生）共用。
import { t } from '../i18n/index.js';
import { USERNAME_MAX_LENGTH } from './nameRules.js';

export function usernameProblemMessage(problem) {
    switch (problem?.reason) {
    case 'empty': return t('auth:username.empty');
    case 'too_long': return t('auth:username.tooLong', { max: USERNAME_MAX_LENGTH });
    case 'bad_char': return t('auth:username.badChar', { char: problem.char || '' });
    case 'invisible': return t('auth:username.invisible');
    case 'no_letter': return t('auth:username.noLetter');
    default: return t('auth:username.invalid');
    }
}
