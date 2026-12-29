import { enMessages } from './i18n/en';
import { zhMessages } from './i18n/zh';

export type Locale = 'en' | 'zh';
export type LocalePreference = 'default' | 'en' | 'zh';

export const LOCALE_STORAGE_KEY = 'rd_web_locale';

export function resolveLocalePreference(saved: string | null | undefined): LocalePreference {
  if (saved === 'zh' || saved === 'en' || saved === 'default') {
    return saved;
  }
  return 'default';
}

export function detectSystemLocale(navLang?: string | null): Locale {
  if (navLang && /^zh\b/i.test(navLang.trim())) {
    return 'zh';
  }
  return 'en';
}

export function resolveEffectiveLocale(
  pref: LocalePreference,
  navLang?: string | null,
): Locale {
  if (pref === 'default') {
    return detectSystemLocale(navLang);
  }
  return pref;
}

const DICT = { en: enMessages, zh: zhMessages } as const;

export type I18nKey = keyof typeof DICT.en;
export type SessionTipMessage = I18nKey | ((locale: Locale) => string);

export interface SessionTip {
  message: SessionTipMessage;
  error: boolean;
}

export function isMobileModeTip(message: SessionTipMessage): boolean {
  return message === 'mobileMouseMode' || message === 'mobileTouchMode';
}

export function t(locale: Locale, key: I18nKey): string {
  return DICT[locale][key];
}

export function switchedToPage(page: I18nKey): (locale: Locale) => string {
  return locale => t(locale, 'switchedToPage').replace('{page}', t(locale, page));
}

export function statusLabel(locale: Locale, phase: 'idle' | 'connecting' | 'live' | 'error'): string {
  if (phase === 'idle') return t(locale, 'statusIdle');
  if (phase === 'connecting') return t(locale, 'statusConnecting');
  if (phase === 'live') return t(locale, 'statusLive');
  return t(locale, 'statusError');
}
