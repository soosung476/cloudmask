"use client";

import { useState } from "react";
import Link from "next/link";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { api } from "@/lib/api";
import { useMessages } from "@/lib/i18n";
import type { AuthSession } from "@/lib/types";
import { errorMessage, INPUT_CLASS, LABEL_CLASS, SELECT_CLASS } from "./shared";

const CATEGORIES = ["counseling", "psychiatry", "dermatology", "dental"] as const;

export function AuthScreen({ onSession, notice }: { onSession: (s: AuthSession) => void; notice?: string }) {
  const t = useMessages();
  const a = t.admin.auth;
  const [authMode, setAuthMode] = useState<"signup" | "login">("signup");
  const [authError, setAuthError] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [clinicName, setClinicName] = useState("");
  const [category, setCategory] = useState<string>("counseling");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError("");
    setAuthLoading(true);
    try {
      const res =
        authMode === "signup"
          ? await api.signup({ email, password, name, clinic_name: clinicName, category })
          : await api.login({ email, password });
      onSession(res);
    } catch (err) {
      setAuthError(errorMessage(err, a.errLogin));
    } finally {
      setAuthLoading(false);
    }
  };

  const handleDemo = async () => {
    setAuthError("");
    setAuthLoading(true);
    try {
      onSession(await api.demoLogin());
    } catch (err) {
      setAuthError(errorMessage(err, a.errDemo));
    } finally {
      setAuthLoading(false);
    }
  };

  const tabClass = (active: boolean) =>
    `flex-1 min-h-11 cursor-pointer rounded-full py-2 transition sm:min-h-9 ${
      active ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
    }`;

  return (
    <div className="surface-grain flex min-h-dvh flex-col justify-between bg-[var(--bg-alabaster)] px-6 py-8">
      <header className="mx-auto flex w-full max-w-4xl items-center justify-between gap-3">
        <Link href="/" className="flex items-center gap-2.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[#264653]" />
          <span className="font-editorial text-lg font-semibold">CloudMask</span>
        </Link>
        <div className="flex items-center gap-3">
          <Link href="/kiosk" className="text-xs text-[var(--ink-secondary)] underline underline-offset-4">
            {a.openKiosk}
          </Link>
          <LocaleSwitcher />
        </div>
      </header>

      <main className="mx-auto my-10 w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-8 shadow-[0_20px_50px_rgba(26,30,33,0.06)]">
        <div
          className="flex rounded-full border border-[var(--border-hairline)] bg-[#F1EEE7] p-1 text-xs font-medium"
          role="group"
        >
          <button
            id="auth-tab-signup"
            type="button"
            aria-pressed={authMode === "signup"}
            onClick={() => setAuthMode("signup")}
            className={tabClass(authMode === "signup")}
          >
            {a.tabSignup}
          </button>
          <button
            id="auth-tab-login"
            type="button"
            aria-pressed={authMode === "login"}
            onClick={() => setAuthMode("login")}
            className={tabClass(authMode === "login")}
          >
            {a.tabLogin}
          </button>
        </div>

        <h1 className="font-editorial mt-6 text-2xl font-medium">
          {authMode === "signup" ? a.titleSignup : a.titleLogin}
        </h1>
        <p className="mt-1.5 text-xs text-[var(--ink-secondary)]">
          {authMode === "signup" ? a.descSignup : a.descLogin}
        </p>

        {notice && (
          <p role="status" className="mt-4 rounded-lg bg-[#264653]/10 px-3 py-2 text-xs text-[#1E3944]">
            {notice}
          </p>
        )}

        <form onSubmit={handleSubmit} className="mt-6 space-y-3.5">
          {authMode === "signup" && (
            <>
              <div>
                <label htmlFor="input-clinic-name" className={LABEL_CLASS}>
                  {a.clinicName}
                </label>
                <input
                  id="input-clinic-name"
                  type="text"
                  required
                  autoComplete="organization"
                  placeholder={a.clinicNamePh}
                  value={clinicName}
                  onChange={(e) => setClinicName(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="input-user-name" className={LABEL_CLASS}>
                    {a.userName}
                  </label>
                  <input
                    id="input-user-name"
                    type="text"
                    required
                    autoComplete="name"
                    placeholder={a.userNamePh}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div>
                  <label htmlFor="input-category" className={LABEL_CLASS}>
                    {a.category}
                  </label>
                  <select
                    id="input-category"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className={SELECT_CLASS}
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {a.categories[c]}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </>
          )}

          <div>
            <label htmlFor="input-email" className={LABEL_CLASS}>
              {a.email}
            </label>
            <input
              id="input-email"
              type="email"
              required
              autoComplete="email"
              placeholder="director@clinic.kr"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={INPUT_CLASS}
            />
          </div>

          <div>
            <label htmlFor="input-password" className={LABEL_CLASS}>
              {a.password}
            </label>
            <input
              id="input-password"
              type="password"
              required
              minLength={6}
              autoComplete={authMode === "signup" ? "new-password" : "current-password"}
              placeholder={a.passwordPh}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={INPUT_CLASS}
            />
          </div>

          {authError && (
            <p role="alert" className="rounded-lg bg-[#C76F5B]/12 px-3 py-2 text-xs text-[#9C422E]">
              {authError}
            </p>
          )}

          <button
            id="auth-submit-btn"
            type="submit"
            disabled={authLoading}
            className="min-h-11 w-full cursor-pointer rounded-full bg-[#1A1E21] py-3 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#2F363B] disabled:opacity-60"
          >
            {authLoading ? t.common.processing : authMode === "signup" ? a.submitSignup : a.submitLogin}
          </button>
        </form>

        <div className="mt-5 border-t border-[var(--border-hairline)] pt-5">
          <button
            id="auth-demo-btn"
            type="button"
            disabled={authLoading}
            onClick={() => void handleDemo()}
            className="min-h-11 w-full cursor-pointer rounded-full border border-[#264653] bg-[#264653]/8 py-2.5 text-xs font-semibold text-[#264653] transition hover:bg-[#264653] hover:text-white disabled:opacity-60"
          >
            {a.demo}
          </button>
        </div>
      </main>

      <footer className="mx-auto text-center text-xs text-[var(--ink-muted)]">{a.footer}</footer>
    </div>
  );
}
