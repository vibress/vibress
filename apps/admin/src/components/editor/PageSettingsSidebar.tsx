import React, { useEffect, useState } from "react";
import { Input } from "../ui/input";
import { Button } from "../ui/button";
import { X, Sparkles } from "lucide-react";
import { generateAiCompletion } from "../../lib/api";
import { TranslationSidebarSection } from "../translations/TranslationSidebarSection";
import { useAdminLocale } from "../../lib/admin-locale";

interface PageSettingsSidebarProps {
  isOpen: boolean;
  onClose: () => void;
  pageTitle?: string | undefined;
  contentContext?: string | undefined;
  slug: string;
  setSlug: (val: string) => void;
  excerpt: string;
  setExcerpt: (val: string) => void;
  metaTitle: string;
  setMetaTitle: (val: string) => void;
  metaDescription: string;
  setMetaDescription: (val: string) => void;
  canonicalUrl: string;
  setCanonicalUrl: (val: string) => void;
  pageId?: string | undefined;
  onNavigate?: ((path: string) => void) | undefined;
}

export const PageSettingsSidebar: React.FC<PageSettingsSidebarProps> = ({
  isOpen,
  onClose,
  pageTitle,
  contentContext,
  slug,
  setSlug,
  excerpt,
  setExcerpt,
  metaTitle,
  setMetaTitle,
  metaDescription,
  setMetaDescription,
  canonicalUrl,
  setCanonicalUrl,
  pageId,
  onNavigate,
}) => {
  const { tr } = useAdminLocale();
  const [generatingSeo, setGeneratingSeo] = useState(false);

  // Dismiss on Escape, matching the other admin overlays (MediaPicker, dialogs).
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  const handleGenerateSeoWithAi = async () => {
    if (!pageTitle && !slug) return;
    setGeneratingSeo(true);
    try {
      const resText = await generateAiCompletion({
        prompt: pageTitle || slug,
        context: contentContext || excerpt,
        task: "seo",
      });
      const parsed = JSON.parse(resText);
      if (parsed.metaTitle) setMetaTitle(parsed.metaTitle);
      if (parsed.metaDescription) setMetaDescription(parsed.metaDescription);
    } catch {
      if (pageTitle && !metaTitle) setMetaTitle(pageTitle);
      if (excerpt && !metaDescription) setMetaDescription(excerpt);
    } finally {
      setGeneratingSeo(false);
    }
  };

  if (!isOpen) return null;

  return (
    <>
      <div
        className="fixed inset-0 bg-background/60 backdrop-blur-xs z-40 transition-opacity animate-in fade-in duration-150"
        onClick={onClose}
      />
      <div className="fixed inset-y-0 end-0 w-88 max-w-[90vw] bg-card border-s border-border shadow-2xl z-50 flex flex-col overflow-y-auto animate-in ltr:slide-in-from-right rtl:slide-in-from-left duration-200">
        <div className="flex items-center justify-between p-4 border-b border-border sticky top-0 bg-card/95 backdrop-blur z-10">
          <div>
            <h2 className="font-semibold text-sm text-foreground">{tr("Page Settings")}</h2>
            <p className="text-[11px] text-muted-foreground">{tr("Manage static page configuration and SEO")}</p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label={tr("Close")}
            title={tr("Close")}
            className="h-8 w-8 text-muted-foreground hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="p-4 space-y-8">
          {/* Basic Meta */}
          <div className="space-y-4">
            <div className="space-y-2">
              <label className="text-xs font-semibold text-muted-foreground">
                {tr("URL Slug")}
              </label>
              <Input
                type="text"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder={tr("page-url-slug")}
                className="text-sm font-mono h-9"
              />
            </div>
            <div className="space-y-2">
              <label className="text-xs font-semibold text-muted-foreground">
                {tr("Excerpt")}
              </label>
              <textarea
                value={excerpt}
                onChange={(e) => setExcerpt(e.target.value)}
                placeholder={tr("Short summary for preview...")}
                className="w-full min-h-[100px] text-sm flex rounded-md border border-input bg-transparent px-3 py-2 shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              />
            </div>
          </div>

          {/* SEO Meta */}
          <div className="space-y-4 border-t pt-6">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-primary" /> {tr("Meta Data")}
              </h3>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs gap-1"
                onClick={handleGenerateSeoWithAi}
                disabled={generatingSeo}
              >
                <Sparkles className="h-3 w-3 text-primary" />
                {generatingSeo ? tr("Generating...") : tr("Generate AI")}
              </Button>
            </div>
            <div className="space-y-2">
              <label className="text-xs font-semibold text-muted-foreground">
                {tr("Meta Title")}
              </label>
              <Input
                type="text"
                value={metaTitle}
                onChange={(e) => setMetaTitle(e.target.value)}
                placeholder={tr("Title for Search Engines")}
                className="text-sm h-9"
              />
            </div>
            <div className="space-y-2">
              <label className="text-xs font-semibold text-muted-foreground">
                {tr("Meta Description")}
              </label>
              <textarea
                value={metaDescription}
                onChange={(e) => setMetaDescription(e.target.value)}
                placeholder={tr("Search engine description...")}
                className="w-full min-h-[80px] text-sm flex rounded-md border border-input bg-transparent px-3 py-2 shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-xs font-semibold text-muted-foreground">
                {tr("Canonical URL")}
              </label>
              <Input
                type="text"
                value={canonicalUrl}
                onChange={(e) => setCanonicalUrl(e.target.value)}
                placeholder="https://..."
                className="text-sm font-mono h-9"
              />
              <p className="text-[11px] text-muted-foreground">
                {tr("Leave blank to use the default canonical URL.")}
              </p>
            </div>

            {/* Multilingual Translation Management */}
            {pageId && (
              <div className="space-y-4 border-t pt-4">
                <TranslationSidebarSection
                  contentType="page"
                  contentId={pageId}
                  onNavigate={onNavigate || (() => {})}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
};
