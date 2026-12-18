'use client';

// The signed-in user's display settings of one top-page section (Issue #1517): the page size
// and, for a section with a period, the period. Saved on the user's own account through
// saveHomePreferences; the page then reloads its data.
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import AppAlert from '@/components/ui/AppAlert';
import AppButton from '@/components/ui/AppButton';
import AppFieldSelect from '@/components/ui/forms/AppFieldSelect';
import AppStack from '@/components/ui/AppStack';
import {
  resetHomePreferences,
  saveHomePreferences,
  type HomePreferencesResult,
} from '@/lib/home/preferences-actions';

export default function HomePreferencesControl({
  section,
  limit,
  days,
  limitChoices,
  daysChoices,
  customized,
}: {
  section: string;
  limit: number;
  days: number | null;
  limitChoices: number[];
  daysChoices: number[];
  customized: boolean;
}) {
  const t = useTranslations('Home');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [nextLimit, setNextLimit] = useState(limit);
  const [nextDays, setNextDays] = useState(days);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  function run(action: () => Promise<HomePreferencesResult>) {
    setFailed(false);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) {
        setFailed(true);
        return;
      }
      setOpen(false);
      router.refresh();
    });
  }

  if (!open) {
    return (
      <AppButton size="small" variant="text" onClick={() => setOpen(true)}>
        {t('settings')}
      </AppButton>
    );
  }

  const limitOptions = limitChoices.map((n) => ({ value: n, label: String(n) }));
  const daysOptions = daysChoices.map((n) => ({ value: n, label: t('days', { count: n }) }));
  return (
    <AppStack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
      <AppFieldSelect<number>
        label={t('pageSize')}
        options={limitOptions}
        value={limitOptions.find((o) => o.value === nextLimit) ?? null}
        onChange={(v) => v !== null && setNextLimit(v)}
      />
      {days !== null && (
        <AppFieldSelect<number>
          label={t('periodLabel')}
          options={daysOptions}
          value={daysOptions.find((o) => o.value === nextDays) ?? null}
          onChange={(v) => v !== null && setNextDays(v)}
        />
      )}
      <AppButton
        size="small"
        variant="contained"
        disabled={pending}
        onClick={() => run(() => saveHomePreferences(section, { limit: nextLimit, days: nextDays }))}
      >
        {t('save')}
      </AppButton>
      {customized && (
        <AppButton size="small" variant="outlined" disabled={pending} onClick={() => run(() => resetHomePreferences(section))}>
          {t('reset')}
        </AppButton>
      )}
      <AppButton size="small" variant="text" disabled={pending} onClick={() => setOpen(false)}>
        {t('cancel')}
      </AppButton>
      {failed && <AppAlert severity="error">{t('saveFailed')}</AppAlert>}
    </AppStack>
  );
}
