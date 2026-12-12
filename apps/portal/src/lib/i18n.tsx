import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useSite } from "./site";

export type PortalLocale = "en" | "ar";

const RTL_LANGS = new Set(["ar", "he", "fa", "ur", "ps", "sd", "ug", "yi"]);
const STORAGE_KEY = "vibress_portal_locale";

export function normalizePortalLocale(raw?: string | null): PortalLocale {
  if (!raw || typeof raw !== "string") return "en";
  const lower = raw.trim().toLowerCase();
  return lower.split(/[-_]/)[0] === "ar" ? "ar" : "en";
}

export function getPortalDirection(locale?: string | null): "ltr" | "rtl" {
  if (!locale || typeof locale !== "string") return "ltr";
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0] || "";
  return RTL_LANGS.has(primary) ? "rtl" : "ltr";
}

export function translatePortal(
  key: string,
  locale: PortalLocale,
  params?: Record<string, string | number>,
): string {
  const text = locale === "ar" ? (AR_TRANSLATIONS[key] ?? key) : key;
  if (!params) return text;
  return text.replace(/\{([^{}]+)\}/g, (placeholder, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : placeholder,
  );
}

const AR_TRANSLATIONS: Record<string, string> = {
  "Skip to main content": "التخطي إلى المحتوى الرئيسي",
  "Back to site": "العودة إلى الموقع",
  Portal: "بوابة الأعضاء",
  Plans: "الخطط",
  Account: "الحساب",
  "Switch language": "تبديل اللغة",
  "Switch to Arabic": "العربية",
  "Switch to English": "English",

  "Sign in to {title}": "تسجيل الدخول إلى {title}",
  "Sign in": "تسجيل الدخول",
  "Enter your email and we'll send you a link.":
    "أدخل بريدك الإلكتروني وسنرسل لك رابط دخول آمنًا.",
  "Email Address": "البريد الإلكتروني",
  "Too many requests. Please try again shortly.":
    "طلبات كثيرة جدًا. يُرجى المحاولة مجددًا بعد قليل.",
  "Something went wrong. Please try again.":
    "حدث خطأ ما. يُرجى المحاولة مرة أخرى.",
  "Sending…": "جارٍ الإرسال…",
  Continue: "متابعة",
  "No password needed. We'll email you a secure, one-time sign-in link.":
    "لا حاجة لكلمة مرور. سنرسل إليك رابط دخول آمنًا صالحًا لمرة واحدة.",

  "Check your email": "تحقّق من بريدك الإلكتروني",
  "We sent you a secure sign-in link. Open it in this browser to continue.":
    "أرسلنا لك رابط دخول آمنًا. افتحه في هذا المتصفح للمتابعة.",
  "Didn't get it? Confirm your email":
    "لم يصلك الرابط؟ أكّد بريدك الإلكتروني",
  "A new sign-in link has been sent.": "تم إرسال رابط دخول جديد.",
  "Too many requests. Please wait a moment.":
    "طلبات كثيرة جدًا. يُرجى الانتظار لحظة.",
  "Resend in {seconds}s": "إعادة الإرسال خلال {seconds} ث",
  "Resend link": "إعادة إرسال الرابط",
  "Use a different email": "استخدام بريد إلكتروني آخر",

  "Verifying…": "جارٍ التحقق…",
  "You're signed in": "تم تسجيل دخولك",
  "Checking your sign-in link.": "جارٍ التحقق من رابط الدخول الخاص بك.",
  "Taking you back now.": "جارٍ نقلك الآن.",
  "Link invalid or expired": "الرابط غير صالح أو منتهي الصلاحية",
  "This sign-in link has already been used.":
    "تم استخدام رابط الدخول هذا مسبقًا.",
  "This sign-in link has expired.": "انتهت صلاحية رابط الدخول هذا.",
  "This sign-in link is no longer valid.":
    "لم يعد رابط الدخول هذا صالحًا.",
  "Request a new link": "طلب رابط جديد",

  "Session expired": "انتهت الجلسة",
  "Please sign in again to continue.": "يُرجى تسجيل الدخول مرة أخرى للمتابعة.",
  "Your account": "حسابك",
  "Profile & Avatar": "الملف الشخصي والصورة الرمزية",
  "Choose your avatar": "اختر صورتك الرمزية",
  "{name} avatar": "الصورة الرمزية {name}",
  Name: "الاسم",
  "Add your name": "أضف اسمك",
  Email: "البريد الإلكتروني",
  "Email verified": "توثيق البريد الإلكتروني",
  Verified: "موثّق",
  "Not verified": "غير موثّق",
  "Member since": "عضو منذ",
  "Profile updated.": "تم تحديث الملف الشخصي.",
  "Failed to update profile.": "تعذّر تحديث الملف الشخصي.",
  "Saving…": "جارٍ الحفظ…",
  "Save changes": "حفظ التغييرات",
  "Sign out": "تسجيل الخروج",

  Membership: "العضوية",
  "Choose your plan.": "اختر خطتك.",
  "Pick the plan that fits you. Change or cancel anytime.":
    "اختر الخطة المناسبة لك. يمكنك التعديل أو الإلغاء في أي وقت.",
  "No plans available yet.": "لا توجد خطط متاحة بعد.",
  "{days}-day free trial": "تجربة مجانية لمدة {days} يومًا",
  "Starting…": "جارٍ البدء…",
  "Get started": "ابدأ الآن",
  Subscribe: "اشتراك",
  "Failed to start checkout": "تعذّر بدء عملية الدفع",
  "Failed to load plans": "تعذّر تحميل الخطط",
  Free: "مجاني",
  "/year": "/سنويًا",
  "/month": "/شهريًا",

  "Failed to load subscription": "تعذّر تحميل الاشتراك",
  "Action failed": "تعذّر تنفيذ الإجراء",
  "Could not open billing portal": "تعذّر فتح بوابة الفوترة",
  "You don't have a membership yet.": "لا تملك عضوية بعد.",
  "View plans": "عرض الخطط",
  "Trial ends {date}": "تنتهي الفترة التجريبية في {date}",
  "Payment failed — update your payment method to keep access.":
    "تعذّر الدفع — حدّث وسيلة الدفع للحفاظ على وصولك.",
  "Renews {date}": "يتجدد في {date}",
  "Cancellation scheduled for period end":
    "تمت جدولة الإلغاء عند نهاية الفترة الحالية",
  "Resuming…": "جارٍ الاستئناف…",
  "Resume membership": "استئناف العضوية",
  "Opening…": "جارٍ الفتح…",
  "Billing portal": "بوابة الفوترة",
  "Cancelling…": "جارٍ الإلغاء…",
  "Cancel at period end": "إلغاء عند نهاية الفترة",

  active: "نشط",
  trialing: "فترة تجريبية",
  free: "مجاني",
  past_due: "مستحق الدفع",
  unpaid: "غير مدفوع",
  cancelled: "ملغى",
  canceled: "ملغى",

  "Email preferences": "تفضيلات البريد الإلكتروني",
  "Failed to load preferences": "تعذّر تحميل التفضيلات",
  "Failed to update preference": "تعذّر تحديث التفضيل",
  "You have no newsletter preferences yet.":
    "لا توجد تفضيلات نشرات بريدية بعد.",
  "Newsletter {id}": "النشرة البريدية {id}",
  Subscribed: "مشترك",
  Unsubscribed: "غير مشترك",

  Notifications: "الإشعارات",
  "Failed to load notifications": "تعذّر تحميل الإشعارات",
  "Mark all read": "تحديد الكل كمقروء",
  "You're all caught up.": "لا توجد إشعارات جديدة.",
  Unread: "غير مقروء",
  "Mark read": "تحديد كمقروء",
  "replied to your comment": "ردّ على تعليقك",
  "Your comment was hidden by moderation": "تم إخفاء تعليقك بواسطة الإشراف",

  Default: "افتراضي",
  Atlas: "أطلس",
  Aurora: "شفق",
  Canyon: "وادي",
  Coral: "مرجان",
  Dune: "كثيب",
  Eclipse: "كسوف",
  Forest: "غابة",
  Glacier: "جليد",
  Harbor: "ميناء",
  Lagoon: "بحيرة",
  Meadow: "مرج",
  Nomad: "رحّالة",
  Pearl: "لؤلؤة",
  Sahara: "صحراء",
  Skyway: "أفق",
  Summit: "قمة",
  Sunset: "غروب",
};

function readInitialLocale(): PortalLocale {
  try {
    const queryLang =
      new URLSearchParams(window.location.search).get("lang") ||
      new URLSearchParams(window.location.search).get("locale");
    if (queryLang) return normalizePortalLocale(queryLang);
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) return normalizePortalLocale(stored);
  } catch {
    // Ignore storage/URL errors
  }
  return "en";
}

function hasExplicitUserPreference(): boolean {
  try {
    const searchParams = new URLSearchParams(window.location.search);
    if (searchParams.has("lang") || searchParams.has("locale")) return true;
    return Boolean(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return false;
  }
}

interface PortalLocaleContextValue {
  locale: PortalLocale;
  rawLocale: string;
  dir: "ltr" | "rtl";
  setLocale: (next: PortalLocale) => void;
  tp: (key: string, params?: Record<string, string | number>) => string;
  formatDate: (date: string | number | Date, options?: Intl.DateTimeFormatOptions) => string;
  formatDateTime: (date: string | number | Date) => string;
}

const PortalLocaleContext = createContext<PortalLocaleContextValue | null>(null);

export function PortalLocaleProvider({ children }: { children: React.ReactNode }) {
  const site = useSite();
  const [locale, setLocaleState] = useState<PortalLocale>(() => readInitialLocale());
  const [userLocked, setUserLocked] = useState<boolean>(() => hasExplicitUserPreference());

  useEffect(() => {
    if (!userLocked && site?.locale) {
      setLocaleState(normalizePortalLocale(site.locale));
    }
  }, [site?.locale, userLocked]);

  const rawLocale =
    locale === "ar"
      ? site?.locale && site.locale.toLowerCase().startsWith("ar")
        ? site.locale
        : "ar"
      : "en";
  const dir = getPortalDirection(rawLocale);

  useEffect(() => {
    document.documentElement.lang = rawLocale;
    document.documentElement.dir = dir;
  }, [rawLocale, dir]);

  const setLocale = useCallback((next: PortalLocale) => {
    setUserLocked(true);
    setLocaleState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const tp = useCallback(
    (key: string, params?: Record<string, string | number>): string =>
      translatePortal(key, locale, params),
    [locale],
  );

  const intlLocale = locale === "ar" ? "ar-EG" : "en-US";

  const formatDate = useCallback(
    (date: string | number | Date, options?: Intl.DateTimeFormatOptions) => {
      return new Date(date).toLocaleDateString(
        intlLocale,
        options ?? { year: "numeric", month: "long", day: "numeric" },
      );
    },
    [intlLocale],
  );

  const formatDateTime = useCallback(
    (date: string | number | Date) => {
      return new Date(date).toLocaleString(intlLocale);
    },
    [intlLocale],
  );

  const value = useMemo(
    () => ({
      locale,
      rawLocale,
      dir,
      setLocale,
      tp,
      formatDate,
      formatDateTime,
    }),
    [locale, rawLocale, dir, setLocale, tp, formatDate, formatDateTime],
  );

  return (
    <PortalLocaleContext.Provider value={value}>
      {children}
    </PortalLocaleContext.Provider>
  );
}

export function usePortalLocale(): PortalLocaleContextValue {
  const ctx = useContext(PortalLocaleContext);
  if (!ctx) {
    throw new Error("usePortalLocale must be used inside PortalLocaleProvider");
  }
  return ctx;
}
