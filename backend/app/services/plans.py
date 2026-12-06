from dataclasses import dataclass


@dataclass(frozen=True)
class PlanConfig:
    tier: str
    max_zones: int
    monthly_krw: int
    yearly_monthly_krw: int
    custom_branding: bool
    schedules: bool
    local_fft: bool


PLAN_CONFIGS: dict[str, PlanConfig] = {
    "trial": PlanConfig(
        tier="trial",
        max_zones=5,
        monthly_krw=0,
        yearly_monthly_krw=0,
        custom_branding=True,
        schedules=True,
        local_fft=True,
    ),
    "solo": PlanConfig(
        tier="solo",
        max_zones=1,
        monthly_krw=29_000,
        yearly_monthly_krw=23_200,
        custom_branding=False,
        schedules=False,
        local_fft=False,
    ),
    "clinic": PlanConfig(
        tier="clinic",
        max_zones=5,
        monthly_krw=79_000,
        yearly_monthly_krw=63_200,
        custom_branding=True,
        schedules=True,
        local_fft=True,
    ),
}


def get_plan_config(tier: str) -> PlanConfig:
    return PLAN_CONFIGS.get(tier, PLAN_CONFIGS["solo"])


def calculate_charge_krw(tier: str, billing_cycle: str) -> int:
    cfg = get_plan_config(tier)
    if billing_cycle == "yearly":
        return cfg.yearly_monthly_krw * 12
    return cfg.monthly_krw


def get_feature_flags(tier: str) -> dict[str, bool]:
    cfg = get_plan_config(tier)
    return {
        "custom_branding": cfg.custom_branding,
        "schedules": cfg.schedules,
        "local_fft": cfg.local_fft,
        "multi_zone": cfg.max_zones > 1,
    }
