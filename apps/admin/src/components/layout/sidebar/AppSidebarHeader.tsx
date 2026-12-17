import React from "react";
import { Search, Sun, Moon, X } from "lucide-react";
import { VibressBrandMark } from "../../common/VibressBrandMark";
import { useAdminLocale } from "../../../lib/admin-locale";

interface AppSidebarHeaderProps {
  darkMode: boolean;
  onToggleDarkMode: () => void;
  onNavigate: (path: string) => void;
  onOpenCommandPalette?: (() => void) | undefined;
  onCloseSidebar?: (() => void) | undefined;
}

export const AppSidebarHeader: React.FC<AppSidebarHeaderProps> = ({
  darkMode,
  onToggleDarkMode,
  onNavigate,
  onOpenCommandPalette,
  onCloseSidebar,
}) => {
  const { tr } = useAdminLocale();
  return (
    <div className="space-y-4 px-3.5 pb-2 pt-5">
      {/* Brand Logo + Wordmark + Actions */}
      <div className="flex items-center justify-between px-1 pt-1 pb-1">
        <button
          type="button"
          aria-label={tr("Dashboard")}
          className="flex min-h-11 items-center gap-2 cursor-pointer min-w-0 rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => {
            onNavigate("/admin");
            onCloseSidebar?.();
          }}
          title="Vibress Admin"
        >
          <VibressBrandMark className="size-6" />
          <span className="font-bold text-lg tracking-tight text-foreground truncate">
            Vibress
          </span>
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleDarkMode}
            className="text-muted-foreground hover:text-foreground size-9 flex items-center justify-center rounded-md hover:bg-sidebar-accent transition-colors shrink-0 cursor-pointer"
            title={tr("Toggle theme")}
            aria-label={tr("Toggle theme")}
          >
            {darkMode ? (
              <Sun className="h-4 w-4 text-amber-400" />
            ) : (
              <Moon className="h-4 w-4 text-slate-700" />
            )}
          </button>

          {/* Close button visible only on mobile drawer */}
          {onCloseSidebar && (
            <button
              type="button"
              data-sidebar-close
              onClick={onCloseSidebar}
              className="md:hidden text-muted-foreground hover:text-foreground size-9 flex items-center justify-center rounded-md hover:bg-sidebar-accent transition-colors shrink-0 cursor-pointer"
              title={tr("Close menu")}
              aria-label={tr("Close menu")}
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Search Button (Vibress Search site ⌘K) */}
      <button
        type="button"
        onClick={() => {
          if (onOpenCommandPalette) {
            onOpenCommandPalette();
          } else {
            onNavigate("/admin/posts");
          }
          onCloseSidebar?.();
        }}
        className="flex min-h-10 w-full items-center justify-between rounded-lg border border-sidebar-border bg-card/60 px-3 text-sm text-muted-foreground transition-all hover:border-border hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div className="flex items-center gap-2">
          <Search className="h-4 w-4 text-muted-foreground" />
          <span>{tr("Search & commands")}</span>
        </div>
        <kbd className="inline-flex items-center justify-center rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium font-mono text-muted-foreground border border-border/80 shadow-2xs">
          ⌘K
        </kbd>
      </button>
    </div>
  );
};
