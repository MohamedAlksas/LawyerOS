import React from 'react';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { listTasksPage, ProductivityValidationError } from '@/modules/productivity';
import {
  listPickerProductivityMatters,
  resolvePickerProductivityMatter,
} from '@/modules/pickers/picker-service';
import {
  MAX_PICKER_LIMIT,
  type ProductivityMatterPickerItemDTO,
} from '@/modules/pickers/picker-types';
import type {
  TaskFilterMode,
  TaskItemDTO,
  TaskListPageDTO,
} from '@/modules/productivity/productivity-types';
import { readParam } from '@/lib/search-params';
import { sanitizeContextualReturnTo } from '@/lib/sanitize-return-to';
import { TasksView } from '@/components/productivity/tasks-view';
import { AgendaNavTabs } from '@/components/productivity/agenda-nav-tabs';

export const metadata = {
  title: 'المهام',
};

interface TasksPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function TasksPage({ searchParams }: TasksPageProps) {
  const params = searchParams ? await searchParams : {};
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/tasks');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded-[6px] border border-red-200 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض المهام.</p>
        </div>
      );
    }
    throw error;
  }

  const rawFilter = readParam(params, 'filter')?.toUpperCase();
  const initialFilterMode: TaskFilterMode =
    rawFilter === 'ACTIVE' || rawFilter === 'OVERDUE' || rawFilter === 'UNDATED' || rawFilter === 'DONE'
      ? rawFilter
      : 'ALL';
  const rawPage = Number.parseInt(readParam(params, 'page') ?? '1', 10);
  const initialPage = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const rawMatterId = readParam(params, 'matterId')?.trim() || '';
  const initialMatterId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawMatterId)
    ? rawMatterId
    : undefined;
  const rawReturnTo = readParam(params, 'returnTo');
  const initialReturnTo = rawReturnTo
    ? sanitizeContextualReturnTo(rawReturnTo, '/tasks', initialMatterId)
    : undefined;

  let initialTasks: TaskItemDTO[] = [];
  let initialTasksMeta: Omit<TaskListPageDTO, 'items'> | undefined;
  let selectableMatters: ProductivityMatterPickerItemDTO[] = [];
  let initialMattersTotal = 0;
  let initialRequestedMatter: ProductivityMatterPickerItemDTO | null = null;
  let initialError: string | undefined;

  try {
    const [tasksPage, mattersPage] = await Promise.all([
      listTasksPage(actor, { filterMode: initialFilterMode, page: initialPage, limit: 50 }),
      listPickerProductivityMatters(actor, { page: 1, limit: MAX_PICKER_LIMIT }),
    ]);
    initialTasks = tasksPage.items;
    initialTasksMeta = {
      total: tasksPage.total,
      page: tasksPage.page,
      limit: tasksPage.limit,
      totalPages: tasksPage.totalPages,
      counts: tasksPage.counts,
    };
    selectableMatters = [...mattersPage.items];
    initialMattersTotal = mattersPage.total;

    if (initialMatterId) {
      const fromPage = selectableMatters.find((m) => m.id === initialMatterId) ?? null;
      if (fromPage) {
        initialRequestedMatter = fromPage;
      } else {
        const resolved = await resolvePickerProductivityMatter(actor, initialMatterId);
        if (resolved.item) {
          selectableMatters.unshift(resolved.item);
          initialRequestedMatter = resolved.item;
        }
      }
    }
  } catch (error) {
    if (error instanceof ProductivityValidationError) {
      initialError = error.message;
    } else {
      console.error('[Tasks page] Failed to load tasks');
      initialError = 'تعذر تحميل قائمة المهام من الخادم.';
    }
  }

  return (
    <div className="max-w-5xl mx-auto">
      <AgendaNavTabs activeTab="tasks" />
      <TasksView
        key={actor.id}
        actorId={actor.id}
        initialTasks={initialTasks}
        initialTasksMeta={initialTasksMeta}
        initialFilterMode={initialFilterMode}
        initialCreateOpen={readParam(params, 'create') === '1'}
        initialMatterId={initialMatterId}
        initialReturnTo={initialReturnTo}
        selectableMatters={selectableMatters}
        initialMattersTotal={initialMattersTotal}
        initialRequestedMatter={initialRequestedMatter}
        initialRequestedMatterResolved={Boolean(initialMatterId)}
        initialError={initialError}
      />
    </div>
  );
}
