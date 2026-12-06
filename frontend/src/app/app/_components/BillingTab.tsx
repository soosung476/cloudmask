"use client";

import { useState } from "react";
import { Check, Lock } from "lucide-react";
import { api } from "@/lib/api";
import { format, useLocale } from "@/lib/i18n";
import type { BillingCycle, Clinic, PaymentLog, Subscription } from "@/lib/types";
import { errorMessage, formatDate, type FeatureKey, type ShowToast, type T } from "./shared";

type PaidTier = "solo" | "clinic";

const PRICES: Record<PaidTier, Record<BillingCycle, string>> = {
  solo: { monthly: "29,000", yearly: "23,200" },
  clinic: { monthly: "79,000", yearly: "63,200" },
};

const FEATURE_KEYS: FeatureKey[] = ["multi_zone", "schedules", "custom_branding", "local_fft"];

function buildSandboxAuthKey(): string {
  return `toss_sandbox_auth_${Date.now()}`;
}

interface BillingTabProps {
  t: T;
  token: string;
  clinic: Clinic | null;
  subscription: Subscription | null;
  payments: PaymentLog[];
  trialDaysLeft: number | null;
  onSubscription: (s: Subscription) => void;
  onPayments: (p: PaymentLog[]) => void;
  showToast: ShowToast;
}

export function BillingTab({
  t,
  token,
  clinic,
  subscription,
  payments,
  trialDaysLeft,
  onSubscription,
  onPayments,
  showToast,
}: BillingTabProps) {
  const b = t.admin.billing;
  const [locale] = useLocale();
  const [billingCycle, setBillingCycle] = useState<BillingCycle>(subscription?.billing_cycle ?? "monthly");
  const [busy, setBusy] = useState<string | null>(null);

  const effectiveTier = subscription?.effective_tier ?? subscription?.plan_tier ?? "trial";
  const isExpired = effectiveTier === "expired";
  const isPaid =
    Boolean(subscription?.has_billing_key) &&
    (subscription?.plan_tier === "solo" || subscription?.plan_tier === "clinic") &&
    !isExpired;
  const cancelScheduled = Boolean(subscription?.cancel_at_period_end);
  const periodEnd = formatDate(subscription?.current_period_end, locale);
  const tierName = (tier: PaidTier) => b.tiers[tier];

  const refreshHistory = async () => {
    try {
      onPayments(await api.billingHistory(token));
    } catch {
      // History is non-critical.
    }
  };

  const subscribe = async (tier: PaidTier) => {
    if (!clinic) return;
    setBusy(`subscribe-${tier}`);
    try {
      const sub = await api.issueTossKey(token, {
        auth_key: buildSandboxAuthKey(),
        customer_key: `cust_${clinic.id.slice(0, 12)}`,
        plan_tier: tier,
        billing_cycle: billingCycle,
      });
      onSubscription(sub);
      await refreshHistory();
      showToast(format(b.subscribed, { plan: tierName(tier) }));
    } catch (err) {
      showToast(errorMessage(err, b.payFail), "error");
    } finally {
      setBusy(null);
    }
  };

  /**
   * Switches plan/cycle. With `resume`, re-selecting the current tier+cycle while a cancellation is
   * scheduled: the backend treats it as an in-period change (no charge) and clears cancel_at_period_end.
   */
  const changePlan = async (tier: PaidTier, resume = false) => {
    const plan = tierName(tier);
    if (!window.confirm(format(resume ? b.resumeConfirm : b.changeConfirm, { plan }))) return;
    setBusy(`change-${tier}`);
    try {
      onSubscription(await api.changePlan(token, { plan_tier: tier, billing_cycle: billingCycle }));
      await refreshHistory();
      showToast(format(resume ? b.resumed : b.planChanged, { plan }));
    } catch (err) {
      showToast(errorMessage(err, resume ? b.resumeFail : b.changeFail), "error");
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (!window.confirm(b.cancelConfirm)) return;
    setBusy("cancel");
    try {
      onSubscription(await api.cancelSubscription(token));
      showToast(b.cancelDone);
    } catch (err) {
      showToast(errorMessage(err, b.cancelFail), "error");
    } finally {
      setBusy(null);
    }
  };

  const headline = isExpired
    ? b.expired
    : subscription?.plan_tier === "trial"
      ? format(b.trial, { days: trialDaysLeft ?? "–" })
      : subscription
        ? `${b.tiers[subscription.plan_tier]} (${subscription.billing_cycle === "yearly" ? b.cycleYearly : b.cycleMonthly})`
        : t.common.loading;

  const planButton = (tier: PaidTier, dark: boolean) => {
    const isCurrent = isPaid && subscription?.plan_tier === tier && subscription?.billing_cycle === billingCycle;
    const base = `mt-6 min-h-11 w-full cursor-pointer rounded-full py-2.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-60 ${
      dark
        ? "bg-[#F6F4EF] text-[#191E22] hover:bg-[#E4E0D7]"
        : "border border-[#1A1E21] hover:bg-[#1A1E21] hover:text-[#F6F4EF]"
    }`;
    if (isCurrent && cancelScheduled) {
      return (
        <button
          id={`billing-resume-${tier}-btn`}
          type="button"
          disabled={busy !== null}
          onClick={() => void changePlan(tier, true)}
          className={base}
        >
          {busy === `change-${tier}` ? t.common.processing : b.resumePlan}
        </button>
      );
    }
    if (isCurrent) {
      return (
        <button type="button" disabled className={base} aria-current="true">
          {b.currentPlan}
        </button>
      );
    }
    if (isPaid) {
      return (
        <button type="button" disabled={busy !== null} onClick={() => void changePlan(tier)} className={base}>
          {busy === `change-${tier}` ? t.common.processing : format(b.switchTo, { plan: tierName(tier) })}
        </button>
      );
    }
    return (
      <button type="button" disabled={busy !== null || !clinic} onClick={() => void subscribe(tier)} className={base}>
        {busy === `subscribe-${tier}` ? t.common.processing : format(b.subscribe, { plan: tierName(tier) })}
      </button>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6">
        <div>
          <div className="text-xs text-[var(--ink-muted)]">{b.current}</div>
          <div className="font-editorial mt-1 text-2xl font-medium">{headline}</div>
          {subscription && (
            <p className="mt-1 text-xs text-[var(--ink-secondary)]">
              {format(b.summary, { count: subscription.max_zones, status: subscription.status })}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
            <span
              className={`rounded-full px-2.5 py-0.5 font-semibold ${
                isExpired ? "bg-[#C76F5B]/15 text-[#8A3A28]" : "bg-[#264653]/12 text-[#1E3944]"
              }`}
            >
              {b.effectiveTier}: {b.tiers[effectiveTier]}
            </span>
            {cancelScheduled ? (
              <span className="rounded-full bg-[#C28D49]/15 px-2.5 py-0.5 font-medium text-[#7A5520]">
                {periodEnd ? format(b.cancelScheduled, { date: periodEnd }) : b.cancelScheduledNoDate}
              </span>
            ) : isPaid && periodEnd ? (
              <span className="text-[var(--ink-muted)]">{format(b.renews, { date: periodEnd })}</span>
            ) : null}
          </div>
        </div>

        <div className="flex flex-col items-end gap-2">
          <div
            role="group"
            aria-label={`${b.monthly} / ${b.yearly}`}
            className="inline-flex rounded-full border border-[var(--border-hairline)] bg-[#F1EEE7] p-1 text-xs font-medium"
          >
            {(["monthly", "yearly"] as const).map((cycle) => (
              <button
                key={cycle}
                type="button"
                aria-pressed={billingCycle === cycle}
                onClick={() => setBillingCycle(cycle)}
                className={`min-h-11 cursor-pointer rounded-full px-3.5 py-1.5 sm:min-h-8 ${
                  billingCycle === cycle ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
                }`}
              >
                {cycle === "monthly" ? b.monthly : b.yearly}
              </button>
            ))}
          </div>
          {isPaid && !cancelScheduled && (
            <button
              id="billing-cancel-btn"
              type="button"
              disabled={busy !== null}
              onClick={() => void cancel()}
              className="min-h-11 cursor-pointer rounded-full px-3 text-xs text-[#9C422E] underline underline-offset-4 disabled:opacity-50 sm:min-h-8"
            >
              {busy === "cancel" ? t.common.processing : b.cancel}
            </button>
          )}
        </div>
      </div>

      {subscription && (
        <section aria-labelledby="features-title" className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-5">
          <h3 id="features-title" className="text-xs font-semibold text-[var(--ink-secondary)]">
            {b.featuresTitle}
          </h3>
          <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {FEATURE_KEYS.map((key) => {
              const on = !isExpired && Boolean(subscription.features?.[key]);
              return (
                <li
                  key={key}
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                    on ? "border-[#264653]/25 bg-[#264653]/6" : "border-[var(--border-hairline)] bg-white opacity-75"
                  }`}
                >
                  <span className="font-medium">{b.features[key]}</span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      on ? "bg-[#264653] text-white" : "bg-[#EFECE5] text-[var(--ink-secondary)]"
                    }`}
                  >
                    {on ? <Check className="h-2.5 w-2.5" aria-hidden="true" /> : <Lock className="h-2.5 w-2.5" aria-hidden="true" />}
                    {on ? b.featureOn : b.featureOff}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div className="grid gap-5 md:grid-cols-2">
        <div className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6">
          <div className="text-xs font-medium text-[var(--ink-muted)] uppercase">Solo</div>
          <div className="font-editorial mt-2 text-3xl font-semibold">
            {format(b.price, { price: PRICES.solo[billingCycle] })}
            <span className="ml-1 text-sm font-normal text-[var(--ink-muted)]">{b.perMonth}</span>
          </div>
          <ul className="mt-4 space-y-2 text-xs text-[var(--ink-secondary)]">
            {b.soloFeatures.map((f) => (
              <li key={f} className="flex items-center gap-2">
                <Check className="h-3.5 w-3.5 text-[#264653]" aria-hidden="true" /> {f}
              </li>
            ))}
          </ul>
          {planButton("solo", false)}
        </div>

        <div className="rounded-2xl border border-[#1A1E21] bg-[#191E22] p-6 text-[#F2EFE8]">
          <div className="text-xs font-medium text-[#9FB4BF] uppercase">Clinic</div>
          <div className="font-editorial mt-2 text-3xl font-semibold">
            {format(b.price, { price: PRICES.clinic[billingCycle] })}
            <span className="ml-1 text-sm font-normal text-[#9AA5AC]">{b.perMonth}</span>
          </div>
          <ul className="mt-4 space-y-2 text-xs text-[#CED6DB]">
            {b.clinicFeatures.map((f) => (
              <li key={f} className="flex items-center gap-2">
                <Check className="h-3.5 w-3.5 text-[#88B4C4]" aria-hidden="true" /> {f}
              </li>
            ))}
          </ul>
          {planButton("clinic", true)}
        </div>
      </div>

      {payments.length > 0 && (
        <div className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6">
          <h3 className="text-sm font-semibold">{b.history}</h3>
          <ul className="mt-3 divide-y divide-[var(--border-hairline)] text-xs">
            {payments.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div>
                  <span className="font-semibold uppercase">{p.plan_tier}</span>
                  <span className="ml-2 text-[var(--ink-muted)]">({p.order_id})</span>
                  <span className="ml-2 text-[var(--ink-muted)]">{formatDate(p.paid_at, locale)}</span>
                </div>
                <div className="font-mono font-medium">
                  {format(b.price, { price: p.amount_krw.toLocaleString("ko-KR") })} · {p.status}
                  {p.receipt_url && (
                    <a
                      href={p.receipt_url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="ml-2 font-sans text-[#264653] underline underline-offset-4"
                    >
                      ↗
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
