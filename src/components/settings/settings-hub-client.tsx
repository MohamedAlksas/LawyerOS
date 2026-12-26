'use client';

import React from 'react';
import Link from 'next/link';
import type { UserRole } from '@/modules/identity/types';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { DiwanSwitchVisual } from '@/components/diwan-motion';
import {
  IconChevronLeft,
  IconCourt,
  IconEye,
  IconEyeOff,
  IconSettings,
  IconShield,
  IconUpload,
} from '@/components/stitch-icons';

interface SettingsHubClientProps {
  role: UserRole;
  actorName: string;
}

export function SettingsHubClient({ role, actorName }: SettingsHubClientProps) {
  const isOwner = role === 'OWNER';
  const {
    privacyMode,
    togglePrivacyMode,
    reducedMotionPref,
    toggleReducedMotion,
    largeText,
    toggleLargeText,
    prefersReducedMotion,
    showToast,
  } = useDiwanPreferences();

  const handleToggleMotion = () => {
    const next = !reducedMotionPref;
    toggleReducedMotion();
    showToast(next ? 'تم تفعيل الحركة المخفّضة' : 'تم تفعيل الحركة الناعمة');
  };

  const handleTogglePrivacy = () => {
    const next = !privacyMode;
    togglePrivacyMode();
    showToast(next ? 'تم إخفاء المبالغ المالية' : 'تم إظهار المبالغ المالية');
  };

  return (
    <div className="max-w-4xl mx-auto space-y-5" data-testid="settings-hub">
      <div className="space-y-1">
        <h1 className="text-[1.67rem] max-[739px]:text-[1.32rem] font-bold text-[#162E2A]">
          الإعدادات
        </h1>
        <p className="text-[0.9rem] text-[#586E68]">
          {isOwner
            ? `تفضيلات العرض وإدارة مكتب الأستاذ ${actorName}`
            : `تفضيلات العرض وحالة التشغيل — ${actorName}`}
        </p>
      </div>

      <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[739px]:px-4 py-1.5 divide-y divide-[#E8EDE8] diwan-appear">
        {isOwner && (
          <Link
            href="/settings/reference"
            data-testid="settings-link-office"
            className="flex items-center gap-3.5 py-4 min-h-[68px] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[10px] transition-colors"
          >
            <span className="w-10 h-10 rounded-[12px] bg-[#E9F3ED] text-[#15594B] inline-grid place-items-center shrink-0">
              <IconSettings className="w-5 h-5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-[0.95rem] text-[#162E2A]">بيانات المكتب والمحامي</div>
              <div className="text-[0.83rem] text-[#586E68]">إدارة اسم المكتب والمراجع الأساسية والتصنيفات</div>
            </div>
            <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
          </Link>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="flex items-center gap-3.5 min-w-0 flex-1 basis-[14rem]">
            <span aria-hidden="true" className="w-10 h-10 rounded-[12px] bg-[#E9F3ED] text-[#15594B] inline-grid place-items-center shrink-0 font-bold text-xl">أ</span>
            <div className="min-w-0">
              <p className="font-semibold">حجم الخط</p>
              <p className="text-sm text-[#586E68]">تكبير النصوص على الشاشة لحد إعادة تحميل الصفحة أو الخروج.</p>
            </div>
          </div>
          <button type="button" aria-pressed={largeText} aria-label="تكبير الخط" data-testid="settings-large-text"
            onClick={toggleLargeText}
            className="min-h-[44px] px-3.5 rounded-[10px] border border-[#D7E0D9] text-sm font-semibold text-[#15594B] aria-pressed:bg-[#15594B] aria-pressed:text-white inline-flex items-center gap-2 diwan-pressable focus-visible:ring-2 focus-visible:ring-[#B67A21]">
            <DiwanSwitchVisual checked={largeText} onDark={largeText} />
            <span>{largeText ? 'العودة للحجم العادي' : 'تكبير الخط'}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 py-4 min-h-[68px]">
          <div className="flex items-center gap-3.5 min-w-0 flex-1 basis-[14rem]">
            <span className="w-10 h-10 rounded-[12px] bg-[#E9F3ED] text-[#15594B] inline-grid place-items-center shrink-0">
              <IconSettings className="w-5 h-5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-[0.95rem] text-[#162E2A]">الحركة والانتقالات</div>
              <div className="text-[0.83rem] text-[#586E68]">
                {prefersReducedMotion
                  ? 'مخفّضة تلقائياً وفق إعداد نظام التشغيل'
                  : 'تؤثر على سلاسة انتقال الشاشات والنوافذ في جلستك الحالية'}
              </div>
            </div>
          </div>
          <button
            type="button"
            data-testid="toggle-reduced-motion"
            aria-pressed={reducedMotionPref}
            disabled={prefersReducedMotion}
            onClick={handleToggleMotion}
            className="min-h-[44px] px-3.5 rounded-[10px] border border-[#D7E0D9] bg-white hover:bg-[#F5F9F6] disabled:opacity-60 text-[0.86rem] font-semibold text-[#15594B] shrink-0 inline-flex items-center gap-2 diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21]"
          >
            <DiwanSwitchVisual checked={prefersReducedMotion || reducedMotionPref} />
            <span>{prefersReducedMotion || reducedMotionPref ? 'مخفّضة' : 'ناعمة وسريعة'}</span>
          </button>
        </div>

        {isOwner && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 py-4 min-h-[68px]">
              <div className="flex items-center gap-3.5 min-w-0 flex-1 basis-[14rem]">
                <span className="w-10 h-10 rounded-[12px] bg-[#E9F3ED] text-[#15594B] inline-grid place-items-center shrink-0">
                  {privacyMode ? <IconEyeOff className="w-5 h-5" /> : <IconEye className="w-5 h-5" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-[0.95rem] text-[#162E2A]">إخفاء المبالغ</div>
                  <div className="text-[0.83rem] text-[#586E68]">
                    حجب الأرقام المالية بصرياً على الشاشة في جلستك الحالية فقط (ليس بديلاً عن الصلاحيات)
                  </div>
                </div>
              </div>
              <button
                type="button"
                data-testid="toggle-privacy-mode"
                aria-pressed={privacyMode}
                onClick={handleTogglePrivacy}
                className={`min-h-[44px] px-3.5 rounded-[10px] border text-[0.86rem] font-semibold shrink-0 inline-flex items-center gap-2 diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21] ${
                  privacyMode
                    ? 'bg-[#15594B] border-[#15594B] text-white'
                    : 'bg-white border-[#D7E0D9] text-[#15594B] hover:bg-[#F5F9F6]'
                }`}
              >
                <DiwanSwitchVisual checked={privacyMode} onDark={privacyMode} />
                <span>{privacyMode ? 'مفعّل' : 'متوقف'}</span>
              </button>
            </div>

            <Link
              href="/settings/security"
              data-testid="settings-link-security"
              className="flex items-center gap-3.5 py-4 min-h-[68px] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[10px] transition-colors"
            >
              <span className="w-10 h-10 rounded-[12px] bg-[#E9F3ED] text-[#15594B] inline-grid place-items-center shrink-0">
                <IconShield className="w-5 h-5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-[0.95rem] text-[#162E2A]">الأمان والصلاحيات</div>
                <div className="text-[0.83rem] text-[#586E68]">المصادقة الثنائية والجلسات النشطة وسجل الأمان</div>
              </div>
              <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
            </Link>

            <Link
              href="/settings/reference"
              data-testid="settings-link-courts"
              className="flex items-center gap-3.5 py-4 min-h-[68px] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[10px] transition-colors"
            >
              <span className="w-10 h-10 rounded-[12px] bg-[#E9F3ED] text-[#15594B] inline-grid place-items-center shrink-0">
                <IconCourt className="w-5 h-5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-[0.95rem] text-[#162E2A]">المحاكم والدوائر</div>
                <div className="text-[0.83rem] text-[#586E68]">قائمة المحاكم وأماكن الحفظ الورقي والتصنيفات القانونية</div>
              </div>
              <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
            </Link>
          </>
        )}

        <Link
          href="/settings/operations"
          data-testid="settings-link-operations"
          className="flex items-center gap-3.5 py-4 min-h-[68px] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[10px] transition-colors"
        >
          <span className="w-10 h-10 rounded-[12px] bg-[#E9F3ED] text-[#15594B] inline-grid place-items-center shrink-0">
            <IconSettings className="w-5 h-5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-[0.95rem] text-[#162E2A]">حالة التشغيل</div>
            <div className="text-[0.83rem] text-[#586E68]">سلامة النظام والتذكيرات والنسخ الاحتياطي والاستعادة</div>
          </div>
          <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
        </Link>

        {isOwner && (
          <Link
            href="/imports"
            data-testid="settings-link-imports"
            className="flex items-center gap-3.5 py-4 min-h-[68px] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[10px] transition-colors"
          >
            <span className="w-10 h-10 rounded-[12px] bg-[#E9F3ED] text-[#15594B] inline-grid place-items-center shrink-0">
              <IconUpload className="w-5 h-5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-[0.95rem] text-[#162E2A]">استيراد البيانات</div>
              <div className="text-[0.83rem] text-[#586E68]">معاينة واعتماد دفعات الاستيراد من ملفات CSV</div>
            </div>
            <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
          </Link>
        )}
      </section>
    </div>
  );
}