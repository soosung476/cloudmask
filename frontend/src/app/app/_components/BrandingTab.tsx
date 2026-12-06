"use client";

import { useState } from "react";
import { Lock, MicOff, ShieldCheck, Trash2, Upload } from "lucide-react";
import { api, getApiBaseUrl } from "@/lib/api";
import { getMessages, isDistinctNotice } from "@/lib/i18n";
import { resolveIsDark, type Clinic, type Subscription, type ThemeOverride } from "@/lib/types";
import { errorMessage, hasFeature, INPUT_CLASS, LABEL_CLASS, type ShowToast, type T } from "./shared";

const SEAL_KO = getMessages("ko").privacySealDefault;

interface BrandingTabProps {
  t: T;
  token: string;
  clinic: Clinic | null;
  subscription: Subscription | null;
  onClinic: (c: Clinic) => void;
  showToast: ShowToast;
}

export function BrandingTab(props: BrandingTabProps) {
  if (!props.clinic) {
    return <p className="text-sm text-[var(--ink-muted)]">{props.t.common.loading}</p>;
  }
  // Keyed by clinic id so the form re-initializes from server data without effects.
  return <BrandingForm key={props.clinic.id} {...props} clinic={props.clinic} />;
}

function BrandingForm({ t, token, clinic, subscription, onClinic, showToast }: BrandingTabProps & { clinic: Clinic }) {
  const b = t.admin.branding;
  const brandingAllowed = hasFeature(subscription, "custom_branding");
  const [brandName, setBrandName] = useState(clinic.name);
  const [brandNotice, setBrandNotice] = useState(clinic.custom_notice ?? "");
  const [brandTheme, setBrandTheme] = useState<ThemeOverride>(clinic.default_theme);
  const [saving, setSaving] = useState(false);
  const [logoBusy, setLogoBusy] = useState(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload: Parameters<typeof api.updateClinic>[1] = {
        name: brandName.trim() || clinic.name,
        default_theme: brandTheme,
      };
      // The backend rejects any custom_notice (even unchanged) on plans without custom_branding,
      // so only send it when allowed AND actually edited. "" clears the notice server-side.
      const nextNotice = brandNotice.trim();
      if (brandingAllowed && nextNotice !== (clinic.custom_notice ?? "").trim()) {
        payload.custom_notice = nextNotice;
      }
      const updated = await api.updateClinic(token, payload);
      onClinic(updated);
      showToast(b.saved);
    } catch (err) {
      showToast(errorMessage(err, b.saveFail), "error");
    } finally {
      setSaving(false);
    }
  };

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setLogoBusy(true);
    try {
      onClinic(await api.uploadClinicLogo(token, file));
      showToast(b.logoUploaded);
    } catch (err) {
      showToast(errorMessage(err, b.logoUploadFail), "error");
    } finally {
      setLogoBusy(false);
      input.value = ""; // allow re-selecting the same file
    }
  };

  const handleLogoDelete = async () => {
    if (!window.confirm(b.deleteLogoConfirm)) return;
    setLogoBusy(true);
    try {
      onClinic(await api.deleteClinicLogo(token));
      showToast(b.logoDeleted);
    } catch (err) {
      showToast(errorMessage(err, b.logoDeleteFail), "error");
    } finally {
      setLogoBusy(false);
    }
  };

  const logoSrc = clinic.logo_url ? `${getApiBaseUrl()}${clinic.logo_url}` : null;
  const previewDark = resolveIsDark("cloud", brandTheme);
  // Mirrors the kiosk: a notice identical to the mandatory seal is not rendered twice.
  const previewNotice = isDistinctNotice(brandNotice) ? brandNotice.trim() : null;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
      <form onSubmit={handleSave} className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6">
        <h2 className="font-editorial text-xl font-medium">{b.title}</h2>
        <p className="mt-1 text-xs text-[var(--ink-secondary)]">{b.desc}</p>

        <div className="mt-6 space-y-4">
          <div>
            <span id="logo-label" className={LABEL_CLASS}>
              {b.logo}
            </span>
            {!brandingAllowed && (
              <p className="mb-2 inline-flex items-center gap-1.5 rounded-lg bg-[#EFECE5] px-3 py-1.5 text-[11px] text-[var(--ink-secondary)]">
                <Lock className="h-3 w-3" aria-hidden="true" />
                {b.locked}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-3">
              {logoSrc ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={logoSrc}
                  alt={clinic.name}
                  className="h-12 max-w-[140px] rounded border border-[var(--border-hairline)] bg-white object-contain p-1.5"
                />
              ) : (
                <div className="flex h-12 w-28 items-center justify-center rounded border border-dashed border-[var(--border-hairline)] text-[11px] text-[var(--ink-muted)]">
                  {b.noLogo}
                </div>
              )}
              <label
                htmlFor="logo-file-input"
                aria-disabled={!brandingAllowed || logoBusy}
                className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-white px-4 py-2 text-xs font-medium focus-within:ring-2 focus-within:ring-[#264653]/30 sm:min-h-9 ${
                  brandingAllowed && !logoBusy ? "cursor-pointer hover:bg-[#ECE8DF]" : "cursor-not-allowed opacity-50"
                }`}
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                {b.chooseLogo}
                <input
                  id="logo-file-input"
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  aria-describedby="logo-label"
                  disabled={!brandingAllowed || logoBusy}
                  onChange={(e) => void handleLogoUpload(e)}
                  className="sr-only"
                />
              </label>
              {clinic.logo_url && (
                <button
                  id="logo-delete-btn"
                  type="button"
                  disabled={logoBusy}
                  onClick={() => void handleLogoDelete()}
                  className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-white px-4 py-2 text-xs font-medium text-[#9C422E] hover:bg-[#C76F5B]/10 disabled:opacity-50 sm:min-h-9"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {b.deleteLogo}
                </button>
              )}
            </div>
          </div>

          <div>
            <label htmlFor="brand-name" className={LABEL_CLASS}>
              {b.name}
            </label>
            <input
              id="brand-name"
              type="text"
              maxLength={80}
              value={brandName}
              onChange={(e) => setBrandName(e.target.value)}
              className={INPUT_CLASS}
            />
          </div>

          <div>
            <label htmlFor="brand-notice" className={LABEL_CLASS}>
              {b.notice}
            </label>
            <input
              id="brand-notice"
              type="text"
              maxLength={120}
              placeholder={b.noticePh}
              aria-describedby={brandingAllowed ? "brand-notice-hint" : "brand-notice-hint brand-notice-locked"}
              value={brandNotice}
              disabled={!brandingAllowed}
              onChange={(e) => setBrandNotice(e.target.value)}
              className={`${INPUT_CLASS} disabled:cursor-not-allowed disabled:opacity-60`}
            />
            {!brandingAllowed && (
              <p
                id="brand-notice-locked"
                className="mt-1.5 inline-flex items-center gap-1.5 rounded-lg bg-[#EFECE5] px-3 py-1.5 text-[11px] text-[var(--ink-secondary)]"
              >
                <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                {b.noticeLocked}
              </p>
            )}
            <p id="brand-notice-hint" className="mt-1 text-[11px] text-[var(--ink-muted)]">
              {b.noticeHint}
            </p>
          </div>

          <fieldset>
            <legend className={LABEL_CLASS}>{b.theme}</legend>
            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
              {(
                [
                  { id: "auto", label: b.themeAuto },
                  { id: "light", label: b.themeLight },
                  { id: "dark", label: b.themeDark },
                ] as Array<{ id: ThemeOverride; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={brandTheme === opt.id}
                  onClick={() => setBrandTheme(opt.id)}
                  className={`min-h-11 cursor-pointer rounded-xl border px-3 py-2.5 font-medium transition ${
                    brandTheme === opt.id
                      ? "border-[#1A1E21] bg-[#1A1E21] text-[#F6F4EF]"
                      : "border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </fieldset>
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-5">
          <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
            <ShieldCheck className="h-4 w-4 text-[#264653]" aria-hidden="true" />
            {b.savedNote}
          </span>
          <button
            type="submit"
            disabled={saving}
            className="min-h-11 cursor-pointer rounded-full bg-[#264653] px-5 py-2.5 text-xs font-medium text-[#F6F4EF] hover:bg-[#1D3640] disabled:opacity-60"
          >
            {saving ? t.common.processing : b.save}
          </button>
        </div>
      </form>

      {/* Live mini preview of the waiting-room kiosk */}
      <section aria-labelledby="brand-preview-title" className="lg:sticky lg:top-36 lg:self-start">
        <h3 id="brand-preview-title" className="mb-2 text-xs font-medium text-[var(--ink-secondary)]">
          {b.previewTitle}
        </h3>
        <div
          className={`relative flex aspect-[4/3] flex-col justify-between overflow-hidden rounded-2xl border p-4 transition-colors ${
            previewDark
              ? "border-white/10 bg-gradient-to-b from-[#1B2328] to-[#0F1418] text-[#F2EFE8]"
              : "border-[var(--border-hairline)] bg-gradient-to-b from-[#F4F1EA] to-[#E9E4DA] text-[#1A1E21]"
          }`}
        >
          <div className="flex items-center gap-2">
            {logoSrc ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={logoSrc} alt="" className="h-5 max-w-[72px] rounded object-contain" />
            ) : (
              <span className={`h-1.5 w-1.5 rounded-full ${previewDark ? "bg-[#A9C7D4]" : "bg-[#264653]"}`} />
            )}
            <div className="min-w-0">
              <div className="font-editorial truncate text-xs font-medium">{brandName || clinic.name}</div>
              <div className="text-[9px] opacity-60">{b.previewZone}</div>
            </div>
          </div>

          <div className="text-center">
            <div className="text-[8px] tracking-[0.2em] uppercase opacity-60">{t.spaces.cloud.en} · Acoustic Privacy</div>
            <div className="font-editorial mt-1 text-2xl font-medium">{t.spaces.cloud.name}</div>
          </div>

          <div className="space-y-1.5">
            {previewNotice && (
              <div
                className={`max-w-full truncate rounded-md border px-2 py-1 text-[9px] ${
                  previewDark ? "border-white/12 bg-black/25" : "border-[#1A1E21]/10 bg-white/60"
                }`}
              >
                {previewNotice}
              </div>
            )}
            <div
              className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-[9px] ${
                previewDark ? "border-white/12 bg-black/25" : "border-[#1A1E21]/10 bg-white/60"
              }`}
            >
              <ShieldCheck className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate font-medium" lang="ko">
                {SEAL_KO}
              </span>
              <MicOff className="h-2.5 w-2.5 shrink-0 opacity-60" aria-hidden="true" />
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
