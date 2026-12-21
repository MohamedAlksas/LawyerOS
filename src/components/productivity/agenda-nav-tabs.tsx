'use client';

import React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSlidingIndicator } from '@/components/diwan-motion';

export type AgendaNavTabId = 'today' | 'hearings' | 'deadlines' | 'tasks' | 'calendar';

interface AgendaNavTabItem {
  id: AgendaNavTabId;
  label: string;
  href: string;
  testId: string;
}

const AGENDA_NAV_TABS: readonly AgendaNavTabItem[] = [
  { id: 'today', label: 'النهارده', href: '/today', testId: 'agenda-tab-today' },
  { id: 'hearings', label: 'الجلسات', href: '/agenda?view=list', testId: 'agenda-tab-hearings' },
  { id: 'deadlines', label: 'المواعيد القانونية', href: '/deadlines', testId: 'agenda-tab-deadlines' },
  { id: 'tasks', label: 'المهام', href: '/tasks', testId: 'agenda-tab-tasks' },
  { id: 'calendar', label: 'التقويم', href: '/agenda?view=month', testId: 'agenda-tab-calendar' },
] as const;

export function AgendaNavTabs({
  activeTab,
  onSelectTab,
}: {
  activeTab: AgendaNavTabId;
  onSelectTab?: (tabId: AgendaNavTabId) => void;
}) {
  const router = useRouter();
  const underlineRef = useSlidingIndicator(activeTab);

  const handleSelectChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const nextId = e.target.value as AgendaNavTabId;
    if (onSelectTab && (nextId === 'hearings' || nextId === 'calendar')) {
      onSelectTab(nextId);
      return;
    }
    const target = AGENDA_NAV_TABS.find((t) => t.id === nextId);
    if (target) router.push(target.href);
  };

  return (
    <div className="print:hidden min-w-0 max-w-full" data-testid="agenda-nav-tabs">
      {/* Compact select on phones (<=739px) */}
      <div className="min-[740px]:hidden mb-3.5 min-w-0 max-w-full">
        <label className="flex flex-wrap items-center gap-2 text-[0.9rem] font-semibold text-[#162E2A] min-w-0 max-w-full">
          <span className="min-w-0 break-words">أقسام الأجندة</span>
          <select
            aria-label="أقسام الأجندة"
            data-testid="agenda-nav-select"
            value={activeTab}
            onChange={handleSelectChange}
            className="flex-1 min-w-[140px] max-w-full w-full min-h-[45px] rounded-[9px] border border-[#B6C7BF] bg-white px-3 text-[#15594B] font-bold focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            {AGENDA_NAV_TABS.map((tab) => (
              <option key={tab.id} value={tab.id}>
                {tab.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* Horizontal 5-tab bar with sliding underline (>=740px) */}
      <nav
        aria-label="أقسام الأجندة"
        className="hidden min-[740px]:flex items-center gap-1 min-[1031px]:gap-3.5 border-b border-[#D6DFD8] mb-5 overflow-x-auto min-w-0 max-w-full"
      >
        {AGENDA_NAV_TABS.map((tab) => {
          const isActive = tab.id === activeTab;
          const commonClass = `relative flex-none whitespace-nowrap px-2.5 min-[1031px]:px-3 pt-1.5 pb-2.5 min-h-[44px] inline-flex items-center rounded-t-[8px] text-[0.92rem] diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21] ${
            isActive
              ? 'text-[#15594B] font-bold'
              : 'text-[#586E68] hover:text-[#15594B] font-medium'
          }`;

          if (onSelectTab && (tab.id === 'hearings' || tab.id === 'calendar')) {
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={tab.testId}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => onSelectTab(tab.id)}
                className={commonClass}
              >
                {tab.label}
                {isActive && (
                  <span
                    ref={underlineRef}
                    aria-hidden="true"
                    className="absolute bottom-0 inset-x-0 h-[3px] rounded-[2px] bg-[#15594B]"
                  />
                )}
              </button>
            );
          }

          return (
            <Link
              key={tab.id}
              href={tab.href}
              data-testid={tab.testId}
              aria-current={isActive ? 'page' : undefined}
              className={commonClass}
            >
              {tab.label}
              {isActive && (
                <span
                  ref={underlineRef}
                  aria-hidden="true"
                  className="absolute bottom-0 inset-x-0 h-[3px] rounded-[2px] bg-[#15594B]"
                />
              )}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}