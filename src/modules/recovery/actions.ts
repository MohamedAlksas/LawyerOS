'use server';

import { revalidatePath } from 'next/cache';
import { verifyActionSecurity } from '@/modules/identity/action-security';
import { isMaintenanceWriteBlockedError } from '@/modules/operations/backup-gate';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { changeRecovery, RecoveryError, type RecoveryInput } from './index';

export async function recoveryAction(input: RecoveryInput, restore: boolean) {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    if (typeof restore !== 'boolean') throw new RecoveryError('حدد الإجراء المطلوب.');
    await changeRecovery(actor, input, restore);
    revalidatePath('/', 'layout');
    return { success: true } as const;
  } catch (e) {
    if (e instanceof RecoveryError) return { success: false, message: e.message } as const;
    if (isMaintenanceWriteBlockedError(e))
      return { success: false, message: 'الحفظ متوقف مؤقتًا أثناء الصيانة.' } as const;
    if (e instanceof AuthenticationError || e instanceof AuthorizationError)
      return {
        success: false,
        message: 'يتطلب هذا الإجراء تسجيل الدخول بحساب مالك المكتب.',
      } as const;
    return {
      success: false,
      uncertain: true,
      message: 'تعذّر تأكيد العملية. أعد المحاولة بنفس الطلب.',
    } as const;
  }
}
