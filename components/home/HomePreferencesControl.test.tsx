import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ save: vi.fn(), reset: vi.fn(), refresh: vi.fn() }));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }));
vi.mock('@/lib/home/preferences-actions', () => ({
  saveHomePreferences: (...a: unknown[]) => m.save(...a),
  resetHomePreferences: (...a: unknown[]) => m.reset(...a),
}));

import HomePreferencesControl from './HomePreferencesControl';

const props = { section: 'recent', limit: 10, days: 14, limitChoices: [10, 20, 50], daysChoices: [7, 14, 30, 90] };

beforeEach(() => vi.clearAllMocks());

describe('HomePreferencesControl', () => {
  it('starts closed and opens the settings', () => {
    render(<HomePreferencesControl {...props} customized={false} />);
    expect(screen.queryByText('save')).toBeNull();
    fireEvent.click(screen.getByText('settings'));
    expect(screen.getByText('save')).toBeTruthy();
    expect(screen.getByLabelText('pageSize')).toBeTruthy();
    expect(screen.getByLabelText('periodLabel')).toBeTruthy();
    // Nothing to reset without a saved setting.
    expect(screen.queryByText('reset')).toBeNull();
  });

  it('saves the current values for the section and reloads the page', async () => {
    m.save.mockResolvedValue({ ok: true });
    render(<HomePreferencesControl {...props} customized={false} />);
    fireEvent.click(screen.getByText('settings'));
    fireEvent.click(screen.getByText('save'));
    await waitFor(() => expect(m.refresh).toHaveBeenCalled());
    expect(m.save).toHaveBeenCalledWith('recent', { limit: 10, days: 14 });
  });

  it('shows the failure and stays open when the save is refused', async () => {
    m.save.mockResolvedValue({ ok: false, error: 'INVALID_VALUE' });
    render(<HomePreferencesControl {...props} customized={false} />);
    fireEvent.click(screen.getByText('settings'));
    fireEvent.click(screen.getByText('save'));
    await waitFor(() => expect(screen.getByText('saveFailed')).toBeTruthy());
    expect(m.refresh).not.toHaveBeenCalled();
  });

  it('offers the reset when the user has a saved setting, and has no period for a section without one', async () => {
    m.reset.mockResolvedValue({ ok: true });
    render(<HomePreferencesControl {...props} days={null} daysChoices={[]} customized />);
    fireEvent.click(screen.getByText('settings'));
    expect(screen.queryByLabelText('periodLabel')).toBeNull();
    fireEvent.click(screen.getByText('reset'));
    await waitFor(() => expect(m.reset).toHaveBeenCalledWith('recent'));
  });
});
