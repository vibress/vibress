import React, { useState } from "react";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from "./ui/card";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Lock, Mail, ArrowRight, ShieldCheck } from "lucide-react";
import { useAdminLocale } from "../lib/admin-locale";
import { VibressBrandMark } from "./common/VibressBrandMark";

interface LoginPageProps {
  loginFn: (email: string, password?: string) => Promise<void>;
  onLoginSuccess: () => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({
  loginFn,
  onLoginSuccess,
}) => {
  const { tr } = useAdminLocale();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setError(null);
    try {
      await loginFn(email, password);
      onLoginSuccess();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : tr("Failed to login. Check credentials."),
      );
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <main id="admin-main" className="min-h-screen w-full flex items-center justify-center bg-background p-4 border-b border-border">
      <div className="w-full max-w-md space-y-6">
        {/* Minimal Logo Header */}
        <div className="text-center space-y-2">
          <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl border border-border bg-card text-foreground shadow-xs mb-2">
            <VibressBrandMark className="size-9" />
          </div>
          <h1 className="text-2xl font-black tracking-tight text-foreground">
            {tr("Vibress Admin")}
          </h1>
          <p className="text-xs text-muted-foreground">
            {tr("Publication Management Console")}
          </p>
        </div>

        {/* Minimal Login Card */}
        <Card className="border border-border shadow-sm">
          <CardHeader className="space-y-1 pb-4">
            <CardTitle className="text-base font-bold">{tr("Sign In")}</CardTitle>
            <CardDescription className="text-xs">
              {tr("Enter your email address to access your dashboard.")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {error && (
              <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 text-xs font-medium flex items-center gap-2">
                {error}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-3">
              <div className="space-y-1">
                <label
                  htmlFor="email"
                  className="text-xs font-medium text-foreground"
                >
                  {tr("Email Address")}
                </label>
                <div className="relative">
                  <Mail className="absolute start-3 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    id="email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="user@vibress.com"
                    className="ps-9 h-9 text-xs"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="password"
                  className="text-xs font-medium text-foreground"
                >
                  {tr("Password")}
                </label>
                <div className="relative">
                  <Lock className="absolute start-3 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    id="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••••••"
                    className="ps-9 h-9 text-xs"
                  />
                </div>
              </div>

              <Button
                type="submit"
                disabled={isLoading}
                className="w-full h-9 text-xs font-semibold gap-2"
              >
                {isLoading ? (
                  <span className="flex items-center gap-2">
                    <span className="h-3.5 w-3.5 border-2 border-primary-foreground border-t-transparent rounded-full animate-spin" />
                    {tr("Signing in...")}
                  </span>
                ) : (
                  <>
                    {tr("Continue")} <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
                  </>
                )}
              </Button>
            </form>
          </CardContent>
          <CardFooter className="border-t border-border pt-4 text-center justify-center">
            <p className="text-[11px] text-muted-foreground flex items-center gap-1">
              <ShieldCheck className="h-3.5 w-3.5 text-foreground" /> {tr("Session Secured")}
            </p>
          </CardFooter>
        </Card>
      </div>
    </main>
  );
};
