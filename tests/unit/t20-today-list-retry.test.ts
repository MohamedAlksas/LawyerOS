import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import TodayPage from '@/app/(app)/today/page';
import { listTodaySection } from '@/modules/productivity/today-sections';
import { getTodayOverview } from '@/modules/productivity';

vi.mock('@/modules/identity/require-actor', () => ({ requireActor: async () => ({ sessionId: 'synthetic' }) }));
vi.mock('@/modules/identity/auth-redirect', () => ({ redirectOnAuthError: vi.fn() }));
vi.mock('@/modules/productivity', () => ({ getTodayOverview: vi.fn() }));
vi.mock('@/modules/productivity/today-sections', () => ({ listTodaySection: vi.fn() }));
vi.mock('@/components/productivity/today-view', () => ({ TodayView: () => null }));

it('retries the same dated list and page after a transient read failure without fetching the overview', async () => {
  const list = vi.mocked(listTodaySection);
  list.mockRejectedValueOnce(new Error('synthetic failure')).mockResolvedValueOnce({
    date: '2031-01-01', stale: false, rows: [], hasNext: true,
  });
  const params = { list: 'tasks', date: '2031-01-01', page: '3' };
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const failed = renderToStaticMarkup(await TodayPage({ searchParams: Promise.resolve(params) }));
    expect(failed).toContain('إعادة المحاولة');
    const url = new URL(failed.match(/href="([^"]+)"/)![1].replaceAll('&amp;', '&'), 'https://test.invalid');
    expect(url.pathname).toBe('/today');
    expect(Object.fromEntries(url.searchParams)).toEqual(params);
    const retried = renderToStaticMarkup(await TodayPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }));
    expect(retried).toContain('صفحة ٣');
    expect(retried).toContain('date=2031-01-01&amp;page=4');
    expect(list).toHaveBeenCalledTimes(2);
    expect(getTodayOverview).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
