import React, { useState, useRef, useEffect } from "react";
import {
  ChevronsUpDown,
  ExternalLink,
  Settings,
  Shield,
  LogOut,
} from "lucide-react";
import { ApiUser } from "../../../lib/api";
import { Avatar } from "../../ui/avatar";
import { useAdminLocale } from "../../../lib/admin-locale";

interface UserMenuProps {
  user: ApiUser;
  onLogout: () => void;
  onNavigate?: ((path: string) => void) | undefined;
  locale?: 'en' | 'ar' | undefined;
  onToggleLocale?: (() => void) | undefined;
}

function resolveUserRoleLabel(roles?: string[]): string {
  const normalized = (roles ?? []).map((r) => r.toLowerCase());
  if (normalized.includes("owner")) return "Owner";
  if (normalized.includes("admin")) return "Admin";
  if (normalized.includes("editor")) return "Editor";
  if (normalized.includes("author")) return "Author";
  if (normalized.includes("contributor")) return "Contributor";
  return "Staff";
}

export const UserMenu: React.FC<UserMenuProps> = ({
  user,
  onLogout,
  onNavigate,
  locale = 'en',
  onToggleLocale,
}) => {
  const { tr } = useAdminLocale();
  const [isOpen, setIsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Close on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  // Close on Escape key
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };
    if (isOpen) {
      document.addEventListener("keydown", handleKeyDown);
    }
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isOpen]);

  return (
    <div className="relative" ref={menuRef}>
      {/* User Card Trigger */}
      <button
        ref={triggerRef}
        type="button"
        aria-label={tr("Account menu")}
        aria-expanded={isOpen}
        aria-haspopup="true"
        onClick={() => setIsOpen(!isOpen)}
        className="w-full min-h-11 text-start flex items-center justify-between p-2 rounded-xl bg-card border border-border hover:border-border/90 hover:bg-muted/30 transition-colors cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-ring"
        title={tr("Account menu")}
      >
        <div className="flex items-center gap-2.5 overflow-hidden">
          <div className="relative shrink-0">
            <Avatar
              fallback={user.name}
              size="sm"
              className="bg-muted text-foreground border border-border font-bold"
            />
            <span className="absolute bottom-0 end-0 size-2 rounded-full bg-[#3eb083] ring-2 ring-card" />
          </div>
          <div className="flex flex-col overflow-hidden text-start">
            <span className="text-xs font-semibold text-foreground truncate leading-none">
              {user.name}
            </span>
            <span className="text-xs text-muted-foreground truncate">
              {user.email}
            </span>
          </div>
        </div>

        <div className="text-muted-foreground hover:text-foreground p-1 transition-colors">
          <ChevronsUpDown className="h-4 w-4" />
        </div>
      </button>

      {/* Popover Dropdown Menu */}
      {isOpen && (
        <div className="absolute bottom-full start-0 mb-2 w-full min-w-[min(240px,calc(100vw-2rem))] rounded-xl bg-card border border-border/80 shadow-xl p-1.5 z-50 text-foreground animate-in fade-in zoom-in-95 duration-150">
          {/* Header Identity */}
          <div className="px-2.5 py-2 border-b border-border/60 mb-1">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-foreground truncate">
                {user.name}
              </span>
              <span className="text-[10px] font-mono uppercase bg-primary/10 text-primary px-1.5 py-0.5 rounded font-semibold border border-primary/20">
                {tr(resolveUserRoleLabel(user.roles))}
              </span>
            </div>
            <p className="text-xs text-muted-foreground truncate mt-0.5">
              {user.email}
            </p>
          </div>

          {/* Quick Actions */}
          <div className="space-y-0.5 text-xs">
            <a
              href="/"
              target="_blank"
              rel="noreferrer"
              onClick={() => setIsOpen(false)}
              className="flex items-center justify-between px-2.5 min-h-10 py-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors focus-visible:outline-2 focus-visible:outline-ring"
            >
              <div className="flex items-center gap-2">
                <ExternalLink className="h-4 w-4" />
                <span>{tr("View Live Site")}</span>
              </div>
            </a>

            {onNavigate && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setIsOpen(false);
                    onNavigate("/admin/settings/general");
                  }}
                  className="w-full flex items-center justify-between px-2.5 min-h-10 py-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer text-start focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <div className="flex items-center gap-2">
                    <Settings className="h-4 w-4" />
                    <span>{tr("General Settings")}</span>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsOpen(false);
                    onNavigate("/admin/settings/advanced");
                  }}
                  className="w-full flex items-center justify-between px-2.5 min-h-10 py-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer text-start focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <div className="flex items-center gap-2">
                    <Shield className="h-4 w-4" />
                    <span>{tr("Advanced & Platform")}</span>
                  </div>
                </button>
              </>
            )}
          </div>

            {onToggleLocale && (
              <button
                type="button"
                onClick={() => {
                  onToggleLocale();
                }}
                className="w-full flex items-center justify-between px-2.5 min-h-10 py-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer text-start focus-visible:outline-2 focus-visible:outline-ring"
                title={tr("Switch interface language")}
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium">🌐 {tr("Language")}</span>
                </div>
                <span className="text-xs font-semibold text-primary">
                  {locale === "ar" ? "English" : "العربية"}
                </span>
              </button>
            )}
          {/* Separator & Logout */}
          <div className="border-t border-border/60 my-1 pt-1">
            <button
              type="button"
              aria-label={tr("Sign Out")}
              onClick={() => {
                setIsOpen(false);
                onLogout();
              }}
              className="w-full flex items-center gap-2 px-2.5 min-h-10 py-2 rounded-lg text-destructive hover:bg-destructive/10 transition-colors cursor-pointer text-xs font-semibold text-start focus-visible:outline-2 focus-visible:outline-ring"
            >
              <LogOut className="h-4 w-4" />
              <span>{tr("Sign Out")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
