"""Upstream provider resolution and USD cost calculation for the sealed inference proxy."""

from dataclasses import dataclass
import os


@dataclass(frozen=True)
class UpstreamRoute:
    provider: str
    upstream_model: str
    base_url: str
    api_key: str


# Prices in USD per 1,000,000 tokens: (input_per_1m, output_per_1m)
PRICE_TABLE: dict[str, tuple[float, float]] = {
    # Groq
    "llama-3.3-70b-versatile": (0.59, 0.79),
    "llama-3.1-8b-instant": (0.05, 0.08),
    "openai/gpt-oss-120b": (0.15, 0.60),
    "openai/gpt-oss-20b": (0.075, 0.30),
    # OpenAI
    "gpt-4o": (2.50, 10.00),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4.1-mini": (0.40, 1.60),
    "text-embedding-3-small": (0.02, 0.0),
    "text-embedding-3-large": (0.13, 0.0),
    # Local mock upstream used by smoke_proxy.py (high rate so tiny calls trip test budgets)
    "test-model": (10.0, 20.0),
}

PROVIDER_FALLBACK_PRICES: dict[str, tuple[float, float]] = {
    "ollama": (0.0, 0.0),
    "groq": (0.50, 0.80),
    "openai": (1.00, 3.00),
    "openrouter": (0.50, 1.50),
    "mock": (10.0, 20.0),
}

EXPLICIT_PREFIXES = ("groq/", "ollama/", "openai/", "openrouter/", "mock/")
GROQ_BARE_PREFIXES = ("llama-", "mixtral-", "gemma2-", "qwen-", "openai/gpt-oss")
OPENAI_BARE_PREFIXES = ("gpt-", "o1", "o3", "o4", "text-embedding-")


def _provider_config(provider: str) -> tuple[str, str]:
    if provider == "groq":
        return (
            os.environ.get("GROQ_BASE_URL", "https://api.groq.com/openai/v1").rstrip("/"),
            os.environ.get("GROQ_API_KEY", ""),
        )
    if provider == "ollama":
        return (
            os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434/v1").rstrip("/"),
            os.environ.get("OLLAMA_API_KEY", "ollama"),
        )
    if provider == "openai":
        return (
            os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/"),
            os.environ.get("OPENAI_API_KEY", ""),
        )
    if provider == "openrouter":
        return (
            os.environ.get("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1").rstrip("/"),
            os.environ.get("OPENROUTER_API_KEY", ""),
        )
    if provider == "mock":
        return (
            os.environ.get("ARENA_MOCK_UPSTREAM_URL", "http://127.0.0.1:8099/v1").rstrip("/"),
            "mock-key",
        )
    raise ValueError(f"Unsupported inference provider: {provider}")


def resolve_upstream(requested_model: str) -> UpstreamRoute:
    raw = requested_model.strip()
    if not raw:
        raise ValueError("model is required")

    # Preserve Groq-hosted openai/gpt-oss-* models instead of misrouting to OpenAI
    if raw.startswith("openai/gpt-oss"):
        provider, upstream_model = "groq", raw
    elif raw.startswith(EXPLICIT_PREFIXES):
        provider, upstream_model = raw.split("/", 1)
    elif raw.startswith(GROQ_BARE_PREFIXES):
        provider, upstream_model = "groq", raw
    elif raw.startswith(OPENAI_BARE_PREFIXES):
        provider, upstream_model = "openai", raw
    else:
        default_provider = os.environ.get(
            "ARENA_DEFAULT_PROVIDER",
            "groq" if os.environ.get("GROQ_API_KEY") else "ollama",
        )
        provider, upstream_model = default_provider, raw

    base_url, api_key = _provider_config(provider)
    return UpstreamRoute(
        provider=provider,
        upstream_model=upstream_model,
        base_url=base_url,
        api_key=api_key,
    )


def compute_cost_usd(provider: str, model: str, tokens_in: int, tokens_out: int) -> float:
    if provider == "ollama":
        return 0.0
    in_rate, out_rate = PRICE_TABLE.get(model) or PROVIDER_FALLBACK_PRICES.get(provider, (1.0, 2.0))
    cost = (max(0, tokens_in) * in_rate + max(0, tokens_out) * out_rate) / 1_000_000.0
    return round(cost, 8)