export type CliLocale = 'en' | 'ar';

const MESSAGES: Record<CliLocale, Record<string, string>> = {
  en: {
    unknownCommand: 'Unknown command',
    lockHeld: 'Another vibress operation is already in progress',
    confirmRequired: 'Destructive operation requires --yes in non-interactive mode',
    doctorPassed: 'All system prerequisite checks passed',
    doctorFailed: 'One or more prerequisite checks failed',
    setupComplete: 'Configuration written with 0600 permissions',
    uninstallPreserved: 'Services stopped; persistent data volumes preserved',
    uninstallPurged: 'Services stopped and persistent data volumes removed',
  },
  ar: {
    unknownCommand: 'أمر غير معروف',
    lockHeld: 'توجد عملية vibress أخرى قيد التنفيذ بالفعل',
    confirmRequired: 'تتطلب العملية الحساسة تمرير --yes في الوضع غير التفاعلي',
    doctorPassed: 'نجحت جميع فحوصات متطلبات النظام',
    doctorFailed: 'فشل واحد أو أكثر من فحوصات متطلبات النظام',
    setupComplete: 'تم حفظ الإعدادات بصلاحيات 0600',
    uninstallPreserved: 'تم إيقاف الخدمات مع الإبقاء على وحدات التخزين الدائمة',
    uninstallPurged: 'تم إيقاف الخدمات وحذف وحدات التخزين الدائمة',
  },
};

export function resolveLocale(explicit?: string): CliLocale {
  const candidate = (explicit ?? process.env.VIBRESS_LOCALE ?? process.env.LANG ?? 'en').toLowerCase();
  return candidate.startsWith('ar') ? 'ar' : 'en';
}

export function t(locale: CliLocale, key: string): string {
  return MESSAGES[locale][key] ?? MESSAGES.en[key] ?? key;
}
