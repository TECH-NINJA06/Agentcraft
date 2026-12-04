"use client";

import { AgentInspection } from "@/lib/types";

export function AgentTelemetryPanel({ data }: { data: AgentInspection }) {
  const usage = data.usage;
  const attest = data.attestation;
  const ac = data.anticheat_summary;

  return (
    <div className="space-y-4">
      {/* Sealed Container Attestation */}
      {attest && (
        <section className="rounded-lg border border-emerald-500/30 bg-emerald-950/15 p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold uppercase tracking-wider text-emerald-300">
              Sealed Container Attested
            </span>
            <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[10px] text-emerald-200">
              {attest.sandbox?.egress_blocked ? "ZERO-EGRESS" : "SANDBOX"}
            </span>
          </div>
          <dl className="mt-2 space-y-1 font-mono text-[11px] text-zinc-300">
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Image</dt>
              <dd className="truncate text-right">{attest.image_ref}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Digest</dt>
              <dd className="truncate text-right text-emerald-300" title={attest.image_digest}>
                {attest.image_digest.slice(0, 26)}…
              </dd>
            </div>
            {attest.sandbox && (
              <div className="flex justify-between gap-2">
                <dt className="text-zinc-500">Quota</dt>
                <dd>
                  {attest.sandbox.cpus} CPU · {attest.sandbox.memory} RAM · {attest.sandbox.pids_limit} PIDs
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}

      {/* Inference Proxy Cost & Token Metering */}
      <section className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
        <div className="mb-2 flex items-center justify-between">
          <h4 className="font-semibold uppercase tracking-wider text-zinc-300">
            Inference Metering
          </h4>
          <span className="font-mono text-[11px] font-semibold text-emerald-300">
            ${(usage?.cost_usd ?? 0).toFixed(4)}
          </span>
        </div>

        {usage && usage.requests > 0 ? (
          <>
            <div className="grid grid-cols-3 gap-2 text-center font-mono">
              <div className="rounded bg-zinc-950 p-2">
                <div className="text-[10px] text-zinc-500">Calls</div>
                <div className="text-sm font-semibold text-zinc-100">{usage.requests}</div>
              </div>
              <div className="rounded bg-zinc-950 p-2">
                <div className="text-[10px] text-zinc-500">Tokens In / Out</div>
                <div className="text-[11px] font-semibold text-zinc-100">
                  {usage.tokens_in.toLocaleString()} / {usage.tokens_out.toLocaleString()}
                </div>
              </div>
              <div className="rounded bg-zinc-950 p-2">
                <div className="text-[10px] text-zinc-500">Avg Latency</div>
                <div className="text-sm font-semibold text-zinc-100">{usage.avg_latency_ms} ms</div>
              </div>
            </div>
            {usage.models.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {usage.models.map((m) => (
                  <span
                    key={m}
                    className="rounded border border-zinc-700 bg-zinc-950 px-2 py-0.5 font-mono text-[10px] text-zinc-300"
                  >
                    {m}
                  </span>
                ))}
              </div>
            )}
          </>
        ) : (
          <p className="text-[11px] text-zinc-500">
            No metered proxy calls recorded for this agent.
          </p>
        )}
      </section>

      {/* GrimAC Anti-Cheat Flag Breakdown */}
      <section className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
        <div className="mb-2 flex items-center justify-between">
          <h4 className="font-semibold uppercase tracking-wider text-zinc-300">
            Anti-Cheat (GrimAC)
          </h4>
          <span
            className={`rounded px-2 py-0.5 font-mono text-[10px] font-semibold ${
              (ac?.total_flags ?? 0) > 0
                ? "bg-amber-500/20 text-amber-300"
                : "bg-emerald-500/15 text-emerald-300"
            }`}
          >
            {ac?.total_flags ?? 0} flags
          </span>
        </div>

        {ac && ac.checks.length > 0 ? (
          <ul className="space-y-1.5 font-mono text-[11px]">
            {ac.checks.map((c) => (
              <li
                key={c.check}
                className="flex items-center justify-between rounded bg-zinc-950 px-2.5 py-1.5"
              >
                <span className="text-amber-200">{c.check}</span>
                <span className="text-zinc-400">
                  {c.flags}× · max VL {c.max_vl.toFixed(1)}
                  {c.setbacks > 0 ? ` · ${c.setbacks} setback` : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[11px] text-zinc-500">Clean — zero GrimAC anti-cheat flags.</p>
        )}
      </section>
    </div>
  );
}