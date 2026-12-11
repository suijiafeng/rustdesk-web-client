import { isLocalMacPlatform, type ModifierMapping } from '../lib/displayPrefs';
import { t, type I18nKey, type Locale } from '../lib/i18n';
import { effectiveModifierMode } from '../lib/keys';
import { AdaptiveSelect } from './AdaptiveSelect';

export const MODIFIER_MAPPING_LABEL_KEY: Record<ModifierMapping, I18nKey> = {
  auto: 'modifierMappingAuto',
  direct: 'modifierMappingDirect',
  swap: 'modifierMappingSwap',
  physical: 'modifierMappingPhysical',
};

export function modifierMappingLabel(
  locale: Locale,
  value: ModifierMapping,
  remotePlatform?: string,
  localMac = isLocalMacPlatform(),
): string {
  if (remotePlatform?.trim()) {
    if (value === 'auto') {
      const effective = effectiveModifierMode('auto', localMac, remotePlatform);
      return t(locale, effective === 'swap' ? 'modifierMappingAutoSwap' : 'modifierMappingAutoDirect');
    }
    if (value === 'physical') {
      const effective = effectiveModifierMode('physical', localMac, remotePlatform);
      return t(locale, effective === 'physical' ? 'modifierMappingPhysical' : 'modifierMappingPhysicalSameOs');
    }
  }
  return t(locale, MODIFIER_MAPPING_LABEL_KEY[value]);
}

export function ModifierMappingSelect({ locale, value, onChange, testId, tone, remotePlatform }: {
  locale: Locale;
  value: ModifierMapping;
  onChange: (value: ModifierMapping) => void;
  testId: string;
  tone?: 'remote';
  remotePlatform?: string;
}) {
  const localMac = isLocalMacPlatform();
  return <AdaptiveSelect
    label={t(locale, 'modifierMapping')}
    testId={testId}
    tone={tone}
    value={value}
    options={[
      { value: 'auto', label: modifierMappingLabel(locale, 'auto', remotePlatform, localMac) },
      { value: 'direct', label: modifierMappingLabel(locale, 'direct', remotePlatform, localMac) },
      { value: 'swap', label: modifierMappingLabel(locale, 'swap', remotePlatform, localMac) },
      { value: 'physical', label: modifierMappingLabel(locale, 'physical', remotePlatform, localMac) },
    ]}
    onChange={next => onChange(next as ModifierMapping)}
  />;
}
