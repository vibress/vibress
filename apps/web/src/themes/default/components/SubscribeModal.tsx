"use client";

import React, { useState, useEffect } from "react";
import { t } from "../../../lib/i18n";

interface SubscribeModalProps {
  isOpen: boolean;
  onClose: () => void;
  siteTitle: string;
  locale?: string | undefined;
}

export function SubscribeModal({
  isOpen,
  onClose,
  siteTitle,
  locale,
}: SubscribeModalProps) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };

    if (isOpen) {
      document.body.style.overflow = "hidden";
      window.addEventListener("keydown", handleKeyDown);
    } else {
      document.body.style.overflow = "";
    }

    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim();
    if (!trimmedEmail || submitting) return;

    setSubmitting(true);
    setErrorMessage(null);

    try {
      const res = await fetch("/api/members/v1/auth/request", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail }),
      });

      if (!res.ok) {
        let message = t("subscribe.error", undefined, locale);
        try {
          const data = (await res.json()) as {
            errors?: Array<{ message?: string }>;
          };
          if (data?.errors?.[0]?.message) {
            message = data.errors[0].message;
          }
        } catch {
          // Non-JSON error body
        }
        setErrorMessage(message);
        return;
      }

      setSubmitted(true);
    } catch {
      setErrorMessage(t("subscribe.error", undefined, locale));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="subscribe-modal-backdrop">
      <button
        type="button"
        className="subscribe-modal-backdrop-hit"
        onClick={onClose}
        aria-label={t("modal.close", undefined, locale)}
        tabIndex={-1}
      />
      <div
        className="subscribe-modal-container"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="subscribe-modal-title"
      >
        <button
          className="subscribe-modal-close"
          onClick={onClose}
          aria-label={t("modal.close", undefined, locale)}
          autoFocus
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>

        <h2 id="subscribe-modal-title" className="subscribe-modal-title">
          {siteTitle}
        </h2>

        {submitted ? (
          <div className="subscribe-modal-success">
            <h3>{t("modal.successTitle", undefined, locale)}</h3>
            <p>{t("modal.successBody", undefined, locale)}</p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="subscribe-modal-form">
            <div className="subscribe-modal-field">
              <label htmlFor="modal-name-input">{t("modal.nameLabel", undefined, locale)}</label>
              <input
                id="modal-name-input"
                type="text"
                placeholder={t("modal.namePlaceholder", undefined, locale)}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="subscribe-modal-field">
              <label htmlFor="modal-email-input">{t("modal.emailLabel", undefined, locale)}</label>
              <input
                id="modal-email-input"
                type="email"
                required
                placeholder={t("modal.emailPlaceholder", undefined, locale)}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            {errorMessage && (
              <p
                role="alert"
                style={{
                  color: "#dc2626",
                  fontSize: "0.875rem",
                  margin: "0 0 0.75rem",
                }}
              >
                {errorMessage}
              </p>
            )}

            <button
              type="submit"
              className="subscribe-modal-submit"
              disabled={submitting}
            >
              {submitting
                ? t("subscribe.submitting", undefined, locale)
                : t("modal.submit", undefined, locale)}
            </button>

            <p className="subscribe-modal-footer-text">
              {t("modal.alreadyMember", undefined, locale)}{" "}
              <a href="/portal/#/sign-in">{t("nav.signin", undefined, locale)}</a>
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
