export const HEARING_STATUS_AR: Record<string, string> = {
  SCHEDULED: 'مجدولة',
  COMPLETED: 'تمت',
  ADJOURNED: 'مؤجلة',
  RESCHEDULED: 'أُعيد جدولتها',
  CANCELLED: 'ملغاة',
};

export const DEADLINE_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  CONFIRMED: 'مؤكد',
  COMPLETED: 'مكتمل',
  CANCELLED: 'ملغى',
};

export const TASK_STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوحة',
  IN_PROGRESS: 'قيد التنفيذ',
  DONE: 'مكتملة',
  COMPLETED: 'مكتملة',
  CANCELLED: 'ملغاة',
};

export const PRIORITY_AR: Record<string, string> = {
  LOW: 'منخفضة',
  NORMAL: 'عادية',
  HIGH: 'مرتفعة',
  URGENT: 'عاجلة',
};

export const MATTER_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  ACTIVE: 'نشطة',
  ON_HOLD: 'موقوفة مؤقتاً',
  CLOSED: 'مغلقة',
  ARCHIVED: 'مؤرشفة',
};

export const PARTY_ROLE_AR: Record<string, string> = {
  CLIENT: 'موكل',
  OPPONENT: 'خصم',
  OTHER: 'طرف آخر',
};

export const DOCUMENT_TYPE_AR: Record<string, string> = {
  PLEADING: 'عريضة / صحيفة دعوى',
  MEMORANDUM: 'مذكرة',
  CONTRACT: 'عقد',
  POA_COPY: 'صورة توكيل',
  JUDGMENT: 'حكم قضائي',
  EVIDENCE: 'مستند إثبات',
  RECEIPT_COPY: 'صورة إيصال',
  CORRESPONDENCE: 'مراسلة',
  ID_COPY: 'صورة بطاقة / هوية',
  OTHER: 'أخرى',
};

export const PAYMENT_METHOD_AR: Record<string, string> = {
  CASH: 'نقدي',
  BANK_TRANSFER: 'تحويل بنكي',
  INSTAPAY: 'إنستاباي',
  CHEQUE: 'شيك',
  WALLET: 'محفظة إلكترونية',
  OTHER: 'أخرى',
};

export const TX_KIND_AR: Record<string, string> = {
  FEE_CHARGE: 'قيد أتعاب',
  FEE_PAYMENT: 'سداد أتعاب',
  REIMBURSABLE_EXPENSE: 'مصروف قضية قابل للاسترداد',
  EXPENSE_REIMBURSEMENT: 'استرداد مصاريف',
  ADVANCE_RECEIPT: 'إيداع أمانة موكل',
  ADVANCE_SPEND: 'صرف من أمانة الموكل',
  ADVANCE_TO_FEE: 'تسوية أتعاب من أمانة الموكل',
  MIXED_RECEIPT: 'سند قبض مجمع',
  REFUND: 'رد مبلغ للموكل',
  REVERSAL: 'قيد عكسي',
  OPENING_BALANCE: 'رصيد افتتاحي',
  FEE_ADJUSTMENT: 'تسوية أتعاب',
};

export const TX_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  POSTED: 'مرحّل',
};
