'use client';

import React, { useEffect } from 'react';
import { ErrorContainer } from '@/components/presentation-state';

export default function ErrorBoundary({
  error,
  retry,
  reset,
}: {
  error: unknown;
  retry?: () => void;
  reset?: () => void;
}) {
  useEffect(() => {
    // Log error digest only without exposing sensitive error payloads
    if (process.env.NODE_ENV !== 'production') {
      const digest =
        error instanceof Error && 'digest' in error && typeof error.digest === 'string'
          ? error.digest
          : 'no-digest';
      console.error('Unhandled route error caught by boundary', digest);
    }
  }, [error]);

  return (
    <div className="max-w-4xl mx-auto py-12">
      <ErrorContainer
        title="حدث خطأ غير متوقع"
        message="تعذر إتمام العملية المطلوبة. يرجى المحاولة مجدداً."
        onRetry={() => (retry ?? reset ?? (() => window.location.reload()))()}
        headingLevel="h1"
      />
    </div>
  );
}
