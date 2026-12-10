import type { ModifierMapping } from '../lib/displayPrefs';
import { t, type I18nKey, type Locale } from '../lib/i18n';
import { AdaptiveSelect } from './AdaptiveSelect';

export const MODIFIER_MAPPING_LABEL_KEY: Record<ModifierMapping, I18nKey> = {
  auto: 'modifierMappingAuto',
  direct: 'modifierMappingDirect',
  swap: 'modifierMappingSwap',
  physical: 'modifierMappingPhysical',
};

export function ModifierMappingSelect({ locale, value, onChange, testId, tone }: {
  locale: Locale;
  value: ModifierMapping;
  onChange: (value: ModifierMapping) => void;
  testId: string;
  tone?: 'remote';
}) {
  return <AdaptiveSelect
    label={t(locale, 'modifierMapping')}
    testId={testId}
    tone={tone}
    value={value}
    options={[
      { value: 'auto', label: t(locale, 'modifierMappingAuto') },
      { value: 'direct', label: t(locale, 'modifierMappingDirect') },
      { value: 'swap', label: t(locale, 'modifierMappingSwap') },
      { value: 'physical', label: t(locale, 'modifierMappingPhysical') },
    ]}
    onChange={next => onChange(next as ModifierMapping)}
  />;
}
