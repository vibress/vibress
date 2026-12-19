import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { getActivePublicationId } from "./api/client";
import { getPublicationLocaleContextApi } from "./api/operations";
import {
  enDictionary,
  arDictionary,
  formatDate as i18nFormatDate,
  formatNumber as i18nFormatNumber,
  formatRelativeTime as i18nFormatRelativeTime,
} from "@vibress/i18n";

type AdminUiLocale = "en" | "ar";
interface AdminLocaleContext {
  locale: AdminUiLocale;
  setUiLocale: (locale: string) => void;
  setUserId: (userId: string | null) => void;
  refresh: () => Promise<void>;
  tr: (english: string) => string;
  formatDate: (
    date: Date | string | number,
    options?: Intl.DateTimeFormatOptions,
  ) => string;
  formatNumber: (num: number, options?: Intl.NumberFormatOptions) => string;
  formatRelativeTime: (
    date: Date | string | number,
    baseDate?: Date | string,
  ) => string;
}

const translations: Record<string, string> = {
  "Finish saving the latest article and cover changes before publishing.":
    "أكمل حفظ أحدث تغييرات المقال وصورة الغلاف قبل النشر.",
  "Feature image was not saved. Your selection is still visible locally.":
    "لم تُحفظ الصورة البارزة. ما زال اختيارك ظاهرًا محليًا.",
  "Retry cover save": "إعادة محاولة حفظ صورة الغلاف",
  "Saving feature image...": "جارٍ حفظ الصورة البارزة...",
  "Feature image save failed": "فشل حفظ الصورة البارزة",
  "Retry to keep your latest cover.": "أعد المحاولة للحفاظ على أحدث صورة غلاف.",
  "This post has unsaved changes. Leave without saving?":
    "يحتوي هذا المقال على تغييرات غير محفوظة. هل تريد المغادرة دون حفظ؟",
  "Network error": "خطأ في الشبكة",
  "Loading analytics": "جارٍ تحميل التحليلات",
  "Paid membership share": "نسبة العضويات المدفوعة",
  "Current paid members as a share of current members.":
    "نسبة الأعضاء المدفوعين إلى إجمالي الأعضاء الحاليين.",
  "Performance overview": "نظرة عامة على الأداء",
  "Key metrics for the selected period.": "أبرز المؤشرات خلال الفترة المحددة.",
  "New members": "الأعضاء الجدد",
  "Current members": "إجمالي الأعضاء الحالي",
  "Current total": "الإجمالي الحالي",
  "Current totals": "الإجماليات الحالية",
  "Selected period": "الفترة المحددة",
  "Compared with previous period": "مقارنة بالفترة السابقة",
  "Views and visitors over time": "اتجاه المشاهدات والزوار بمرور الوقت",
  "Daily activity": "النشاط اليومي",
  "Use arrow keys to inspect daily values.":
    "استخدم مفاتيح الأسهم لاستعراض القيم اليومية.",
  "Newsletter performance": "أداء النشرات البريدية",
  "Newsletter metrics reflect the selected date range.":
    "تعكس مؤشرات النشرات البريدية النطاق الزمني المحدد.",
  "Membership totals are current and not limited by the date filter.":
    "إجماليات العضوية حالية ولا يقيّدها فلتر التاريخ.",
  "Open published content": "فتح المحتوى المنشور",
  "Open published post": "فتح المقال المنشور",
  "Latest post performance": "أداء أحدث مقال",
  "Manage integrations": "إدارة التكاملات",
  "Scheduling...": "جارٍ الجدولة...",
  "Invalid schedule timestamp": "تاريخ الجدولة غير صالح",
  "Scheduled time must be in the future":
    "يجب أن يكون موعد الجدولة في المستقبل",
  "Select a future date and time to schedule this post.":
    "اختر تاريخًا ووقتًا مستقبليًا لجدولة هذا المقال.",
  "Activity for": "النشاط في",
  "Date and value": "التاريخ والقيمة",
  "Explore daily values": "استعراض القيم اليومية",
  "Traffic sources": "مصادر الزيارات",
  "View published post": "عرض المقال المنشور",
  "Traffic and audience": "الزيارات والجمهور",
  "Member acquisition": "اكتساب الأعضاء",
  "Daily new members": "الأعضاء الجدد يوميًا",
  "Leave settings without saving changes?":
    "هل تريد مغادرة الإعدادات دون حفظ التغييرات؟",
  "Leave settings": "مغادرة الإعدادات",
  "Code Injection Editor": "محرر الأكواد المخصصة",
  "Site header code": "كود ترويسة الموقع",
  "Site footer code": "كود تذييل الموقع",
  "Email Delivery & Newsletters": "إرسال البريد والنشرات البريدية",
  "Sample newsletter heading": "عنوان تجريبي للنشرة البريدية",
  "Example content only. No email has been sent.":
    "محتوى توضيحي فقط، لم تُرسل أي رسالة.",
  "Illustrative newsletter preview": "معاينة توضيحية للنشرة",
  "Default Sender Identity": "هوية المرسل الافتراضية",
  "From Name": "اسم المرسل",
  "From Email Address": "البريد الإلكتروني للمرسل",
  "Publication Name": "اسم المنشور",
  "SMTP Host": "مضيف SMTP",
  "SMTP Delivery Server": "خادم إرسال SMTP",
  "SMTP is configured for transactional and newsletter email delivery.":
    "يُستخدم SMTP لإرسال الرسائل التشغيلية والنشرات البريدية.",
  "Test SMTP Delivery": "اختبار إرسال SMTP",
  "Send a test email to verify your SMTP delivery settings.":
    "أرسل رسالة اختبار للتحقق من إعدادات إرسال البريد.",
  "Send test email": "إرسال بريد تجريبي",
  "Sending...": "جارٍ الإرسال...",
  "Test email successfully queued & dispatched!":
    "تمت إضافة رسالة الاختبار إلى قائمة الإرسال.",
  "Failed to send test email": "تعذّر إرسال رسالة الاختبار",
  "Primary Navigation (Header)": "التنقل الرئيسي (الترويسة)",
  "Displayed in the main top navigation menu.":
    "تظهر هذه الروابط في القائمة العلوية للموقع.",
  "Secondary Navigation (Footer)": "روابط التذييل",
  "Displayed in the publication footer section.":
    "تظهر هذه الروابط في تذييل الموقع.",
  "Add Link": "إضافة رابط",
  "System Maintenance & Danger Zone": "صيانة النظام والعمليات الحساسة",
  "Purge all dynamic caches?": "هل تريد مسح جميع الملفات المؤقتة الديناميكية؟",
  "Rebuild all search indices?": "هل تريد إعادة بناء فهارس البحث؟",
  "Purge All Dynamic Caches": "مسح البيانات المؤقتة",
  "Flushes cached posts, settings and author listings.":
    "يمسح النسخ المؤقتة للمقالات والإعدادات وقوائم الكتّاب.",
  "Purging...": "جارٍ المسح...",
  "Purge cache": "مسح المؤقت",
  "Rebuild Search Indices": "إعادة بناء فهارس البحث",
  "Reindexes published articles and pages for search.":
    "يعيد فهرسة المقالات والصفحات المنشورة للبحث.",
  "Reindexing...": "جارٍ الفهرسة...",
  Reindex: "إعادة الفهرسة",
  "Database Purge & Reset Policy": "سياسة إعادة تعيين قاعدة البيانات",
  "Database reset is restricted in production. Use this authenticated CLI command only in a test environment:":
    "إعادة تعيين قاعدة البيانات مقيدة في الإنتاج. استخدم الأمر التالي فقط في بيئة اختبار مصرح بها:",
  "Discard all unsaved settings changes?":
    "هل تريد تجاهل جميع تغييرات الإعدادات غير المحفوظة؟",
  "Discard changes": "تجاهل التغييرات",
  "Back to settings sections": "العودة إلى أقسام الإعدادات",
  "Close manager": "إغلاق الإدارة",
  "The details used to identify your publication around the web and in search results.":
    "البيانات التي تعرّف بمنشورك في المواقع ومحركات البحث.",
  "Search engine & social cards": "الظهور في البحث ووسائل التواصل",
  "Preview how your publication appears in Google search engine results and social media embeds.":
    "عاين طريقة ظهور منشورك في نتائج Google وبطاقات المشاركة.",
  "Enable password protection to restrict access to your publication during staging or private launches.":
    "احمِ موقعك بكلمة مرور أثناء التجهيز أو الإطلاق الخاص.",
  "Manage team members, authors, editors, and administrators with role-based access control.":
    "إدارة الكتاب والمحررين والمسؤولين وصلاحيات كل دور.",
  "Manage staff": "إدارة الفريق",
  "Manage your publication logo and favicon.": "إدارة شعار الموقع وأيقونته.",
  Customize: "تخصيص",
  "Customize the header navigation bar and footer links displayed on your publication.":
    "نظّم روابط الترويسة والتذييل التي تظهر للزوار.",
  "Choose how your publication looks and feels with official and custom responsive themes.":
    "اختر مظهر موقعك من القوالب الرسمية والمخصّصة المتجاوبة.",
  "Change theme": "تغيير القالب",
  "Highlight important news, product launches, or special announcements at the top of your site.":
    "اعرض الأخبار والإعلانات المهمة أعلى الموقع.",
  "Subscription access & portal": "التسجيل ووصول الأعضاء",
  "Configure who can sign up, access member-only content, and preview reader portal popups.":
    "اضبط تسجيل القراء وصلاحيات المحتوى الحصري وواجهة العضوية.",
  "Set up subscription tiers and connect Stripe to accept recurring paid memberships.":
    "أنشئ الخطط واربط Stripe لاستقبال الاشتراكات المتجددة.",
  "Manage tiers": "إدارة الخطط",
  "Create discount codes and special introductory offers to accelerate member acquisition.":
    "أنشئ رموز الخصم والعروض التعريفية لجذب الأعضاء.",
  "Manage offers": "إدارة العروض",
  "Configure default email sender identity, SMTP delivery credentials, and newsletter branding.":
    "اضبط هوية المرسل وإعدادات SMTP وهوية الرسائل البريدية.",
  "Configure email": "إعداد البريد",
  "Connect Google Analytics 4, Plausible, or PostHog to measure visitor engagement.":
    "اربط Google Analytics 4 أو Plausible أو PostHog لتحليل تفاعل الزوار.",
  "Enable reader discussions on published stories and set moderation filters.":
    "فعّل نقاشات القراء وحدد قواعد الإشراف على التعليقات.",
  "Recommend other independent publications to your readers to exchange audience growth.":
    "اقترح منشورات مستقلة أخرى لتبادل الوصول إلى القراء.",
  "Inject custom CSS styles, meta tags, and JavaScript trackers into the site header or footer.":
    "أضف أنماط CSS وعناصر Meta وأكواد JavaScript إلى ترويسة الموقع أو تذييله.",
  "Edit code": "تحرير الكود",
  "Manage built-in services (Unsplash, Zapier), custom API keys, and real-time webhook endpoints.":
    "إدارة الخدمات المدمجة ومفاتيح API وخطافات Webhook.",
  "Monitor database and Redis health, and perform global cache invalidations.":
    "راقب حالة قاعدة البيانات وRedis ونفّذ إجراءات تحديث التخزين المؤقت.",
  Maintain: "صيانة",
  "Transfer supported publication settings and redirects using Vibress JSON.":
    "انقل إعدادات الموقع وإعادات التوجيه المدعومة باستخدام ملف JSON من Vibress.",
  "Export settings and redirects": "تصدير الإعدادات وإعادات التوجيه",
  "Create a Vibress JSON export of publication settings and redirects. Secrets are excluded.":
    "أنشئ ملف JSON من Vibress يضم إعدادات الموقع وإعادات التوجيه دون البيانات السرية.",
  "Import settings and redirects": "استيراد الإعدادات وإعادات التوجيه",
  "Choose a Vibress version 1 JSON file. Only supported settings and redirects are imported.":
    "اختر ملف JSON بالإصدار الأول من Vibress. يقتصر الاستيراد على الإعدادات وإعادات التوجيه المدعومة.",
  "Choose JSON file": "اختيار ملف JSON",
  "Create export": "إنشاء ملف تصدير",
  "Export job created": "أُنشئت مهمة التصدير",
  "Import job created": "أُنشئت مهمة الاستيراد",
  "Export failed": "فشل التصدير",
  "Import failed": "فشل الاستيراد",
  "Job ID": "معرّف المهمة",
  "Open tools": "فتح الأدوات",
  "Immutable security trail of administrative actions, logins, and setting modifications.":
    "سجل مراجعة غير قابل للتعديل لعمليات الإدارة وتسجيل الدخول وتغيير الإعدادات.",
  "View audit trail": "عرض سجل التدقيق",
  "Danger zone & maintenance": "العمليات الحساسة والصيانة",
  "High-impact system maintenance, global cache invalidation, and destructive protection policies.":
    "إجراءات صيانة مؤثرة وسياسات حماية العمليات الحساسة.",
  "Access zone": "فتح منطقة العمليات الحساسة",
  Preview: "معاينة",
  "Some settings need attention": "تحتاج بعض الإعدادات إلى مراجعة",
  "Confirm settings change": "تأكيد تغيير الإعدادات",
  "Uninstall theme": "إلغاء تثبيت القالب",
  "Manage navigation": "إدارة قوائم التنقل",
  "Header link": "رابط الترويسة",
  "Footer link": "رابط التذييل",
  "Close editor": "إغلاق المحرر",
  "Changes are saved using the main Save changes bar.":
    "تُحفظ التغييرات باستخدام شريط حفظ التغييرات الرئيسي.",
  Remove: "إزالة",
  Configure: "ضبط",
  "Enable site password protection": "تفعيل حماية الموقع بكلمة مرور",
  "Allow new member signups": "السماح بتسجيل أعضاء جدد",
  "Default newsletter opt-in": "الاشتراك التلقائي بالنشرة البريدية",
  "Your publication": "منشورك",
  "Illustrative search and social previews":
    "معاينات توضيحية للبحث ووسائل التواصل",
  Configured: "تم الإعداد",
  "Not configured": "لم يُضبط",
  "Email delivery": "إعدادات البريد الإلكتروني",
  "Developer integrations": "تكاملات المطورين",
  "Import and export": "الاستيراد والتصدير",
  "Subscription tiers": "خطط الاشتراك",
  Recommendations: "التوصيات",
  "Themes manager": "إدارة القوالب",
  "No settings found": "لم يتم العثور على إعدادات",
  "Try a different keyword or clear your search to browse all settings.":
    "جرّب كلمة أخرى أو امسح البحث لاستعراض جميع الإعدادات.",
  "Save changes": "حفظ التغييرات",
  "Manage models": "إدارة النماذج",
  "Settings saved successfully.": "تم حفظ الإعدادات بنجاح.",
  "Some settings could not be saved. Please check the affected cards.":
    "تعذّر حفظ بعض الإعدادات. تحقّق من الأقسام المتأثرة.",
  Filter: "فلترة",
  Sort: "ترتيب",
  "Active filters": "الفلاتر النشطة",
  "Analytics overview": "نظرة عامة على التحليلات",
  "Refresh and retry the remaining items.":
    "حدّث القائمة وأعِد محاولة تنفيذ الإجراء على العناصر المتبقية.",
  "Unknown status": "حالة غير معروفة",
  Unpublish: "إلغاء النشر",
  "No posts yet": "لا توجد مقالات بعد",
  "No pages yet": "لا توجد صفحات بعد",
  "Create your first post to get started.": "أنشئ مقالتك الأولى للبدء.",
  "Create your first page to get started.": "أنشئ صفحتك الأولى للبدء.",
  "Results unavailable": "تعذّر تحميل النتائج",
  "All Pages": "جميع الصفحات",
  Loading: "جارٍ التحميل",
  "Clear filters": "مسح الفلاتر",
  "No posts yet. Create your first post to get started.":
    "لا توجد مقالات بعد. أنشئ مقالتك الأولى للبدء.",
  "No pages yet. Create your first page to get started.":
    "لا توجد صفحات بعد. أنشئ صفحتك الأولى للبدء.",
  "Skip to main content": "التخطي إلى المحتوى الرئيسي",
  "This media is in use and cannot be deleted.":
    "هذا الوسيط مستخدم في محتوى آخر ولا يمكن حذفه.",
  "Failed to load members:": "تعذّر تحميل الأعضاء:",
  "No active subscriptions found.": "لا توجد اشتراكات نشطة.",
  Plan: "الخطة",
  "Account Actions": "إجراءات الحساب",
  "Enable Account": "تفعيل الحساب",
  "Disable Account": "تعطيل الحساب",
  "Revoke All Sessions": "إلغاء جميع الجلسات",
  "Edit Tag": "تعديل الوسم",
  "New Tag": "وسم جديد",
  "Update existing tag metadata.": "تحديث بيانات الوسم الحالي.",
  "Create a tag to organize posts.": "أنشئ وسمًا لتنظيم المقالات.",
  "Unable to verify media usage. Deletion is disabled until references can be checked.":
    "تعذّر التحقق من استخدام الوسيط. تم تعطيل الحذف حتى يمكن التحقق من أماكن استخدامه.",
  "No tags created yet.": "لم يتم إنشاء وسوم بعد.",
  Resolve: "معالجة",
  Reject: "رفض",
  Hide: "إخفاء",
  Restore: "استعادة",
  "Delete Comment": "حذف التعليق",
  "View Moderation History": "عرض سجل الإشراف",
  "Resolve report": "معالجة البلاغ",
  "Close dialog": "إغلاق النافذة",
  "Delete tag?": "حذف الوسم؟",
  "This tag will be removed. Existing content will not be deleted.":
    "سيتم حذف الوسم دون حذف المحتوى المرتبط به.",
  "Optionally provide a reason for this moderation action to record in the audit log.":
    "يمكنك إضافة سبب اختياري لهذا الإجراء ليُسجل في سجل المراجعة.",
  "Reason (optional)...": "السبب (اختياري)...",
  "Moderation History": "سجل إجراءات الإشراف",
  Comment: "التعليق",
  "Loading audit trail...": "جارٍ تحميل سجل المراجعة...",
  "No moderation events recorded yet.": "لا توجد إجراءات إشراف مسجلة حتى الآن.",
  "Status transition": "تغيير الحالة",
  Actor: "المنفذ",
  "Pending Review": "بانتظار المراجعة",
  "No comments match the selected filter.":
    "لا توجد تعليقات تطابق التصفية المحددة.",
  "Deleted Member": "عضو محذوف",
  "No comment reports found.": "لا توجد بلاغات تعليقات.",
  "Comment ID": "معرّف التعليق",
  Reporter: "المبلّغ",
  open: "مفتوح",
  resolved: "تمت المعالجة",
  dismissed: "مرفوض",
  "You do not have permission to manage members.":
    "لا تملك صلاحية إدارة الأعضاء.",
  "Member account disabled.": "تم تعطيل حساب العضو.",
  "Member account enabled.": "تم تفعيل حساب العضو.",
  Revoked: "تم إلغاء",
  "active sessions": "جلسة نشطة",
  "Unable to revoke member sessions.": "تعذّر إلغاء جلسات العضو.",
  "Disable member account?": "تعطيل حساب العضو؟",
  "Enable member account?": "تفعيل حساب العضو؟",
  "Revoke all member sessions?": "إلغاء جميع جلسات العضو؟",
  "The member will no longer be able to sign in.":
    "لن يتمكن العضو من تسجيل الدخول بعد الآن.",
  "The member will be able to sign in again.":
    "سيتمكن العضو من تسجيل الدخول مجددًا.",
  "All active sessions for this member will be invalidated.":
    "سيتم إنهاء جميع الجلسات النشطة لهذا العضو.",
  "Verify media references before deleting.":
    "تحقق من أماكن استخدام الوسيط قبل حذفه.",
  "You do not have permission to upload media.": "لا تملك صلاحية رفع الوسائط.",
  "You do not have permission to edit media.": "لا تملك صلاحية تعديل الوسائط.",
  "You do not have permission to delete media.": "لا تملك صلاحية حذف الوسائط.",
  "Editorial overview": "نظرة عامة تحريرية",
  "Your editorial workspace at a glance.": "مساحة عملك التحريرية في لمحة.",
  "No dashboard data is available for your role.":
    "لا تتوفر بيانات لوحة تحكم لهذا الدور.",
  Descending: "تنازلي",
  Ascending: "تصاعدي",
  "Loading media library...": "جارٍ تحميل مكتبة الوسائط...",
  "Failed to load assets:": "تعذّر تحميل الوسائط:",
  "Upload images, audio, or video files to populate library.":
    "ارفع صورًا أو ملفات صوتية أو مقاطع فيديو لإثراء المكتبة.",
  "Delete Asset": "حذف الوسيط",
  "Save Changes": "حفظ التغييرات",
  "Display Name": "اسم العرض",
  "Direct URL": "الرابط المباشر",
  "Checking references...": "جارٍ التحقق من أماكن الاستخدام...",
  "Used in": "مستخدم في",
  locations: "مواضع",
  "No usage recorded": "لا توجد استخدامات مسجلة",
  "Delete media asset?": "حذف هذا الوسيط؟",
  "Deleting a media asset may affect content that uses it. Review usage references before confirming.":
    "قد يؤثر حذف الوسيط في المحتوى الذي يستخدمه. راجع أماكن الاستخدام قبل التأكيد.",
  Showing: "عرض",
  of: "من",
  "Rows per page": "عدد الصفوف في الصفحة",
  "Sort by": "ترتيب حسب",
  "Publication date": "تاريخ النشر",
  "Toggle sort direction": "تغيير اتجاه الترتيب",
  "Newest first": "الأحدث أولاً",
  "Oldest first": "الأقدم أولاً",
  Select: "تحديد",
  Done: "تم",
  "Select all on this page": "تحديد جميع عناصر هذه الصفحة",
  "Selection cleared for new view": "تم إلغاء التحديد للعرض الجديد",
  "Content filters": "فلاتر المحتوى",
  "Filter by status": "تصفية حسب الحالة",
  "Filter by media type": "تصفية حسب نوع الوسائط",
  "Bulk actions": "إجراءات جماعية",
  "selected on this page": "محدد في هذه الصفحة",
  "Delete selected content?": "حذف المحتوى المحدد؟",
  "Publish selected content?": "نشر المحتوى المحدد؟",
  "Unpublish selected content?": "إلغاء نشر المحتوى المحدد؟",
  "You are about to": "أنت على وشك",
  delete: "حذف",
  publish: "نشر",
  unpublish: "إلغاء نشر",
  "items on this page": "عنصرًا من هذه الصفحة",
  "Processing...": "جارٍ التنفيذ...",
  "Confirm delete": "تأكيد الحذف",
  "Confirm publish": "تأكيد النشر",
  "Confirm unpublish": "تأكيد إلغاء النشر",
  "Content status updated.": "تم تحديث حالة المحتوى.",
  completed: "اكتمل",
  failed: "فشل",
  "items updated successfully": "عنصرًا بنجاح",
  "Clear selection": "إلغاء التحديد",
  "Search posts by title or slug...": "ابحث في المقالات بالعنوان أو الرابط...",
  post: "مقالة",
  posts: "مقالات",
  pages: "صفحات",
  "All Media": "كل الوسائط",
  "Recently added": "الأحدث إضافةً",
  "File size": "حجم الملف",
  "Open asset details": "فتح تفاصيل الوسيط",
  "Asset Preview & Details": "معاينة الوسيط وتفاصيله",
  "Usage References": "أماكن الاستخدام",
  "Editorial workflow": "سير العمل التحريري",
  "Items that need attention": "عناصر تحتاج إلى متابعة",
  "View all posts": "عرض جميع المقالات",
  "Unable to load editorial tasks": "تعذّر تحميل المهام التحريرية",
  "Content waiting for editorial review": "محتوى بانتظار المراجعة التحريرية",
  "Unpublished posts in progress": "مقالات غير منشورة قيد العمل",
  "Posts queued for publication": "مقالات في قائمة النشر",
  Open: "فتح",
  "Analytics access is not available for your account.":
    "لا تتوفر صلاحية التحليلات لحسابك.",
  "Collaborative Studio Editing": "التحرير التعاوني في الاستوديو",
  "Edit and build content together in real time.":
    "حرّر المحتوى وأنشئه مع فريقك لحظيًا.",
  "Analytics for email sequences": "تحليلات سلاسل الرسائل البريدية",
  "Understand how your automated emails are performing.":
    "تعرّف على أداء رسائلك البريدية الآلية.",
  Owner: "المالك",
  Admin: "مسؤول",
  Editor: "محرر",
  Contributor: "مساهم",
  Staff: "الفريق",
  "What's new": "المستجدات",
  "Learn more": "اعرف المزيد",
  "Close notification": "إغلاق الإشعار",
  "No activity in this period": "لا يوجد نشاط خلال هذه الفترة",
  "Activity will appear here when data is available.":
    "ستظهر البيانات هنا عند تسجيل نشاط جديد.",
  "Save failed": "فشل الحفظ",
  "Version conflict": "تعارض في النسخة",
  "Version Conflict Detected:": "تم اكتشاف تعارض في النسخة:",
  "This content was updated in another session.":
    "تم تعديل هذا المحتوى من جلسة أخرى.",
  "Reload Latest": "تحميل أحدث نسخة",
  Saved: "تم الحفظ",
  words: "كلمة",
  "min read": "دقيقة قراءة",
  "Switch interface language": "تغيير لغة الواجهة",
  "Activity trend": "اتجاه النشاط",
  "View data": "عرض البيانات",
  "Hide data": "إخفاء البيانات",
  "Top posts": "أفضل المقالات",
  "Navigation menu": "قائمة التنقل",
  "Search & commands": "البحث والأوامر",
  "Clear search": "مسح البحث",
  "Collapse Posts": "طي المقالات",
  "Expand Posts": "توسيع المقالات",
  "Compare Revisions": "مقارنة النسخ",
  Collaborate: "التعاون",
  "Publication status": "حالة النشر",
  Post: "مقالة",
  "Publish Now": "انشر الآن",
  "Publish Page": "نشر الصفحة",
  Update: "تحديث",
  "Update Page": "تحديث الصفحة",
  visitors: "الزوار",
  members: "الأعضاء",
  "In Review": "قيد المراجعة",
  "Changes Requested": "مطلوب تعديلات",
  Diff: "الفروقات",
  "(Untitled)": "(بدون عنوان)",
  "More actions": "إجراءات أخرى",
  "In review": "قيد المراجعة",
  "Changes requested": "مطلوب تعديلات",
  Approved: "معتمد",
  "Try a different search or filter.": "جرّب بحثًا أو تصفية مختلفة.",
  Refresh: "تحديث",
  "Copy URL": "نسخ الرابط",
  Copied: "تم النسخ",
  "Plugin pages": "صفحات الإضافات",
  "Open page": "فتح الصفحة",
  "Native Admin Pages": "صفحات الإدارة الأصلية",
  LMS: "نظام التعلّم (LMS)",
  "Failed plugin events": "أحداث الإضافات الفاشلة",
  "Failed to load plugin events": "تعذّر تحميل أحداث الإضافات",
  "Plugin event replay failed": "فشل طلب إعادة تشغيل حدث الإضافة",
  "Only events from this publication are shown. A retry may repeat side effects.":
    "تُعرض أحداث هذا الموقع فقط. قد تؤدي إعادة المحاولة إلى تكرار الآثار الجانبية.",
  "Loading failed events...": "جارٍ تحميل الأحداث الفاشلة...",
  "No failed events in this page.": "لا توجد أحداث فاشلة في هذه الصفحة.",
  Attempts: "المحاولات",
  "Retrying may run the same operation again. Confirm only after reviewing the side effects.":
    "قد تؤدي إعادة المحاولة إلى تنفيذ العملية نفسها مجددًا. أكّد فقط بعد مراجعة الآثار الجانبية.",
  "Confirm replay": "تأكيد إعادة التشغيل",
  "Review replay": "مراجعة إعادة التشغيل",
  "Load more events": "تحميل أحداث إضافية",

  "Read-only plugin view": "عرض الإضافة للقراءة فقط",
  "Allow this plugin to change data for this publication?":
    "هل تسمح لهذه الإضافة بتعديل بيانات الموقع الحالي؟",
  "Unable to load plugin view.": "تعذر تحميل صفحة الإضافة.",
  "Loading plugin view...": "جارٍ تحميل صفحة الإضافة...",
  "Plugin records": "سجلات الإضافة",
  "Unable to load plugin records.": "تعذّر تحميل سجلات الإضافة.",
  "Loading plugin records...": "جارٍ تحميل سجلات الإضافة...",
  "Choose plugin resource": "اختيار مورد الإضافة",
  "Record ID": "معرّف السجل",
  "Filter field": "حقل التصفية",
  "Exact value": "القيمة المطابقة",
  "Apply filter": "تطبيق التصفية",
  "No plugin records.": "لا توجد سجلات للإضافة.",
  "Plugin record editor": "محرر سجلات الإضافة",
  "Domain workflow": "سير عمل الإضافة",
  "Create draft": "إنشاء مسودة",
  "Save draft": "حفظ المسودة",
  Publish: "نشر",
  "Published items cannot be edited.": "لا يمكن تعديل العناصر المنشورة.",
  "Save your changes before publishing.": "احفظ تعديلاتك قبل النشر.",
  "Discard unsaved plugin changes?":
    "هل تريد تجاهل تغييرات الإضافة غير المحفوظة؟",
  "Confirm publish this record?": "هل تريد نشر هذا السجل؟",
  "Confirm saving this draft?": "هل تريد تأكيد حفظ هذه المسودة؟",
  "Workflow action rejected.": "تم رفض العملية.",
  "Workflow action failed.": "تعذّر تنفيذ العملية.",
  "Draft saved successfully.": "تم حفظ المسودة بنجاح.",
  "Course published successfully.": "تم نشر الدورة بنجاح.",
  "Record published successfully.": "تم نشر السجل بنجاح.",
  "Create record": "إنشاء سجل",
  "Edit record": "تعديل السجل",
  "Save plugin record": "حفظ سجل الإضافة",
  "Confirm plugin record change?": "هل تريد تأكيد تعديل سجل الإضافة؟",
  "Invalid plugin record data.": "بيانات سجل الإضافة غير صحيحة.",
  "Plugin record saved.": "تم حفظ سجل الإضافة.",
  "No plugin data available.": "لا تتوفر بيانات للإضافة.",
  "Themes Manager": "إدارة القوالب",
  "Currently published theme": "القالب المنشور حاليًا",
  "Other themes": "قوالب أخرى",
  "Published on your site": "منشور على موقعك",
  "Preview this theme using your actual publication content.":
    "عاين القالب بمحتوى موقعك الفعلي.",
  "Preview theme": "معاينة القالب",
  "Inline preview could not be displayed.": "تعذّر عرض المعاينة داخل اللوحة.",
  "Try the full preview in a new tab or refresh your preview link.":
    "افتح المعاينة الكاملة في تبويب جديد أو حدّث الرابط.",
  "Inline preview is limited; use the new-tab link for interactive features.":
    "المعاينة داخل اللوحة محدودة؛ افتح تبويبًا جديدًا لتجربة الميزات التفاعلية.",
  "Design changes overview": "ملخص التغييرات",
  "This panel reflects field values only, not a live website preview. Save settings to preview the published rendering.":
    "يعرض هذا القسم قيم الإعدادات فقط، وليس معاينة مباشرة للموقع. احفظ الإعدادات ثم استخدم المعاينة الفعلية.",
  "All changes saved": "جميع التغييرات محفوظة",
  "Selected colors": "الألوان المحددة",
  "Theme layout and script behavior must be checked in the full preview.":
    "تحقّق من التخطيط والميزات التفاعلية في المعاينة الكاملة.",
  "The default Vibress theme with a clean reading layout.":
    "القالب الافتراضي بتخطيط قراءة واضح وأنيق.",
  "A stark, typography-first minimal theme.":
    "قالب بسيط يضع الخطوط والقراءة في المقدمة.",
  "A beautiful Molten theme ported to Vibress.":
    "قالب Molten بتصميم تحريري مميز مكيّف لـVibress.",
  "Refresh preview": "تحديث المعاينة",
  "Theme preview": "معاينة القالب",
  "Preview only — your published site is unchanged.":
    "معاينة فقط — لن يتغير موقعك المنشور.",
  "Open preview in new tab": "فتح المعاينة في تبويب جديد",
  "Preview device size": "حجم جهاز المعاينة",
  Desktop: "كمبيوتر",
  Tablet: "جهاز لوحي",
  Mobile: "جوال",
  "Saved theme settings": "إعدادات القالب المحفوظة",
  Light: "فاتح",
  Dark: "داكن",
  Auto: "تلقائي",
  "Modern sans-serif": "خط حديث بلا زوائد",
  "Elegant serif": "خط زخرفي أنيق",
  "Logo on cover": "الشعار على الغلاف",
  "Logo in the middle": "الشعار في المنتصف",
  Stacked: "تخطيط متراص",
  "Center aligned": "محاذاة للمنتصف",
  "Left aligned": "محاذاة لليسار",
  Hidden: "مخفي",
  "Sans-serif": "خط بلا زوائد",
  Serif: "خط بزخارف",
  Magazine: "مجلة",
  Highlight: "إبراز",
  Classic: "كلاسيكي",
  "Logo on the left": "الشعار على اليسار",
  "Up to 390px": "حتى 390 بكسل",
  "Scroll horizontally to inspect large preview widths.":
    "مرّر أفقيًا لاستعراض معاينات الشاشات الكبيرة.",
  "Loading preview...": "جارٍ تحميل المعاينة...",
  "The preview uses saved theme settings. Unsaved edits are not shown. Preview links expire automatically.":
    "تعرض المعاينة الإعدادات المحفوظة فقط. لا تظهر التغييرات غير المحفوظة، وتنتهي صلاحية روابط المعاينة تلقائيًا.",
  "Preparing preview...": "جارٍ تجهيز المعاينة...",
  "Installing theme...": "جارٍ تثبيت القالب...",
  "Close themes drawer": "إغلاق استوديو القوالب",
  "Close theme upload": "إغلاق نافذة رفع القالب",
  "Refresh themes": "تحديث قائمة القوالب",
  "If the preview did not open, use this link.":
    "إذا لم تُفتح المعاينة تلقائيًا، استخدم هذا الرابط.",
  "Accent Color": "اللون البارز",
  "Background Color": "لون الخلفية",
  "Content Width": "عرض المحتوى",
  "Color Scheme": "نظام الألوان",
  "Title Font": "خط العنوان",
  "Body Font": "خط النص",
  "Navigation Layout": "تخطيط التنقل",
  "Header Style": "نمط الترويسة",
  "Show Publication Cover": "إظهار غلاف الموقع",
  "Show Author": "إظهار الكاتب",
  "Show Publication Date": "إظهار تاريخ النشر",
  "Footer Text": "نص التذييل",
  "Show Related Posts": "إظهار المقالات ذات الصلة",
  "Theme preview is ready.": "المعاينة جاهزة.",
  "This replaces the currently published theme:":
    "سيحل محل القالب المنشور حاليًا:",
  "Current theme": "القالب الحالي",
  "ZIP file": "ملف ZIP",
  "Theme Studio": "استوديو القوالب",
  "Your themes": "قوالب موقعك",
  "Preview themes with your publication content before publishing.":
    "عاين القوالب بمحتوى موقعك قبل النشر.",
  "Search themes": "البحث في القوالب",
  "Search themes...": "البحث في القوالب...",
  "Filter themes": "تصفية القوالب",
  "All themes": "جميع القوالب",
  "Custom themes": "القوالب المخصّصة",
  "No matching themes.": "لا توجد قوالب مطابقة.",
  "No matching themes found.": "لم يتم العثور على قوالب مطابقة.",
  "Try adjusting your search terms or filter.":
    "جرّب تعديل كلمات البحث أو تصفية القوالب.",
  "No themes are installed in this publication.":
    "لا توجد قوالب مثبتة في هذا المنشور.",
  Uninstall: "إلغاء التثبيت",
  "Invalid HEX format. Use #RGB, #RGBA, #RRGGBB, or #RRGGBBAA.":
    "تنسيق HEX غير صالح. استخدم #RGB أو #RGBA أو #RRGGBB أو #RRGGBBAA.",
  "A valid HEX color is required.": "مطلوب لون HEX صالح.",
  "Please select a valid option.": "يرجى اختيار خيار صالح.",
  "This field is required.": "هذا الحقل مطلوب.",
  "Minimum length is": "الحد الأدنى للطول هو",
  "Value must be at least": "يجب أن تكون القيمة على الأقل",
  "Value must be at most": "يجب ألا تتجاوز القيمة",
  "Please enter a valid number.": "يرجى إدخال رقم صالح.",
  "Maximum length is": "الحد الأقصى للطول هو",
  "Fix validation errors before saving.": "يرجى تصحيح أخطاء الإدخال قبل الحفظ.",
  "Choose color (transparency is preserved).":
    "اختر لوناً (يتم الحفاظ على الشفافية).",
  "Some settings require correction before saving.":
    "تتطلب بعض الإعدادات التصحيح قبل الحفظ.",
  Range: "النطاق",
  Minimum: "الحد الأدنى",
  Maximum: "الحد الأقصى",
  "Screenshot of": "لقطة شاشة للقالب",
  "Screenshot not available": "صورة المعاينة غير متوفرة",
  "Published theme": "القالب المنشور",
  "Loading themes...": "جارٍ تحميل القوالب...",
  "Unable to load published theme.": "تعذر تحميل القالب المنشور.",
  "No active theme found.": "لم يُعثر على قالب نشط.",
  "Built-in": "مدمج",
  "Installed ZIP": "مثبّت من ZIP",
  "A responsive publication theme.": "قالب متجاوب للمواقع.",
  "Publish theme": "نشر القالب",
  "Publishing...": "جارٍ النشر...",
  "Publish this theme to your live website?":
    "هل تريد نشر هذا القالب على موقعك المباشر؟",
  "Theme published successfully.": "تم نشر القالب بنجاح.",
  "Failed to publish theme.": "تعذر نشر القالب.",
  "Theme uninstalled.": "تم إلغاء تثبيت القالب.",
  "Failed to uninstall theme.": "تعذر إلغاء تثبيت القالب.",
  "Uninstall this theme?": "هل تريد إلغاء تثبيت هذا القالب؟",
  "Failed to load themes.": "تعذر تحميل القوالب.",
  "Loading theme catalog...": "جارٍ تحميل قائمة القوالب...",
  "No themes discovered.": "لا توجد قوالب متاحة.",
  "Your browser blocked the preview tab.": "منع المتصفح فتح تبويب المعاينة.",
  "Open preview": "فتح المعاينة",
  "Upload ZIP": "رفع قالب ZIP",
  "Upload Theme Package": "رفع حزمة القالب",
  "Choose ZIP file": "اختيار ملف ZIP",
  "Drop theme.zip here": "أسقط ملف theme.zip هنا",
  "or click to browse": "أو اضغط لاختيار الملف",
  "Please select a valid .zip archive file.": "يرجى اختيار ملف ZIP صالح.",
  "Failed to install theme package.": "تعذر تثبيت حزمة القالب.",
  "Theme Installed Successfully!": "تم تثبيت القالب بنجاح!",
  Install: "تثبيت",
  Colors: "الألوان",
  Typography: "الخطوط",
  Layout: "التخطيط",
  General: "عام",
  "Theme settings": "إعدادات القالب",
  "Theme settings for": "إعدادات القالب",
  "Back to themes": "العودة إلى القوالب",
  "Save Settings": "حفظ الإعدادات",
  "Loading settings...": "جارٍ تحميل الإعدادات...",
  "Theme settings saved.": "تم حفظ إعدادات القالب.",
  "Failed to open theme preview.": "تعذر فتح معاينة القالب.",
  "Failed to load theme settings.": "تعذر تحميل إعدادات القالب.",
  "Failed to save theme settings.": "تعذر حفظ إعدادات القالب.",
  "Discard unsaved theme settings changes?":
    "هل تريد تجاهل التغييرات غير المحفوظة لإعدادات القالب؟",
  "Edit presentation options for this publication. Changes to inactive themes take effect on activation.":
    "عدّل مظهر هذه المطبوعة. تُطبّق تغييرات القوالب غير النشطة عند تفعيلها.",
  "This theme does not define any customizable fields in settings.json.":
    "لا يحتوي هذا القالب على حقول قابلة للتخصيص في settings.json.",
  Choose: "اختيار",
  "hex value": "قيمة اللون",
  "Choosing a color with this picker replaces its alpha value.":
    "اختيار لون باستخدام هذه الأداة يستبدل قيمة الشفافية.",
  "Social links": "روابط التواصل الاجتماعي",
  "Connect your publication's profiles. Themes can display them anywhere.":
    "اربط حسابات موقعك؛ ويمكن للقوالب عرضها في أي موضع.",
  links: "روابط",
  Manage: "إدارة",
  "Social links appear in built-in theme footers. Changes are saved with Site settings.":
    "تظهر روابط التواصل في تذييل القوالب المدمجة، وتُحفظ مع إعدادات الموقع.",
  "Social profile": "حساب تواصل اجتماعي",
  Label: "التسمية",
  "Profile URL (HTTPS)": "رابط الحساب (HTTPS)",
  "Move link up": "نقل الرابط للأعلى",
  "Move link down": "نقل الرابط للأسفل",
  "Remove social link": "حذف رابط التواصل",
  "Add social link": "إضافة رابط تواصل",
  "A unique label and an HTTPS profile URL are required. Maximum 20 links.":
    "يجب إدخال تسمية ورابط HTTPS لكل حساب. الحد الأقصى ٢٠ رابطًا.",
  Featured: "مميز",
  "Feature this post": "تمييز هذا المقال",
  "Allow themes to highlight this post when published.":
    "السماح للقوالب بإبراز هذا المقال عند نشره.",
  "Translation Matrix": "مصفوفة الترجمة",
  "Manage multilingual content coverage, editorial review workflows, and localization health.":
    "إدارة تغطية المحتوى متعدد اللغات والمراجعات التحريرية وصحة التوطين.",
  "Review Queue": "قائمة المراجعة",
  "Manage Locales": "إدارة اللغات",
  "Refresh matrix": "تحديث المصفوفة",
  "Source Content": "المحتوى الأصلي",
  "Posts & Pages published in": "المقالات والصفحات المنشورة بلغة",
  "Overall Coverage": "التغطية الإجمالية",
  "Stale (Outdated)": "ترجمات قديمة",
  "Source modified after translation": "تغير المحتوى الأصلي بعد الترجمة",
  "Awaiting Review": "بانتظار المراجعة",
  "Drafts & AI translations to approve": "مسودات وترجمات آلية بانتظار الموافقة",
  "Search content title or slug...": "ابحث عن عنوان المحتوى أو رابطه...",
  "All Content": "كل المحتوى",
  "All Statuses": "جميع الحالات",
  "Needs Review": "بحاجة إلى مراجعة",
  "Draft / In Progress": "مسودة / قيد التنفيذ",
  Missing: "غير مترجم",
  "Submit for Review": "إرسال للمراجعة",
  "Clear Selection": "إلغاء التحديد",
  "Loading translation matrix...": "جارٍ تحميل مصفوفة الترجمة...",
  "Content Item": "عنصر المحتوى",
  "Editorial Review Queue": "قائمة المراجعة التحريرية",
  "Prioritized translation tasks: stale published content, review submissions, and missing coverage.":
    "مهام الترجمة حسب الأولوية: المحتوى القديم وطلبات المراجعة والترجمات الناقصة.",
  "Refresh Queue": "تحديث القائمة",
  "Stale Translations": "الترجمات التي تحتاج تحديثًا",
  "Live published content whose source was modified.":
    "محتوى منشور تغير أصله بعد الترجمة.",
  "AI translations & submitted drafts awaiting approval.":
    "الترجمات الآلية والمسودات المقدمة بانتظار الموافقة.",
  Untranslated: "غير مترجم",
  "Published content without translation in active locales.":
    "محتوى منشور دون ترجمة إلى اللغات المفعّلة.",
  "Loading review queue...": "جارٍ تحميل قائمة المراجعة...",
  "All caught up!": "لا توجد مهام معلقة!",
  "No items currently require attention in this category.":
    "لا توجد عناصر تحتاج متابعة في هذا القسم حاليًا.",
  "AI Generated": "أنشئت بالذكاء الاصطناعي",
  Approve: "موافقة",
  Matrix: "المصفوفة",
  "Translation Workspace": "مساحة عمل الترجمة",
  "Save Draft": "حفظ المسودة",
  "Publish Translation": "نشر الترجمة",
  "Source content was modified after this translation was created.":
    "تغير المحتوى الأصلي بعد إنشاء هذه الترجمة.",
  "Modified fields:": "الحقول المعدلة:",
  "AI Translation Assistant": "مساعد الترجمة بالذكاء الاصطناعي",
  "Generates an editorial draft in": "ينشئ مسودة قابلة للمراجعة بلغة",
  "safely in 'Needs Review' status.": "ويضعها في حالة بحاجة إلى مراجعة.",
  "Auto (Failover)": "تلقائي (مع بديل احتياطي)",
  "Translating...": "جارٍ الترجمة...",
  "Translate Draft": "ترجمة المسودة",
  "Translated Title": "العنوان المترجم",
  "Localized Slug": "معرّف الرابط باللغة المختارة",
  "SEO & Meta Configuration": "إعدادات SEO والبيانات الوصفية",
  "Translation saved successfully.": "تم حفظ الترجمة.",
  "Submitted for review successfully.": "أُرسلت الترجمة للمراجعة.",
  "Translation approved.": "تمت الموافقة على الترجمة.",
  "Translation published successfully!": "تم نشر الترجمة بنجاح!",
  "Create New Post": "إنشاء مقال جديد",
  "Write a new blog article or story": "كتابة مقال أو قصة جديدة",
  "Create New Page": "إنشاء صفحة جديدة",
  "Create a standalone static page": "إنشاء صفحة ثابتة مستقلة",
  "Switch to Light Mode": "التبديل إلى الوضع الفاتح",
  "Switch to Dark Mode": "التبديل إلى الوضع الداكن",
  "Toggle interface visual theme": "تبديل مظهر واجهة الإدارة",
  "Open public website in a new tab": "فتح الموقع العام في علامة تبويب جديدة",
  "Analytics Dashboard": "لوحة التحليلات",
  "Overview of visitors, traffic, and growth":
    "نظرة عامة على الزوار والزيارات والنمو",
  "All Posts": "جميع المقالات",
  "Manage articles, stories, and publications":
    "إدارة المقالات والقصص والمحتوى المنشور",
  "Draft Posts": "مسودات المقالات",
  "View and edit unpublished drafts": "عرض المسودات غير المنشورة وتعديلها",
  "Scheduled Posts": "المقالات المجدولة",
  "Posts queued for automatic publication": "مقالات معدّة للنشر التلقائي",
  "Published Posts": "المقالات المنشورة",
  "Live posts visible on your website": "المقالات المنشورة على موقعك",
  "Manage static pages (About, Contact, Terms)":
    "إدارة الصفحات الثابتة كالتعريف والتواصل والشروط",
  "Tags Manager": "إدارة الوسوم",
  "Organize content with tags and categories":
    "تنظيم المحتوى بالوسوم والتصنيفات",
  "Upload and manage images, video, and audio files":
    "رفع الصور ومقاطع الفيديو والملفات الصوتية وإدارتها",
  "Members & Subscribers": "الأعضاء والمشتركون",
  "Manage registered members and email subscribers":
    "إدارة الأعضاء المسجلين ومشتركي البريد الإلكتروني",
  "Community & Comments": "المجتمع والتعليقات",
  "Moderate member discussions and comments":
    "الإشراف على مناقشات الأعضاء والتعليقات",
  "Site Settings (Themes & Storage)": "إعدادات الموقع (القوالب والتخزين)",
  "Customize themes, design styling, and asset storage":
    "تخصيص القوالب والمظهر وتخزين الوسائط",
  "Membership Settings (Tiers & Access)": "إعدادات العضوية (المستويات والوصول)",
  "Growth Settings (Newsletters & Analytics)":
    "إعدادات النمو (النشرات والتحليلات)",
  "Advanced Settings (Platform & Operations)":
    "الإعدادات المتقدمة (المنصة والعمليات)",
  "End your current admin session securely": "إنهاء جلسة الإدارة الحالية بأمان",
  Content: "المحتوى",
  Navigation: "التنقل",
  "Search commands, actions, settings...":
    "ابحث عن الأوامر والإجراءات والإعدادات...",
  "No matching commands found for": "لم يُعثر على أوامر مطابقة لـ",
  "Navigation:": "التنقل:",
  "Select:": "الاختيار:",
  "Vibress Fast Command Bar": "شريط أوامر Vibress السريعة",
  "Settings / Advanced": "الإعدادات / المتقدمة",
  "Define reusable content structures, fields, relations, and validation rules.":
    "تعريف هياكل المحتوى القابلة لإعادة الاستخدام والحقول والعلاقات وقواعد التحقق.",
  "Create Model": "إنشاء نموذج",
  Entries: "الإدخالات",
  Model: "النموذج",
  "API Slug": "معرّف واجهة API",
  Fields: "الحقول",
  "Loading models…": "جارٍ تحميل النماذج…",
  "content models": "نماذج محتوى",
  "Search content models": "البحث في نماذج المحتوى",
  "Search models by name or slug": "البحث عن النماذج بالاسم أو معرّف الرابط",
  "Loading content models…": "جارٍ تحميل نماذج المحتوى…",
  "No content models yet": "لا توجد نماذج محتوى بعد",
  "No matching models": "لا توجد نماذج مطابقة",
  "Create your first custom content type to structure editorial entries.":
    "أنشئ أول نموذج محتوى مخصص لتنظيم المدخلات التحريرية.",
  "Try a different name, slug, or description.":
    "جرّب اسمًا أو معرّف رابط أو وصفًا مختلفًا.",
  Delete: "حذف",
  "Back to content models": "العودة إلى نماذج المحتوى",
  "Filter collection entries": "تصفية مدخلات المجموعة",
  "Search entries": "البحث عن الإدخالات",
  "Search collection entries...": "ابحث عن مدخلات المحتوى...",
  "Filter publication status": "تصفية حالة النشر",
  "Sort entries": "ترتيب المدخلات",
  "Collection entries": "مدخلات المحتوى",
  "Collection entries pages": "صفحات مدخلات المحتوى",
  "New Entry": "إدخال جديد",
  "All statuses": "جميع الحالات",
  Archived: "مؤرشف",
  "Newest created": "الأحدث إنشاءً",
  "Recently updated": "الأحدث تعديلًا",
  "Last Updated": "آخر تعديل",
  "Loading collection entries...": "جارٍ تحميل المدخلات...",
  "No matching entries": "لا توجد مدخلات مطابقة",
  "No Entries Yet": "لا توجد مدخلات بعد",
  "Adjust the search or filters to find other entries.":
    "غيّر البحث أو التصفية للعثور على مدخلات أخرى.",
  "Create your first entry in this structured content collection.":
    "أنشئ أول إدخال في مجموعة المحتوى المنظم.",
  "Create Entry": "إنشاء إدخال",
  "Edit Entry": "تعديل الإدخال",
  "Delete Entry": "حذف الإدخال",
  "Date range": "النطاق الزمني",
  "This action cannot be undone.": "لا يمكن التراجع عن هذا الإجراء.",
  "Failed to delete entry": "تعذّر حذف الإدخال",
  "Deleting...": "جارٍ الحذف...",
  Previous: "السابق",
  Next: "التالي",
  Page: "صفحة",
  "Access Restricted": "الوصول مقيّد",
  "You do not have the required permission": "ليست لديك الصلاحية المطلوبة",
  "to view this section.": "لعرض هذا القسم.",
  "You do not have sufficient permissions to access this administrative area.":
    "ليست لديك الصلاحيات الكافية للوصول إلى هذا القسم من الإدارة.",
  "Back to Dashboard": "العودة إلى لوحة التحكم",
  "Page Not Found": "الصفحة غير موجودة",
  "The route": "المسار",
  "does not exist in Vibress Admin.": "غير موجود في لوحة إدارة Vibress.",
  "Last 7 days": "آخر 7 أيام",
  "Last 30 days": "آخر 30 يومًا",
  "Last 90 days": "آخر 90 يومًا",
  New: "جديد",
  "No traffic yet": "لا توجد زيارات حتى الآن",
  "Unable to load analytics": "تعذّر تحميل التحليلات",
  Overview: "نظرة عامة",
  "Web traffic": "زيارات الموقع",
  "View details": "عرض التفاصيل",
  "Unique Visitors": "الزوار الفريدون",
  "LATEST POST PERFORMANCE": "أداء أحدث مقال",
  "TOP POSTS IN THE LAST 30 DAYS": "أهم المقالات في آخر 30 يومًا",
  "No published posts yet.": "لا توجد مقالات منشورة بعد.",
  "No traffic yet.": "لا توجد زيارات حتى الآن.",
  By: "بواسطة",
  Views: "المشاهدات",
  "Total views": "إجمالي المشاهدات",
  "Unique visitors": "الزوار الفريدون",
  "Top Content": "أكثر المحتويات زيارة",
  "Top Sources": "أهم مصادر الزيارات",
  Referrals: "المصادر المُحيلة",
  "Average Open Rate": "متوسط معدل الفتح",
  "Average Click Rate": "متوسط معدل النقر",
  "Total Emails Sent": "إجمالي الرسائل المرسلة",
  "Total Free Members": "إجمالي الأعضاء المجانيين",
  "Total Paid Members": "إجمالي الأعضاء المدفوعين",
  views: "مشاهدات",
  Analytics: "التحليلات",
  "View site": "عرض الموقع",
  Posts: "المقالات",
  Drafts: "المسودات",
  Scheduled: "المجدولة",
  Published: "المنشورة",
  Pages: "الصفحات",
  Translations: "الترجمات",
  Tags: "الوسوم",
  "Media Library": "مكتبة الوسائط",
  Members: "الأعضاء",
  Comments: "التعليقات",
  Settings: "الإعدادات",
  Plugins: "الإضافات",
  "Manage installed plugins and trusted extensions.":
    "إدارة الإضافات المثبتة والتوسعات المعتمدة.",
  "Installed plugins": "الإضافات المثبتة",
  "Available approved plugins": "الإضافات المعتمدة المتاحة",
  "Approved updates": "التحديثات المعتمدة",
  "Plugin activity": "نشاط الإضافات",
  "Plugin audit history": "سجل تدقيق الإضافة",
  "Plugin settings updated": "تحديث إعدادات الإضافة",
  "Plugin secret revoked": "إلغاء سر الإضافة",
  "Plugin enabled in publication": "تمكين الإضافة في الموقع",
  "Plugin disabled in publication": "تعطيل الإضافة في الموقع",
  "Plugin event replay requested": "طلب إعادة تشغيل حدث الإضافة",
  "This history includes selected audited actions for the current publication, not every plugin lifecycle event.":
    "يعرض هذا السجل عمليات مدققة محددة للموقع الحالي، وليس جميع أحداث دورة حياة الإضافة.",
  "Loading plugin activity...": "جارٍ تحميل سجل نشاط الإضافة...",
  "Failed to load plugin activity": "تعذّر تحميل سجل نشاط الإضافة",
  "No audited plugin activity on this page.":
    "لا يوجد نشاط مدقق في هذه الصفحة.",
  "Load more activity": "تحميل المزيد من النشاط",
  "No publication-scoped plugins installed.":
    "لا توجد إضافات مرتبطة بالموقع مثبّتة.",

  "Plugin sections": "أقسام الإضافات",
  "This view shows failed deliveries for active plugins enabled in the selected publication; it is not a complete audit history.":
    "تعرض هذه الصفحة عمليات التسليم الفاشلة للإضافات النشطة الممكّنة في الموقع الحالي، وليست سجل تدقيق كاملًا.",
  "No active plugins enabled in this publication.":
    "لا توجد إضافات نشطة وممكّنة في هذا الموقع.",
  "Failed to load plugins": "تعذّر تحميل الإضافات",
  "Refresh plugins": "تحديث الإضافات",
  "Loading plugins...": "جارٍ تحميل الإضافات...",
  "General settings": "الإعدادات العامة",
  Site: "الموقع",
  Membership: "العضوية",
  Growth: "النمو",
  Advanced: "المتقدمة",
  Help: "المساعدة",
  "View Live Site": "عرض الموقع المنشور",
  "Advanced & Platform": "الإعدادات المتقدمة والمنصة",
  "Sign Out": "تسجيل الخروج",
  "Publication Management Console": "لوحة إدارة الموقع",
  "Vibress Admin": "إدارة Vibress",
  "Sign In": "تسجيل الدخول",
  "Enter your email address to access your dashboard.":
    "أدخل بريدك الإلكتروني للوصول إلى لوحة التحكم.",
  "Email Address": "البريد الإلكتروني",
  Password: "كلمة المرور",
  "Signing in...": "جارٍ تسجيل الدخول...",
  Continue: "متابعة",
  "Session Secured": "الجلسة محمية",
  "Failed to login. Check credentials.":
    "تعذّر تسجيل الدخول. تحقق من بيانات الدخول.",
  "Toggle navigation menu": "إظهار أو إخفاء قائمة التنقل",
  "Open menu": "فتح القائمة",
  Search: "بحث",
  "Create new post": "إنشاء مقال جديد",
  "Toggle theme": "تبديل المظهر",
  "New Post": "مقال جديد",
  "Edit Post": "تعديل المقال",
  "New Page": "صفحة جديدة",
  "Edit Page": "تعديل الصفحة",
  Subscriptions: "الاشتراكات",
  Newsletters: "النشرات البريدية",
  Themes: "القوالب",
  Billing: "الفوترة",
  Storage: "التخزين",
  Platform: "المنصة",
  Operations: "العمليات",
  Intelligence: "الذكاء والتحليلات",
  "Site timezone & language": "لغة الموقع والمنطقة الزمنية",
  Close: "إغلاق",
  Edit: "تعديل",
  "Site Timezone": "المنطقة الزمنية للموقع",
  "Used for post scheduling and date formatting.":
    "تُستخدم لجدولة المقالات وتنسيق التواريخ.",
  Welcome: "مرحبًا",
  "Your site": "موقعك",
  "Your account": "حسابك",
  Ready: "جاهز",
  "About your site": "معلومات موقعك",
  "Site name": "اسم الموقع",
  Tagline: "الشعار النصي",
  Description: "الوصف",
  "Default language": "اللغة الأساسية",
  "Primary language": "اللغة الأساسية",
  "Additional content languages": "لغات محتوى إضافية",
  Back: "رجوع",
  "Install Vibress": "تثبيت Vibress",
  "Setting up Vibress…": "جارٍ إعداد Vibress…",
  "Vibress is ready.": "أصبح Vibress جاهزًا.",
  "Checking…": "جارٍ التحقق…",
  Check: "تحقق",
  "Loading…": "جارٍ التحميل…",
  Retry: "إعادة المحاولة",
  "Account menu": "قائمة الحساب",
  "Filter settings...": "تصفية الإعدادات...",
  "Content Models": "نماذج المحتوى",
  "Publication identity, localization, social metadata, and team permissions.":
    "هوية الموقع واللغات وبيانات المشاركة وصلاحيات الفريق.",
  "Visual presentation, theme selection, navigation menus, and public announcement banners.":
    "المظهر واختيار القوالب وقوائم التنقل والإعلانات العامة.",
  "Reader subscriptions, member access levels, Stripe Connect payments, and promotional offers.":
    "اشتراكات القراء وصلاحيات الأعضاء والمدفوعات والعروض.",
  "Audience acquisition, email newsletter delivery, privacy-first analytics, and member discussions.":
    "تنمية الجمهور والنشرات البريدية والتحليلات والمناقشات.",
  "Code injection, developer APIs & webhooks, system maintenance, data import/export, and audit logs.":
    "حقن الأكواد وواجهات المطورين وصيانة النظام واستيراد البيانات وتصديرها وسجلات التدقيق.",
  "Define structured content types, fields, relations and their validation rules.":
    "تعريف أنواع المحتوى المنظم والحقول والعلاقات وقواعد التحقق.",
  "General Settings": "الإعدادات العامة",
  Secured: "محمية",
  "First-run setup": "الإعداد الأولي",
  "Setup key": "مفتاح التثبيت",
  "System readiness": "جاهزية النظام",
  "Welcome to Vibress. This instance has not been installed yet. Enter your setup key to begin, and we'll check that everything is ready.":
    "مرحبًا بك في Vibress. لم يُثبت النظام بعد. أدخل مفتاح التثبيت للتحقق من جاهزية الخدمات.",
  "Give your site a name and description. You can change these later from Settings.":
    "أدخل اسم موقعك ووصفه. يمكنك تعديلهما لاحقًا من الإعدادات.",
  "Only English and Arabic currently have primary Admin language support. The publication starts with this language alone.":
    "تدعم لوحة الإدارة حاليًا الإنجليزية والعربية كلغتين أساسيتين. يبدأ الموقع بهذه اللغة وحدها.",
  "Adding a second language enables Translation tools after setup. Content is never translated automatically.":
    "إضافة لغة ثانية تفعّل أدوات الترجمة بعد التثبيت. لن يُترجم المحتوى تلقائيًا.",
  "This will be the site owner with full administrative access. You'll sign in with these credentials.":
    "سيصبح هذا الحساب مالك الموقع، ويتمتع بصلاحيات الإدارة الكاملة. استخدم هذه البيانات للدخول.",
  "Create the owner account": "إنشاء حساب المالك",
  "My Vibress site": "موقعي على Vibress",
  "Short tagline": "وصف مختصر",
  "What is your site about?": "ما موضوع موقعك؟",
  "(optional)": "(اختياري)",
  Email: "البريد الإلكتروني",
  "Full name": "الاسم الكامل",
  "Confirm password": "تأكيد كلمة المرور",
  "At least 12 characters.": "12 حرفًا على الأقل.",
  "Site name is required.": "اسم الموقع مطلوب.",
  "Site name must be 120 characters or fewer.":
    "يجب ألا يتجاوز اسم الموقع 120 حرفًا.",
  "Site description must be 500 characters or fewer.":
    "يجب ألا يتجاوز وصف الموقع 500 حرف.",
  "Tagline must be 200 characters or fewer.":
    "يجب ألا يتجاوز الشعار النصي 200 حرف.",
  "Full name is required.": "الاسم الكامل مطلوب.",
  "Enter a valid email address.": "أدخل بريدًا إلكترونيًا صالحًا.",
  "Password must be at least 12 characters.":
    "يجب ألا تقل كلمة المرور عن 12 حرفًا.",
  "Password must be 128 characters or fewer.":
    "يجب ألا تتجاوز كلمة المرور 128 حرفًا.",
  "Passwords do not match.": "كلمتا المرور غير متطابقتين.",
  "Installation failed. Please try again.": "فشل التثبيت. حاول مرة أخرى.",
  "Enter the setup key provided in your environment configuration.":
    "أدخل مفتاح التثبيت من إعدادات بيئة التشغيل.",
  "Invalid setup key. Check VIBRESS_SETUP_TOKEN in your environment.":
    "مفتاح التثبيت غير صحيح. تحقق من VIBRESS_SETUP_TOKEN في بيئة التشغيل.",
  "Could not reach the server. Is the API running?":
    "تعذّر الاتصال بالخادم. تحقق من تشغيل واجهة API.",

  "Set your publication language code and operational timezone for scheduled posts.":
    "اضبط لغات الموقع ومنطقته الزمنية لجدولة المقالات.",
  "Unsaved changes": "تغييرات غير محفوظة",
  field: "حقل",
  fields: "حقول",
  Discard: "تجاهل",
  "Saving...": "جارٍ الحفظ...",
  "Save (⌘S)": "حفظ (⌘S)",
  "Settings categories navigation": "التنقل بين أقسام الإعدادات",
  "Title & description": "العنوان والوصف",
  "Metadata & social cards": "بيانات التعريف وبطاقات المشاركة",
  "Make this site private": "جعل الموقع خاصًا",
  "Staff & permissions": "الفريق والصلاحيات",
  "Site Identity": "هوية الموقع",
  "Icon upload failed": "تعذّر رفع أيقونة الموقع",
  "Logo upload failed": "تعذّر رفع شعار الموقع",
  "Navigation menus": "قوائم التنقل",
  "Announcement bar": "شريط الإعلانات",
  "Access & portal registration": "الوصول والتسجيل",
  "Membership tiers & Stripe billing": "مستويات العضوية وفوترة Stripe",
  "Stripe connected": "Stripe متصل",
  "Stripe not configured": "Stripe غير مهيّأ",
  "Stripe is not configured on this server. Free memberships remain available; configure Stripe credentials in the server environment to enable paid checkouts.":
    "لم يتم تهيئة Stripe على هذا الخادم. تظل العضويات المجانية متاحة؛ قم بتهيئة بيانات اعتماد Stripe في بيئة الخادم لتفعيل المدفوعات.",
  "Offers & promotions": "العروض والحملات",
  "Email newsletters & delivery": "النشرات البريدية وإرسالها",
  "Analytics & tracking": "التحليلات والتتبع",
  "Comments & moderation": "التعليقات والإشراف",
  "Recommendations & blogroll": "التوصيات وروابط المدونات",
  "Code injection": "إضافة الأكواد",
  "Developer platform & integrations": "منصة المطورين والتكاملات",
  "No platform plugins installed.": "لا توجد إضافات مثبتة على المنصة.",
  "Search installed plugins": "البحث في الإضافات المثبتة",
  "Filter plugin status": "تصفية حالة الإضافات",
  "All plugin statuses": "جميع حالات الإضافات",
  "Inactive or registered": "معطّلة أو مسجّلة",
  "Needs attention": "تحتاج إلى متابعة",
  "No plugins match your search or status filter.":
    "لا توجد إضافات تطابق البحث أو تصفية الحالة.",
  "Operator-approved plugins": "الإضافات المعتمدة من مشغّل المنصة",
  "Add Plugin": "إضافة جديدة",
  "Only operator-approved releases can be registered. Registration does not activate plugins or enable publications.":
    "يمكن تسجيل الإصدارات المعتمدة من مشغّل المنصة فقط. لا يؤدي التسجيل إلى تفعيل الإضافة أو تمكينها في المواقع.",
  "ZIP uploads and GitHub URLs require offline operator review, artifact integrity checks, and migration approval. They cannot be installed directly in Studio.":
    "تتطلب ملفات ZIP وروابط GitHub مراجعة المشغّل خارج لوحة التحكم، وفحص سلامة الحزم واعتماد الترحيلات. لا يمكن تثبيتها مباشرة من الاستوديو.",
  "Trusted plugins run with Node.js process privileges; signature verification is not sandbox isolation.":
    "تعمل الإضافات الموثوقة بصلاحيات عملية Node.js؛ والتحقق من التوقيع لا يوفر عزلاً أمنياً للتنفيذ.",
  Publisher: "الناشر",
  "Release ID": "معرّف الإصدار",
  "Host ABI": "واجهة تشغيل المضيف",
  "SBOM pinned": "بصمة قائمة المكونات معتمدة",
  "Provenance pinned": "بصمة مصدر الإصدار معتمدة",
  "Migration plans": "خطط الترحيل",
  Yes: "نعم",
  No: "لا",
  "Capabilities unavailable: registration requires a newer server.":
    "الصلاحيات غير متاحة: يتطلب التسجيل إصداراً أحدث من الخادم.",
  "Detached Ed25519 operator approval verified.":
    "تم التحقق من توقيع موافقة المشغّل المنفصل باستخدام Ed25519.",
  "Legacy unsigned operator approval: no detached signature was verified.":
    "موافقة مشغّل قديمة دون توقيع: لم يتم التحقق من أي توقيع منفصل.",
  "Operator signature status unavailable.": "حالة توقيع المشغّل غير متاحة.",
  "Unable to load approved plugins.": "تعذّر تحميل الإضافات المعتمدة.",
  "Unable to register approved plugin.": "تعذّر تسجيل الإضافة المعتمدة.",
  "Loading approved plugins...": "جارٍ تحميل الإضافات المعتمدة...",
  "No operator-approved plugins available.": "لا توجد إضافات معتمدة متاحة.",
  "Choose approved plugin": "اختر إضافة معتمدة",
  "Requested capabilities": "الصلاحيات المطلوبة",
  None: "لا شيء",
  "I have reviewed the approved plugin and its requested capabilities. Installation and schema migrations remain operator-controlled.":
    "راجعت الإضافة المعتمدة وصلاحياتها المطلوبة. يبقى التثبيت وترحيل قاعدة البيانات تحت تحكم مشغّل المنصة.",
  "Registering plugin...": "جارٍ تسجيل الإضافة...",
  "Register trusted plugin": "تسجيل إضافة موثوقة",
  "Globally active": "مفعّلة على مستوى المنصة",
  "Globally inactive": "معطّلة على مستوى المنصة",
  "Registered, awaiting activation": "مسجّلة وتنتظر التفعيل",
  Activating: "جارٍ التفعيل",
  Deactivating: "جارٍ التعطيل",
  "Plugin lifecycle failed": "فشل تشغيل الإضافة",
  "Unknown plugin state": "حالة الإضافة غير معروفة",
  "Installed version": "الإصدار المسجّل",
  "Added capabilities": "الصلاحيات الجديدة",
  "Removed capabilities": "الصلاحيات المحذوفة",
  "Deactivate globally before registering an updated release.":
    "عطّل الإضافة عالميًا قبل تسجيل إصدار محدّث.",
  "Register reviewed update": "تسجيل التحديث الذي تمت مراجعته",
  "I have reviewed the version, capability differences and migration implications. Installation and schema migrations remain operator-controlled.":
    "راجعت الإصدار وفروقات الصلاحيات وتأثيرات الترحيل. يبقى التثبيت وترحيل قواعد البيانات تحت تحكم المشغّل.",
  "Operator approved — integrity verification required before registration":
    "اعتمدها المشغّل — يلزم التحقق من سلامة الملفات قبل التسجيل",
  "Immutable release identity unavailable: registration requires an updated server.":
    "هوية الإصدار الثابتة غير متاحة: يتطلب التسجيل إصدارًا أحدث من الخادم.",
  "Incompatible Host API version. Operator review and an approved update are required.":
    "إصدار واجهة المضيف غير متوافق. يلزم مراجعة المشغّل وتحديث معتمد.",
  "Lifecycle transition in progress. Refresh before changing state.":
    "تغيير حالة الإضافة قيد التنفيذ. حدّث الصفحة قبل اتخاذ إجراء آخر.",
  "Recovery requires maintenance: stop all runtime replicas, inspect the failure, and follow the operator recovery runbook.":
    "يتطلب التعافي وضع الصيانة: أوقف جميع نسخ التشغيل وافحص الفشل واتبع دليل تعافي المشغّل.",
  "Retry activation": "إعادة محاولة التفعيل",
  "Activation failed. Review operator logs and the approved release before retrying.":
    "فشل التفعيل. راجع سجلات المشغّل والإصدار المعتمد قبل إعادة المحاولة.",
  "A stuck transition requires isolated operator maintenance recovery.":
    "تتطلب الحالة الانتقالية العالقة وضع تعافٍ معزولًا تحت إدارة المشغّل.",
  "Saved site setting": "إعداد الموقع المحفوظ",
  "Currently inactive until global activation.":
    "غير نشطة حاليًا حتى التفعيل العام.",
  "Plugin settings": "إعدادات الإضافة",
  "Edit publication settings": "تعديل إعدادات هذا الموقع",
  "Save plugin settings": "حفظ إعدادات الإضافة",
  "Secret (leave blank to keep)": "قيمة سرّية (اتركها فارغة للاحتفاظ بها)",
  "No configurable settings": "لا توجد إعدادات قابلة للتحرير",
  "Settings saved": "تم حفظ الإعدادات",
  "Settings loading failed": "تعذّر تحميل الإعدادات",
  "Plugin action failed": "تعذّر تنفيذ عملية الإضافة",
  "Manifest ID": "معرّف الإضافة",
  "This publication": "هذا الموقع",
  "Enable for this publication": "تمكين لهذا الموقع",
  "Disable for this publication": "تعطيل لهذا الموقع",
  Enabled: "مفعّل",
  Disabled: "معطّل",
  Active: "نشط",
  Inactive: "غير نشط",
  Activate: "تفعيل",
  Deactivate: "إلغاء التفعيل",
  "System health & cache": "حالة النظام والتخزين المؤقت",
  "Import and export settings and redirects":
    "استيراد وتصدير الإعدادات وإعادات التوجيه",
  "Audit & activity log": "سجل التدقيق والأنشطة",
  "Danger zone": "العمليات الحساسة",
  "Unable to load publication posts": "تعذّر تحميل مقالات الموقع",
  "Try again": "إعادة المحاولة",
  "No posts found": "لا توجد مقالات",
  Title: "العنوان",
  Status: "الحالة",
  Author: "الكاتب",
  Updated: "آخر تحديث",
  Actions: "الإجراءات",
  "Filter posts by title or slug...": "صفِّ المقالات حسب العنوان أو الرابط...",
  "Manage editorial articles, revisions, and publication schedules.":
    "إدارة المقالات والمراجعات ومواعيد النشر.",
  "Create Post": "إنشاء مقال",
  All: "الكل",
  "Try adjusting your search query.": "جرّب تعديل عبارة البحث.",
  "Start creating your first article.": "ابدأ بإنشاء أول مقال.",
  "Unable to load static pages": "تعذّر تحميل الصفحات",
  "No pages found": "لا توجد صفحات",
  "Search pages by title or slug...":
    "ابحث في الصفحات حسب العنوان أو الرابط...",
  "Static Pages": "الصفحات الثابتة",
  "Manage standalone site pages, legal policies, and landing documents.":
    "إدارة صفحات الموقع والسياسات وصفحات الهبوط.",
  "Create Page": "إنشاء صفحة",
  "Start creating your first page.": "ابدأ بإنشاء أول صفحة.",
  Name: "الاسم",
  Slug: "الرابط المختصر",
  "Tags Management": "إدارة الوسوم",
  "Tag Name": "اسم الوسم",
  "Description (Optional)": "الوصف (اختياري)",
  Cancel: "إلغاء",
  "Loading tags...": "جارٍ تحميل الوسوم...",
  "e.g. Technology": "مثال: التقنية",
  "Tag summary...": "وصف الوسم...",
  Member: "عضو",
  Joined: "تاريخ الانضمام",
  "No members found.": "لا يوجد أعضاء.",
  "Search by email or name...": "ابحث بالبريد الإلكتروني أو الاسم...",
  "Loading members list...": "جارٍ تحميل الأعضاء...",
  "All Members": "جميع الأعضاء",
  "Anonymous Member": "عضو مجهول",
  "Filter assets by filename...": "تصفية الوسائط باسم الملف...",
  "Post Title": "عنوان المقال",
  "Page Title": "عنوان الصفحة",
  "Loading article editor...": "جارٍ تحميل محرر المقال...",
  "Loading page editor...": "جارٍ تحميل محرر الصفحة...",
  "Back to Posts": "العودة للمقالات",
  "Back to Pages": "العودة للصفحات",
  Draft: "مسودة",
  active: "نشط",
  disabled: "معطّل",
  published: "منشور",
  draft: "مسودة",
  scheduled: "مجدول",
  Language: "اللغة",
  "Post Settings": "إعدادات المقال",
  "Manage publication, metadata and SEO":
    "إدارة النشر والبيانات الوصفية ومحركات البحث",
  "URL Slug": "معرّف الرابط",
  "post-url-slug": "رابط-المقال",
  Excerpt: "المقتطف",
  "Short summary for preview...": "موجز قصير للمعاينة...",
  "Meta Data": "بيانات الميتا",
  "Generating...": "جارٍ التوليد...",
  "Generate AI": "توليد بالذكاء الاصطناعي",
  "Meta Title": "عنوان الميتا",
  "Title for Search Engines": "العنوان لمحركات البحث",
  "Meta Description": "وصف الميتا",
  "Search engine description...": "الوصف لمحركات البحث...",
  "Canonical URL": "الرابط الأساسي (Canonical)",
  "Leave blank to use the default canonical URL.":
    "اتركه فارغًا لاستخدام الرابط الأساسي التلقائي.",
  "Publish Date": "تاريخ النشر",
  Schedule: "جدولة",
  History: "السجل",
  "Version #": "الإصدار #",
  "Restore Version": "استعادة هذا الإصدار",
  "Page Settings": "إعدادات الصفحة",
  "Manage static page configuration and SEO":
    "إدارة إعدادات الصفحة الثابتة ومحركات البحث",
  "page-url-slug": "رابط-الصفحة",
  "Select Media Asset": "اختيار وسائط",
  "Choose existing media or upload new files":
    "اختر من الوسائط الحالية أو ارفع ملفات جديدة",
  "Search filename...": "ابحث باسم الملف...",
  "Search media": "بحث في الوسائط",
  "All Types": "جميع الأنواع",
  Images: "الصور",
  Videos: "مقاطع الفيديو",
  Audio: "الملفات الصوتية",
  Files: "الملفات",
  "Uploading...": "جارٍ الرفع...",
  "Upload File": "رفع ملف",
  "Upload failed": "فشل الرفع",
  Dismiss: "تجاهل",
  "Loading media assets...": "جارٍ تحميل الوسائط...",
  "Failed to load media:": "تعذّر تحميل الوسائط:",
  "No media assets found": "لم يُعثر على وسائط",
  "Upload images, videos or documents to use them here":
    "ارفع صورًا أو مقاطع فيديو أو مستندات لاستخدامها هنا",
  "Click an asset to insert it directly": "انقر فوق عنصر لإدراجه مباشرة",
  "Add feature image": "إضافة صورة مميزة",
  Change: "تغيير",
  "Alt / Caption": "النص البديل / التسمية",
  "Unsplash Photo Library": "مكتبة صور Unsplash",
  Free: "مجاني",
  "High-resolution photography curated from Unsplash":
    "صور عالية الدقة من Unsplash",
  "Unsplash Integration Not Configured": "لم يتم إعداد تكامل Unsplash",
  "Get Unsplash API Key": "الحصول على مفتاح Unsplash API",
  "Search millions of high-resolution photos...":
    "ابحث في ملايين الصور عالية الدقة...",
  "Searching Unsplash...": "جارٍ البحث في Unsplash...",
  "No photos found": "لم يُعثر على صور",
  "Importing...": "جارٍ الاستيراد...",
  "Importing photo...": "جارٍ استيراد الصورة...",
  "Load more photos": "تحميل المزيد من الصور",
  Media: "الوسائط",
  "Upload Files": "رفع الملفات",
  "Manage publication preferences, membership, theme, and system options.":
    "إدارة إعدادات الموقع والعضوية والقوالب وخيارات النظام.",
  "Manage subscriber accounts, access levels, and member subscriptions.":
    "إدارة حسابات المشتركين ومستويات الوصول واشتراكات الأعضاء.",
  "Upload, organize, and manage visual assets across your publication.":
    "رفع وتنظيم وإدارة الوسائط المرئية في موقعك.",
  "Monitor publication traffic, readership engagement, and subscriber growth.":
    "متابعة حركة زوار الموقع وتفاعل القراء ونمو المشتركين.",
  "Organize and classify posts and editorial content with taxonomies.":
    "تنظيم وتصنيف المقالات والمحتوى التحريري بالتصنيفات والوسوم.",
  "Review reported member comments, manage public discussions, and enforce community standards.":
    "مراجعة تعليقات الأعضاء المبلغ عنها وإدارة المناقشات وتطبيق معايير المجتمع.",
  "Manage paid subscriber memberships, billing cycles, and payment statuses.":
    "إدارة اشتراكات الأعضاء المدفوعة ودورات الفوترة وحالات الدفع.",
  "Show announcement bar": "إظهار شريط الإعلانات",
  "Display a top banner on all public pages.":
    "عرض شريط علوي في كافة الصفحات العامة.",
  "Announcement text": "نص الإعلان",
  "Target link URL (Optional)": "رابط الوجهة (اختياري)",
  "Your announcement will appear here.": "سيظهر إعلانك هنا.",
  "Announcement preview": "معاينة الإعلان",
  "Live Announcement": "إعلان نشط",
  "Publication Icon": "أيقونة الموقع",
  "Square PNG (min 60x60)": "PNG مربع (على الأقل 60×60)",
  "Change icon": "تغيير الأيقونة",
  "Upload icon": "رفع أيقونة",
  "Publication Logo": "شعار الموقع",
  "Transparent SVG / PNG": "SVG أو PNG شفاف",
  "Change logo": "تغيير الشعار",
  "Upload logo": "رفع الشعار",
};

// Reuse already certified shared dictionaries for standard UI labels;
// the publication-specific Admin vocabulary overrides shared wording.
const sharedArabicByEnglish = new Map<string, string>(
  Object.entries(enDictionary).flatMap(([key, text]) =>
    arDictionary[key] ? [[text, arDictionary[key]!]] : [],
  ),
);

function normalize(locale: string): AdminUiLocale {
  return locale.split("-")[0]?.toLowerCase() === "ar" ? "ar" : "en";
}

const Context = createContext<AdminLocaleContext | null>(null);

export function AdminLocaleProvider({
  children,
  initialLocale = "en",
}: {
  children: ReactNode;
  initialLocale?: string;
}) {
  const [locale, setLocale] = useState<AdminUiLocale>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = window.localStorage.getItem("vibress-admin-ui-locale");
        if (saved === "ar" || saved === "en") return saved;
      } catch {
        // Storage unavailable
      }
    }
    return normalize(initialLocale);
  });
  const [userId, setUserIdState] = useState<string | null>(null);

  const setUserId = useCallback((value: string | null) => {
    setUserIdState(value);
    if (value && typeof window !== "undefined") {
      try {
        const userSaved = window.localStorage.getItem(
          `vibress-admin-ui-locale:${value}`,
        );
        if (userSaved === "ar" || userSaved === "en") {
          setLocale(userSaved);
        }
      } catch {
        // Storage unavailable
      }
    }
  }, []);

  const setUiLocale = useCallback(
    (value: string) => {
      const nextLocale = normalize(value);
      setLocale(nextLocale);
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem("vibress-admin-ui-locale", nextLocale);
          if (userId) {
            window.localStorage.setItem(
              `vibress-admin-ui-locale:${userId}`,
              nextLocale,
            );
          }
        } catch {
          // Keep the in-memory preference when browser storage is unavailable.
        }
      }
    },
    [userId],
  );

  const refresh = useCallback(async () => {
    // The staff interface language is a user preference, independent from the
    // publication's primary language. Fall back to the publication only when
    // this staff account has not selected an interface language.
    if (typeof window !== "undefined") {
      try {
        if (userId) {
          const saved = window.localStorage.getItem(
            `vibress-admin-ui-locale:${userId}`,
          );
          if (saved === "ar" || saved === "en") {
            setLocale(saved);
            return;
          }
        }
        const globalSaved = window.localStorage.getItem(
          "vibress-admin-ui-locale",
        );
        if (globalSaved === "ar" || globalSaved === "en") {
          setLocale(globalSaved);
          return;
        }
      } catch {
        // Continue with the publication default if storage is unavailable.
      }
    }

    const pathname =
      typeof window !== "undefined" ? window.location.pathname : "";
    const isSetupRoute =
      pathname === "/admin/setup" || pathname === "/admin/setup/";

    // A resolved userId proves a staff session, so the authenticated locale
    // context is safe to fetch regardless of the current route (including
    // /admin/login during the login -> /admin transition, where pathname
    // checks raced the post-login navigation and missed the context).
    if (userId) {
      try {
        const config = await getPublicationLocaleContextApi();
        setLocale(normalize(config.primaryLocale));
        return;
      } catch {
        // Transient failure: fall through to the public site locale.
      }
    }
    if (isSetupRoute) {
      return;
    }
    try {
      const publicationId = getActivePublicationId();
      const response = await fetch("/api/content/v1/site", {
        credentials: "same-origin",
        cache: "no-store",
        ...(publicationId
          ? { headers: { "X-Publication-Id": publicationId } }
          : {}),
      });
      if (!response.ok) return;
      const json: unknown = await response.json();
      if (
        json &&
        typeof json === "object" &&
        "site" in json &&
        json.site &&
        typeof json.site === "object" &&
        "locale" in json.site &&
        typeof json.site.locale === "string"
      ) {
        setLocale(normalize(json.site.locale));
      }
    } catch {
      // Setup or API outage: retain the current displayed language.
    }
  }, [userId]);

  useEffect(() => {
    void refresh();
    const onUpdate = () => {
      void refresh();
    };
    window.addEventListener("vibress:locales-updated", onUpdate);
    return () =>
      window.removeEventListener("vibress:locales-updated", onUpdate);
  }, [refresh]);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === "ar" ? "rtl" : "ltr";
  }, [locale]);

  const tr = useCallback(
    (english: string) =>
      locale === "ar"
        ? translations[english] || sharedArabicByEnglish.get(english) || english
        : english,
    [locale],
  );

  const formatDate = useCallback(
    (date: Date | string | number, options?: Intl.DateTimeFormatOptions) => {
      return i18nFormatDate(date, locale === "ar" ? "ar-SA" : "en-US", options);
    },
    [locale],
  );

  const formatNumber = useCallback(
    (num: number, options?: Intl.NumberFormatOptions) => {
      return i18nFormatNumber(
        num,
        locale === "ar" ? "ar-SA" : "en-US",
        options,
      );
    },
    [locale],
  );

  const formatRelativeTime = useCallback(
    (date: Date | string | number, baseDate?: Date | string) => {
      return i18nFormatRelativeTime(
        date,
        locale === "ar" ? "ar-SA" : "en-US",
        baseDate,
      );
    },
    [locale],
  );

  const value = useMemo(
    () => ({
      locale,
      setUiLocale,
      setUserId,
      refresh,
      tr,
      formatDate,
      formatNumber,
      formatRelativeTime,
    }),
    [
      locale,
      setUiLocale,
      setUserId,
      refresh,
      tr,
      formatDate,
      formatNumber,
      formatRelativeTime,
    ],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

const defaultAdminLocaleContext: AdminLocaleContext = {
  locale: "en",
  setUiLocale: () => {},
  setUserId: () => {},
  refresh: async () => {},
  tr: (english: string) => english,
  formatDate: (
    date: Date | string | number,
    options?: Intl.DateTimeFormatOptions,
  ) => i18nFormatDate(date, "en-US", options),
  formatNumber: (num: number, options?: Intl.NumberFormatOptions) =>
    i18nFormatNumber(num, "en-US", options),
  formatRelativeTime: (
    date: Date | string | number,
    baseDate?: Date | string,
  ) => i18nFormatRelativeTime(date, "en-US", baseDate),
};

export function useAdminLocale(): AdminLocaleContext {
  const context = useContext(Context);
  return context ?? defaultAdminLocaleContext;
}
