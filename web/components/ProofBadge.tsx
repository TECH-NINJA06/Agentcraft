"use client";

import { useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
import { MatchProof } from "@/lib/types";

export function ProofBadge({ matchId, phase }: { matchId: string; phase: string }) {
  const [proof, setProof] = useState<MatchProof | null>(null);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    fetch(`${API_URL}/v1/matches/${matchId}/proof`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: MatchProof | null) => {
        if (active && data) setProof(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [matchId, phase]);

  if (!proof) return null;

  const isFinished = ["ENDED", "PUBLISHED", "DISPUTED"].includes(phase);
  const badgeClass = proof.verified
    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
    : !isFinished
      ? "border-zinc-700 bg-zinc-900 text-zinc-300"
      : "border-red-500/40 bg-red-500/15 text-red-300";

  const label = proof.verified
    ? "Verified Hash Chain"
    : !isFinished
      ? "Log Open (Live)"
      : "Unverified Log";

  const copyCmd = () => {
    navigator.clipboard?.writeText(proof.cli_verify_cmd);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition hover:brightness-110 ${badgeClass}`}
      >
        <span>{proof.verified ? "✓" : !isFinished ? "●" : "!"}</span>
        <span>{label}</span>
      </button>

      {open && (
        <div className="absolute right-0 z-30 mt-2 w-96 rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-xs shadow-2xl">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="font-semibold uppercase tracking-wider text-zinc-200">
              Tamper-Evident Proof
            </h3>
            <button onClick={() => setOpen(false)} className="text-zinc-500 hover:text-zinc-200">
              ✕
            </button>
          </div>

          <dl className="space-y-2 font-mono text-[11px]">
            <div className="flex justify-between">
              <dt className="text-zinc-500">Event Parity</dt>
              <dd className={proof.events_match ? "text-emerald-300" : "text-amber-300"}>
                {proof.jsonl_events ?? "—"} JSONL / {proof.db_events} Postgres
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-zinc-500">Chain Integrity</dt>
              <dd className={proof.chain_valid ? "text-emerald-300" : "text-red-300"}>
                {proof.chain_valid ? "Valid" : proof.error ?? "Not closed"}
              </dd>
            </div>
            <div>
              <dt className="text-zinc-500">Final SHA-256</dt>
              <dd className="mt-0.5 break-all rounded bg-zinc-900 p-1.5 text-[10px] text-zinc-300">
                {proof.computed_hash ?? proof.db_final_hash ?? "Pending match close"}
              </dd>
            </div>
          </dl>

          <div className="mt-3 flex gap-2">
            {proof.jsonl_available && (
              <a
                href={`${API_URL}/v1/matches/${matchId}/log.jsonl`}
                download={`${matchId}.jsonl`}
                className="flex-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-center font-medium text-white hover:bg-emerald-500"
              >
                Download .jsonl
              </a>
            )}
            {proof.final_json_available && (
              <a
                href={`${API_URL}/v1/matches/${matchId}/final.json`}
                download={`${matchId}.final.json`}
                className="flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-center font-medium text-zinc-200 hover:bg-zinc-800"
              >
                Download .final.json
              </a>
            )}
          </div>

          <div className="mt-3 rounded-lg bg-zinc-900 p-2">
            <div className="mb-1 flex items-center justify-between text-[10px] text-zinc-500">
              <span>Independent CLI verification</span>
              <button onClick={copyCmd} className="text-emerald-400 hover:underline">
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <code className="block break-all text-[10px] text-zinc-300">{proof.cli_verify_cmd}</code>
          </div>
        </div>
      )}
    </div>
  );
}