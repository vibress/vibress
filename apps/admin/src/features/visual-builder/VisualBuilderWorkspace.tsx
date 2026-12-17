import { useCallback, useEffect, useRef, useState } from "react";
import {
  assertVisualAccessibilityAndRtl,
  buildIsolatedPreviewConfig,
  queryVisualTableRows,
  serializeVisualAppIr,
  syncVisualWithCode,
  type VisualAppIr,
  type VisualTableIr,
} from "@vibress/api-contracts";
import { getActivePublicationId } from "../../lib/api/client";

const CRM_TABLE: VisualTableIr = {
  id: "contacts-table",
  resourceId: "contacts",
  defaultPageSize: 5,
  columns: [
    { field: "full_name", label: "Full Name", sortable: true, filterable: true },
    { field: "deal_value", label: "Deal Value", sortable: true, filterable: false },
  ],
};

const INITIAL_CRM_IR: VisualAppIr = {
  irVersion: 1,
  studioDocumentVersion: 1,
  appId: "crm-app",
  forms: [
    {
      id: "contact-form",
      fields: [
        { id: "full_name", label: "Full Name", kind: "text", required: true },
        { id: "deal_value", label: "Deal Value", kind: "money", required: false },
      ],
    },
  ],
  pages: [
    {
      id: "contacts-page",
      route: "/contacts",
      locale: "en",
      dir: "ltr",
      developerOwned: false,
      bindings: ["contacts.list"],
      layout: "two-column",
    },
  ],
  tables: [CRM_TABLE],
};

const MESSAGES = {
  en: {
    title: "Visual Application Builder",
    toggleLocale: "Switch to Arabic (RTL)",
    save: "Save Visual IR",
    saving: "Saving...",
    reload: "Reload Latest Version",
    exportIr: "Export Visual IR",
    loading: "Loading visual application...",
    emptyState: "No saved version yet. Edit and save to create epoch 1.",
    savedPrefix: "Saved epoch",
    conflict: "A newer version exists on the server. Reload the latest version before saving.",
    unauthorized: "Authentication or permission required to access Visual Builder.",
    unavailable: "Visual Builder API is not enabled or unavailable.",
    loadFailed: "Failed to load visual application.",
    saveFailed: "Failed to save visual application.",
    formBuilder: "Form Builder",
    fieldLabelSuffix: "Label",
    contactsTable: "Contacts Data Table",
    filterContacts: "Filter Contacts",
    epochLabel: "Epoch",
  },
  ar: {
    title: "منشئ التطبيقات المرئي",
    toggleLocale: "Switch to English (LTR)",
    save: "حفظ النموذج المرئي",
    saving: "جارٍ الحفظ...",
    reload: "إعادة تحميل أحدث نسخة",
    exportIr: "تصدير النموذج المرئي",
    loading: "جارٍ تحميل التطبيق المرئي...",
    emptyState: "لا توجد نسخة محفوظة بعد. عدّل واحفظ لإنشاء الإصدار 1.",
    savedPrefix: "تم الحفظ عند الإصدار",
    conflict: "توجد نسخة أحدث على الخادم. أعد تحميل أحدث نسخة قبل الحفظ.",
    unauthorized: "المصادقة أو الصلاحية مطلوبة للوصول إلى منشئ التطبيقات.",
    unavailable: "واجهة منشئ التطبيقات غير مفعّلة أو غير متاحة.",
    loadFailed: "تعذّر تحميل التطبيق المرئي.",
    saveFailed: "تعذّر حفظ التطبيق المرئي.",
    formBuilder: "منشئ النماذج",
    fieldLabelSuffix: "التسمية",
    contactsTable: "جدول بيانات جهات الاتصال",
    filterContacts: "تصفية جهات الاتصال",
    epochLabel: "الإصدار",
  },
} as const;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function buildHeaders(hasBody: boolean): Record<string, string> {
  const pubId = getActivePublicationId();
  return {
    ...(hasBody ? { "Content-Type": "application/json" } : {}),
    ...(pubId ? { "X-Publication-Id": pubId } : {}),
  };
}

export function VisualBuilderWorkspace() {
  const [ir, setIr] = useState<VisualAppIr>(INITIAL_CRM_IR);
  const [epoch, setEpoch] = useState<number>(0);
  const [locale, setLocale] = useState<"en" | "ar">("en");
  const [filterText, setFilterText] = useState("");
  const [isComposing, setIsComposing] = useState(false);
  const [exportedIr, setExportedIr] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [isEmpty, setIsEmpty] = useState<boolean>(false);
  const [apiUnavailable, setApiUnavailable] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [conflictState, setConflictState] = useState<{ epoch: number; ir: VisualAppIr | null } | null>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const t = MESSAGES[locale];

  const loadApp = useCallback(async () => {
    setLoading(true);
    setValidationError(null);
    setConflictState(null);
    try {
      const res = await fetch(`/api/platform/v1/visual-builder/apps/${encodeURIComponent(INITIAL_CRM_IR.appId)}`, {
        credentials: "include",
        headers: buildHeaders(false),
      });
      if (res.status === 404) {
        // 404 may mean either no saved IR yet (empty state) or route not enabled
        const body = await res.json().catch(() => ({})) as { error?: string };
        if (body.error === "NOT_FOUND") {
          setIsEmpty(true);
          setApiUnavailable(false);
          setEpoch(0);
          setIr(INITIAL_CRM_IR);
          setLocale("en");
        } else {
          setApiUnavailable(true);
          setValidationError(MESSAGES.en.unavailable);
        }
        return;
      }
      if (res.status === 401 || res.status === 403) {
        setApiUnavailable(true);
        setValidationError(MESSAGES[locale].unauthorized);
        return;
      }
      if (!res.ok) {
        setApiUnavailable(true);
        setValidationError(MESSAGES[locale].loadFailed);
        return;
      }
      const data = await res.json() as { epoch: number; ir_json: VisualAppIr };
      setIsEmpty(false);
      setApiUnavailable(false);
      setEpoch(data.epoch);
      setIr(data.ir_json);
      const editablePage = data.ir_json.pages.find((p) => !p.developerOwned);
      if (editablePage) setLocale(editablePage.locale);
    } catch {
      setApiUnavailable(true);
      setValidationError(MESSAGES[locale].loadFailed);
    } finally {
      setLoading(false);
    }
  }, [locale]);

  useEffect(() => {
    void loadApp();
  }, []);

  const preview = buildIsolatedPreviewConfig(ir.appId, "https://preview.local");
  const tablePage = queryVisualTableRows(
    CRM_TABLE,
    [{ full_name: "Layla Hassan", deal_value: 2500 }, { full_name: "Omar Ali", deal_value: 4200 }],
    { authorizedFields: new Set(["full_name", "deal_value"]), filterText, sortBy: "full_name", sortDir: "asc" },
  );

  const applyIrUpdate = (nextIr: VisualAppIr) => {
    const synced = syncVisualWithCode(ir, nextIr);
    try {
      assertVisualAccessibilityAndRtl(synced);
      setValidationError(null);
      setIr(synced);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : "Validation failed");
      alertRef.current?.focus();
    }
  };

  const toggleLocale = (nextLocale: "en" | "ar") => {
    setLocale(nextLocale);
    applyIrUpdate({
      ...ir,
      pages: ir.pages.map((p) =>
        p.developerOwned
          ? p
          : { ...p, locale: nextLocale, dir: nextLocale === "ar" ? "rtl" : "ltr" },
      ),
    });
  };

  const updateFieldLabel = (formId: string, fieldId: string, label: string) => {
    applyIrUpdate({
      ...ir,
      forms: ir.forms.map((form) =>
        form.id !== formId
          ? form
          : { ...form, fields: form.fields.map((f) => (f.id === fieldId ? { ...f, label } : f)) },
      ),
    });
  };

  const handleSave = async () => {
    setSaving(true);
    setValidationError(null);
    setConflictState(null);
    setStatusMessage(null);
    try {
      assertVisualAccessibilityAndRtl(ir);
      const res = await fetch(`/api/platform/v1/visual-builder/apps/${encodeURIComponent(ir.appId)}`, {
        method: "PUT",
        credentials: "include",
        headers: buildHeaders(true),
        body: JSON.stringify({ expectedEpoch: epoch, ir }),
      });
      const data = await res.json().catch(() => ({})) as {
        status?: string;
        epoch?: number;
        ir?: VisualAppIr | null;
        error?: string;
        message?: string;
      };
      if (res.status === 409 && data.status === "CONFLICT_RECOVERABLE") {
        setConflictState({ epoch: data.epoch ?? epoch, ir: data.ir ?? null });
        setValidationError(t.conflict);
        requestAnimationFrame(() => alertRef.current?.focus());
        return;
      }
      if (res.status === 401 || res.status === 403) {
        setValidationError(t.unauthorized);
        requestAnimationFrame(() => alertRef.current?.focus());
        return;
      }
      if (!res.ok || !data.ir || typeof data.epoch !== "number") {
        setValidationError(data.message || t.saveFailed);
        requestAnimationFrame(() => alertRef.current?.focus());
        return;
      }
      setIsEmpty(false);
      setEpoch(data.epoch);
      setIr(data.ir);
      setStatusMessage(`${t.savedPrefix} ${data.epoch}`);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : t.saveFailed);
      requestAnimationFrame(() => alertRef.current?.focus());
    } finally {
      setSaving(false);
    }
  };

  const handleResolveConflict = () => {
    if (conflictState?.ir) {
      setIr(conflictState.ir);
      setEpoch(conflictState.epoch);
      const editablePage = conflictState.ir.pages.find((p) => !p.developerOwned);
      if (editablePage) setLocale(editablePage.locale);
      setIsEmpty(false);
    } else {
      void loadApp();
    }
    setConflictState(null);
    setValidationError(null);
  };

  return (
    <section
      aria-label="Visual Application Builder"
      dir={locale === "ar" ? "rtl" : "ltr"}
      data-testid="visual-builder-workspace"
    >
      <header>
        <h1>{t.title}</h1>
        <span data-testid="visual-builder-epoch">{`${t.epochLabel}: ${epoch}`}</span>
        <button
          type="button"
          onClick={() => toggleLocale(locale === "en" ? "ar" : "en")}
          aria-label="Toggle RTL Locale"
        >
          {t.toggleLocale}
        </button>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={loading || saving || apiUnavailable}
          data-testid="visual-builder-save"
        >
          {saving ? t.saving : t.save}
        </button>
      </header>

      {loading ? <div role="status" data-testid="visual-builder-loading">{t.loading}</div> : null}
      {!loading && isEmpty ? <div role="status" data-testid="visual-builder-empty">{t.emptyState}</div> : null}
      {statusMessage ? <div role="status" data-testid="visual-builder-status">{statusMessage}</div> : null}

      {validationError ? (
        <div ref={alertRef} tabIndex={-1} role="alert" data-testid="visual-builder-error">
          <span>{validationError}</span>
          {conflictState ? (
            <button type="button" onClick={handleResolveConflict} data-testid="visual-builder-reload-latest">
              {t.reload}
            </button>
          ) : null}
        </div>
      ) : null}

      <div role="region" aria-label={t.formBuilder}>
        {ir.forms.map((form) => (
          <div key={form.id}>
            <h2>{form.id}</h2>
            {form.fields.map((field) => (
              <label key={field.id} htmlFor={`vb-field-${field.id}`}>
                {`${field.label} (${t.fieldLabelSuffix})`}
                <input
                  id={`vb-field-${field.id}`}
                  type="text"
                  required={field.required}
                  value={field.label}
                  onChange={(e) => updateFieldLabel(form.id, field.id, e.target.value)}
                />
              </label>
            ))}
          </div>
        ))}
      </div>

      <div role="region" aria-label="Contacts Data Table">
        <label htmlFor="vb-table-filter">
          {t.filterContacts}
          <input
            id="vb-table-filter"
            type="search"
            aria-label="Filter Contacts"
            value={filterText}
            data-composing={isComposing ? "true" : "false"}
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </label>
        <button type="button" onClick={() => setExportedIr(serializeVisualAppIr(ir))}>
          {t.exportIr}
        </button>
        {exportedIr ? <pre data-testid="exported-ir">{exportedIr}</pre> : null}
        <table>
          <tbody>
            {tablePage.rows.map((row, idx) => (
              <tr key={idx}>
                <td>{String(row.full_name ?? "")}</td>
                <td>{String(row.deal_value ?? "")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <iframe
        title="Isolated App Preview"
        sandbox={preview.sandbox}
        srcDoc={`<!doctype html><html dir="${locale === "ar" ? "rtl" : "ltr"}"><head><meta http-equiv="Content-Security-Policy" content="${escapeHtml(preview.csp)}"></head><body>${escapeHtml(ir.appId)}</body></html>`}
      />
    </section>
  );
}
