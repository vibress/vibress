import React, { useEffect, useState } from "react";
import { memberApi, MemberApiError } from "../lib/member-api";
import { captureReturnTo } from "../lib/return-to";
import { navigate } from "../router";
import { BrandLogo, Shell } from "../components/Shell";
import { useSite } from "../lib/site";
import { usePortalLocale } from "../lib/i18n";

export function SignInPage() {
  const site = useSite();
  const { tp } = usePortalLocale();
  useEffect(() => {
    captureReturnTo();
  }, []);
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await memberApi.requestAuthLink(email);
      navigate("/check-email");
    } catch (err) {
      if (err instanceof MemberApiError && err.status === 429) {
        setError(tp("Too many requests. Please try again shortly."));
      } else {
        setError(tp("Something went wrong. Please try again."));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Shell center>
      <div className="ap-card ap-card-narrow ap-card-center">
        <BrandLogo />
        <h1 className="ap-title ap-title-sm" dir="auto">
          {site ? tp("Sign in to {title}", { title: site.title }) : tp("Sign in")}
        </h1>
        <p className="ap-sub">{tp("Enter your email and we'll send you a link.")}</p>

        <form onSubmit={handleSubmit} style={{ marginTop: 28 }}>
          <div className="ap-field">
            <label className="ap-label" htmlFor="email">
              {tp("Email Address")}
            </label>
            <input
              id="email"
              className="ap-input"
              type="email"
              dir="ltr"
              autoComplete="email"
              inputMode="email"
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              required
            />
          </div>

          {error && (
            <p role="alert" className="ap-alert bad">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="ap-btn ap-btn-block"
          >
            {submitting ? tp("Sending…") : tp("Continue")}
          </button>
        </form>

        <p className="ap-footnote">
          {tp("No password needed. We'll email you a secure, one-time sign-in link.")}
        </p>
      </div>
    </Shell>
  );
}
