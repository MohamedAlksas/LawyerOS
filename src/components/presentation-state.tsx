'use client';

import React from 'react';
import { IconFolder, IconWarning } from './stitch-icons';

export interface LoadingIndicatorProps {
  label?: string;
  className?: string;
}

export function LoadingIndicator({
  label = 'جارٍ التحميل...',
  className = '',
}: LoadingIndicatorProps) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      data-testid="loading-indicator"
      className={`flex flex-col items-center justify-center p-8 text-center space-y-3 ${className}`}
    >
      <div
        className="w-8 h-8 rounded-full border-3 border-[#E1E5DF] border-t-[#15594B] animate-spin motion-reduce:animate-none"
        aria-hidden="true"
      />
      <span className="text-sm text-[#586B65] font-medium">{label}</span>
    </div>
  );
}

export interface ErrorContainerProps {
  title?: string;
  message?: string;
  onRetry?: () => void;
  isRetrying?: boolean;
  className?: string;
  headingLevel?: 'h1' | 'h2' | 'h3';
}

export function ErrorContainer({
  title = 'تعذر تحميل البيانات',
  message = 'حدث خطأ أثناء الاتصال بالخادم. يرجى التحقق من اتصال الإنترنت والمحاولة مجدداً.',
  onRetry,
  isRetrying = false,
  className = '',
  headingLevel = 'h3',
}: ErrorContainerProps) {
  const HeadingTag = headingLevel;
  return (
    <div
      role="alert"
      data-testid="error-container"
      className={`bg-white rounded-[15px] border border-[#A4262C]/30 p-6 sm:p-8 text-center space-y-4 shadow-xs ${className}`}
    >
      <div
        className="w-12 h-12 mx-auto rounded-[9px] bg-[#FFF4F4] border border-[#A4262C]/30 flex items-center justify-center text-[#A4262C] select-none"
        aria-hidden="true"
      >
        <IconWarning className="w-6 h-6" />
      </div>
      <div className="space-y-1">
        <HeadingTag className="text-base font-bold text-[#182E2A]">{title}</HeadingTag>
        <p className="text-sm text-[#586B65] max-w-md mx-auto leading-relaxed">{message}</p>
      </div>
      {onRetry && (
        <div className="pt-2">
          <button
            type="button"
            data-testid="error-retry-button"
            onClick={onRetry}
            disabled={isRetrying}
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px] min-w-[44px]"
          >
            {isRetrying ? 'جارٍ إعادة المحاولة...' : 'إعادة المحاولة'}
          </button>
        </div>
      )}
    </div>
  );
}

export interface EmptyStateContainerProps {
  icon?: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
  testId?: string;
  headingLevel?: 'h1' | 'h2' | 'h3';
}

export function EmptyStateContainer({
  icon,
  title,
  description,
  action,
  children,
  className = '',
  testId = 'empty-state-container',
  headingLevel = 'h2',
}: EmptyStateContainerProps) {
  const HeadingTag = headingLevel;
  const renderedIcon =
    typeof icon === 'string'
      ? icon.trim() || <IconFolder className="w-7 h-7" />
      : icon || <IconFolder className="w-7 h-7" />;
  return (
    <div
      data-testid={testId}
      className={`bg-white rounded-[15px] border border-[#E1E5DF] p-8 sm:p-12 text-center shadow-xs space-y-6 ${className}`}
    >
      <div
        className="w-14 h-14 mx-auto rounded-[9px] bg-[#E8F2ED] border border-[#206452]/20 flex items-center justify-center text-[#15594B] select-none"
        aria-hidden="true"
      >
        {renderedIcon}
      </div>
      <div className="max-w-md mx-auto space-y-2">
        <HeadingTag className="text-lg font-bold text-[#182E2A]">{title}</HeadingTag>
        <p className="text-sm text-[#586B65] leading-relaxed">{description}</p>
      </div>
      {action && <div className="pt-2">{action}</div>}
      {children}
    </div>
  );
}
