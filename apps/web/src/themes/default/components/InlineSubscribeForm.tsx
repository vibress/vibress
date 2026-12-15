"use client";

import React, { useState } from "react";
import { t } from "../../../lib/i18n";

interface InlineSubscribeFormProps {
  buttonText?: string;
  placeholder?: string;
  variant?: "hero" | "footer";
  locale?: string | undefined;
}

export function InlineSubscribeForm({
  buttonText,
  placeholder,
  variant = "hero",
  locale,
}: InlineSubscribeFormProps) {
  const resolvedButtonText = buttonText ?? t("subscribe.button", undefined, locale);
  const resolvedPlaceholder = placeholder ?? t("modal.emailPlaceholder", undefined, locale);
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<"idle" | "submitting" | "success" | "error">("idle");
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim();
    if (!trimmedEmail || status === "submitting") return;

    setStatus("submitting");
    setFeedbackMessage(null);

    try {
      const res = await fetch("/api/members/v1/auth/request", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail }),
      });

      if (!res.ok) {
        let errorMessage = t("subscribe.error", undefined, locale);
        try {
          const data = (await res.json()) as {
            errors?: Array<{ message?: string }>;
          };
          if (data?.errors?.[0]?.message) {
            errorMessage = data.errors[0].message;
          }
        } catch {
          // Non-JSON error body
        }
        setStatus("error");
        setFeedbackMessage(errorMessage);
        return;
      }

      setEmail("");
      setStatus("success");
      setFeedbackMessage(t("subscribe.checkEmail", undefined, locale));
    } catch {
      setStatus("error");
      setFeedbackMessage(t("subscribe.error", undefined, locale));
    }
  };

  const buttonLabel =
    status === "submitting"
      ? t("subscribe.submitting", undefined, locale)
      : status === "success"
        ? t("subscribe.buttonSuccess", undefined, locale)
        : resolvedButtonText;

  return (
    <form
      onSubmit={handleSubmit}
      className={`inline-subscribe-form ${variant === "hero" ? "is-hero" : "is-footer"}`}
    >
      <div className="inline-subscribe-pill">
        <input
          type="email"
          required
          disabled={status === "submitting"}
          placeholder={resolvedPlaceholder}
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            if (status !== "idle") {
              setStatus("idle");
              setFeedbackMessage(null);
            }
          }}
          aria-label={t("subscribe.emailLabel", undefined, locale)}
        />
        <button
          type="submit"
          className="inline-subscribe-submit"
          disabled={status === "submitting"}
        >
          {buttonLabel}
        </button>
      </div>
      {feedbackMessage && (
        <p
          role={status === "error" ? "alert" : "status"}
          aria-live="polite"
          className={
            status === "error"
              ? "inline-subscribe-feedback is-error"
              : "inline-subscribe-feedback is-success"
          }
          style={{
            marginTop: "0.5rem",
            fontSize: "0.875rem",
            color: status === "error" ? "#dc2626" : "inherit",
          }}
        >
          {feedbackMessage}
        </p>
      )}
    </form>
  );
}
