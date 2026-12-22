"use client";

import { useEffect, useRef, useState } from "react";
import { ccc } from "@ckb-ccc/connector-react";
import { MIN_PLEDGE_CKB } from "@/lib/constants";
import { ckbToShannons, formatCost, formatHash } from "@/lib/utils";
import {
  PledgeSession,
  PLEDGE_SESSION_FEE_CELL,
  PLEDGE_SESSION_HOURS,
  PLEDGE_SESSION_OVERHEAD,
  closeForgetsKey,
  closePledgeSession,
  isNoOwnerCell,
  loadPledgeSession,
  lostPledgeSessionBalance,
  maxPledgeOf,
  openPledgeSession,
  pledgeSessionBalance,
  pledgeSessionBudget,
  recoverPledgeSessions,
  sessionErrorMessage,
  sweepProofCell,
} from "@/lib/pledgeSession";
import { isWalletCancel } from "@/lib/campaignActions";
import { useToast } from "./Toast";

interface PledgeSessionPanelProps {
  signer: ccc.Signer;
  /** The connected wallet's lock hash: only its own session shows (null while unknown) */
  walletLockHash: string | null;
  /** Offer to open a session (the campaign takes pledges). An open session always shows. */
  canOpen: boolean;
  session: PledgeSession | null;
  onChange: (session: PledgeSession | null) => void;
  /** Changes after each pledge, to re-read what is left */
  refreshKey?: string | null;
  disabled?: boolean;
}

/**
 * Opt-in pledge session: off until the backer opens one. While a session is open, pledges
 * are paid from it and a pledge that loses the race is resent without a second wallet prompt.
 */
export function PledgeSessionPanel({ signer, walletLockHash, canOpen, session, onChange, refreshKey, disabled }: PledgeSessionPanelProps) {
  const { toast } = useToast();
  const [expanded, setExpanded] = useState(false);
  const [maxPledge, setMaxPledge] = useState(String(MIN_PLEDGE_CKB));
  const [pledges, setPledges] = useState("2");
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState<bigint | null>(null);
  // This browser holds a session of another wallet's (connected earlier)
  const [otherWallet, setOtherWallet] = useState(false);
  const [reloads, setReloads] = useState(0);
  // Session funds this wallet has with no key in this browser, offered back with one sweep
  const [lost, setLost] = useState<{ amount: bigint; cells: number; sessions: number } | null>(null);
  // The backer asked to sweep and is reading what it ends before the wallet is asked
  const [confirming, setConfirming] = useState(false);
  // A sweep needs a plain cell at the wallet's main address: the least it must hold, if missing
  const [proofNeeded, setProofNeeded] = useState<bigint | null>(null);

  // The wallet connected now, for checking a session opened while the wallet prompt was up
  const walletLockHashRef = useRef(walletLockHash);
  useEffect(() => {
    walletLockHashRef.current = walletLockHash;
  }, [walletLockHash]);

  // The page pays pledges from `session` only while this panel shows (testnet, a wallet
  // connected): forget it when the panel goes away (devnet switched on, wallet disconnected)
  useEffect(() => () => onChange(null), [onChange]);
  // An Open still waiting on the wallet when the panel goes away must not hand the page its session
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A session opened earlier in this browser stays until it is closed, so show it, but only
  // to the wallet that opened it
  useEffect(() => {
    setOtherWallet(false);
    setLost(null);
    setConfirming(false);
    setProofNeeded(null);
    onChange(null);
    if (!walletLockHash) return;
    let cancelled = false;
    loadPledgeSession(walletLockHash)
      .then(async (stored) => {
        if (cancelled) return;
        setOtherWallet(stored.otherWallet);
        onChange(stored.session);
        if (stored.session) return;
        // No key here: look for funds the wallet can still sweep back without one
        const found = await lostPledgeSessionBalance(signer).catch((err) => {
          console.warn("Couldn't look for sessions without a key:", err);
          return null;
        });
        if (!cancelled && found && found.amount > BigInt(0)) setLost(found);
      })
      .catch((err) => console.error("Failed to load pledge session:", err));
    return () => {
      cancelled = true;
    };
  }, [walletLockHash, signer, onChange, reloads]);

  useEffect(() => {
    // A read for an earlier session (or before the last pledge) never shows over a newer one
    setLeft(null);
    if (!session) return;
    let cancelled = false;
    pledgeSessionBalance(session, signer.client)
      .then(({ balance }) => !cancelled && setLeft(balance))
      .catch(() => !cancelled && setLeft(null));
    return () => {
      cancelled = true;
    };
  }, [session, signer, refreshKey]);

  async function handleOpen() {
    const max = parseFloat(maxPledge);
    const count = parseInt(pledges);
    if (isNaN(max) || max < MIN_PLEDGE_CKB || isNaN(count) || count < 1) {
      toast("error", `Pledges of at least ${MIN_PLEDGE_CKB} CKB, at least one pledge`);
      return;
    }
    setBusy(true);
    try {
      const { session: opened, resumed } = await openPledgeSession(signer, ckbToShannons(max), count);
      // A session opens once: one this browser already held (another tab) is shown instead
      if (resumed) toast("info", "This browser already has your pledge session open. Nothing was signed.");
      else toast("success", "Pledge session opened");
      // The panel went away while the wallet asked (devnet switched on, wallet disconnected):
      // the session is saved and shows when the panel does again
      if (!mountedRef.current) return;
      // The wallet was switched while it asked: show the session only to the one that opened it
      if (ccc.Script.from(opened.onchain!.ownerLock).hash() === walletLockHashRef.current) onChange(opened);
      else setReloads((n) => n + 1);
    } catch (err) {
      console.error("Failed to open pledge session:", err);
      if (isWalletCancel(err)) toast("warning", "Transaction was cancelled");
      else toast("error", sessionErrorMessage(err, "Failed to open pledge session"));
      // A funding whose outcome is unknown keeps its key: show that session, so Close can settle it
      setReloads((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  async function handleRecover() {
    setBusy(true);
    let minProof: bigint | null = null;
    try {
      // Without a plain cell at the wallet's main address the kit refuses the sweep before
      // any prompt; checking first lets the panel say how much to send there
      const proof = await sweepProofCell(signer);
      minProof = proof.minCapacity;
      setProofNeeded(proof.ready ? null : proof.minCapacity);
      if (!proof.ready) return;
      const result = await recoverPledgeSessions(signer);
      // A sweep the node didn't confirm may still commit: keep its hash where it can be looked up
      const unknown = result.unknown?.map((e) => e.txHash) ?? [];
      if (unknown.length > 0) console.warn("Sweeps that may still commit:", unknown);
      if (result.error) console.error("Sweeping stopped after some sweeps were sent:", result.error);
      if (result.failed > 0) {
        // Refused sweeps leave their funds where they were: keep the offer, so it can be retried
        const swept = result.recovered > BigInt(0) ? `${formatCost(result.recovered)} CKB is on its way back to your wallet, but ` : "";
        // `error` comes only after a sweep was sent, or may have been. "no-owner-cell" then
        // means those sweeps hold the plain cell (the kit never reuses one): once they commit,
        // their change is the next, so waiting works and sending CKB isn't needed.
        let why = "";
        if (isNoOwnerCell(result.error)) {
          why = " The sweeps already sent are using your wallet's plain cell: wait a minute or two for them to commit, then sweep again.";
        } else if (result.error) {
          why = ` ${sessionErrorMessage(result.error, "Sweeping stopped.")}`;
        } else if (unknown.length === 0) {
          why = " Their funds are still there; try again in a minute.";
        }
        const pending =
          unknown.length > 0
            ? ` The node didn't confirm ${unknown.length} sweep(s) (${unknown.map((h) => formatHash(h)).join(", ")}); they may still go through, so check before sweeping again.`
            : "";
        toast("warning", `${swept}${result.failed} session(s) couldn't be swept.${why}${pending}`);
        // Look again rather than subtract from the amounts read at load, which may be stale
        // (the swept cells are now known to be spent, so only what is still left shows)
        setReloads((n) => n + 1);
      } else {
        toast(
          result.cells === 0 ? "info" : "success",
          result.cells === 0 ? "Nothing left to sweep" : `${formatCost(result.recovered)} CKB is on its way back to your wallet`
        );
        // Look again: the swept cells are now known to be spent, so only what is still left shows
        setReloads((n) => n + 1);
      }
    } catch (err) {
      console.error("Failed to sweep pledge sessions:", err);
      if (isWalletCancel(err)) toast("warning", "Sweep was cancelled");
      // The plain cell was spent between the check and the sweep: the kit refused before any
      // prompt, so show the same note as a failed check
      else if (isNoOwnerCell(err) && minProof !== null) setProofNeeded(minProof);
      else toast("error", sessionErrorMessage(err, "Failed to sweep the session back"));
    } finally {
      setBusy(false);
    }
  }

  async function handleClose() {
    if (!session) return;
    setBusy(true);
    try {
      const result = await closePledgeSession(signer, session);
      // The key was forgotten: the session is gone from this browser
      if (closeForgetsKey(result)) {
        onChange(null);
        setExpanded(false);
        toast(
          "success",
          result.nothingFound
            ? "Pledge session closed. Nothing was left in it."
            : "Pledge session closed. What was left is on its way back to your wallet"
        );
        // Look for session funds without a key again, now that this session no longer hides them
        setReloads((n) => n + 1);
      } else if (result.keyError !== undefined) {
        const swept = result.sweepTx ? "Swept to your wallet, but the fee cell" : "The session's fee cell";
        toast("warning", `${swept} didn't come back: ${result.keyError}. Close again.`);
      } else {
        // Swept, but no fee cell found yet (one a pledge just made may not be indexed): the key stays
        toast(
          "info",
          "What was left is on its way back to your wallet. The session's fee cell wasn't found yet; close again in a minute to finish."
        );
      }
    } catch (err) {
      console.error("Failed to close pledge session:", err);
      if (isWalletCancel(err)) toast("warning", "Transaction was cancelled");
      else toast("error", sessionErrorMessage(err, "Failed to close pledge session"));
    } finally {
      setBusy(false);
    }
  }

  if (session) {
    const expired = session.policy.expiresAt.getTime() <= Date.now();
    return (
      <div className="mt-4 rounded-lg border border-line p-4 text-sm">
        <h3 className="font-medium mb-1">Pledge session</h3>
        <div className="space-y-1 text-xs text-ink-2 mb-3">
          <div className="flex justify-between gap-2">
            <span>Per pledge, up to</span>
            <span className="font-medium whitespace-nowrap">{formatCost(maxPledgeOf(session))} CKB</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Left in the session</span>
            <span className="font-medium whitespace-nowrap">{left === null ? "…" : `${formatCost(left)} CKB`}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>{expired ? "Expired" : "Expires"}</span>
            <span className="font-medium whitespace-nowrap">
              {session.policy.expiresAt.toLocaleTimeString(undefined, { timeStyle: "short" })}
            </span>
          </div>
          <p className="pt-1 leading-snug">
            {expired
              ? "Pledges go through your wallet again. Close the session to get what is left back."
              : "Pledges up to this size are signed in this browser, with no wallet prompt."}{" "}
            Until it is closed, a key taken from this browser could spend what is left, up to{" "}
            {formatCost(session.policy.scope.maxPerTx)} CKB per transaction, to anyone. It can&apos;t
            touch your wallet, your pledges or your receipts.
          </p>
        </div>
        <button
          type="button"
          onClick={handleClose}
          disabled={busy || disabled}
          className="w-full px-4 py-2 font-medium rounded-lg border border-line hover:bg-surface-2 disabled:opacity-50 min-h-[44px]"
        >
          {busy ? "Closing..." : "Close session and refund to wallet"}
        </button>
      </div>
    );
  }

  if (lost !== null) {
    const sessions = lost.sessions === 1 ? "1 session" : `${lost.sessions} sessions`;
    return (
      <div className="mt-4 rounded-lg border border-line p-4 text-sm space-y-3">
        <h3 className="font-medium">Session funds not in this browser</h3>
        <p className="text-xs text-ink-2 leading-snug">
          Sweeping ends every session this wallet still has open on testnet, in this app or another
          app using ckb-session-kit, in this browser or another one: {sessions} ({lost.cells}{" "}
          {lost.cells === 1 ? "cell" : "cells"}, {formatCost(lost.amount)} CKB). If you still use one
          elsewhere, close it there instead.
        </p>
        <p className="text-xs text-ink-2 leading-snug">
          A session whose key isn&apos;t in this browser (site data cleared, or a private window
          closed) can only come back this way. It takes one wallet prompt, or one per session if
          that is refused. Each session&apos;s fee cell (about {formatCost(PLEDGE_SESSION_FEE_CELL)}{" "}
          CKB) needs its key and stays.
        </p>
        {proofNeeded !== null && (
          <p className="text-xs text-amber-700 dark:text-amber-300 leading-snug">
            The sweep needs one plain CKB cell at your wallet&apos;s main address to prove it is yours,
            and there is none. Send that address at least {formatCost(proofNeeded)} CKB (from another
            wallet or an exchange), wait for it to arrive, then sweep. Nothing was signed.
          </p>
        )}
        {confirming ? (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleRecover}
              disabled={busy || disabled}
              className="flex-1 px-4 py-2 font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 min-h-[44px]"
            >
              {busy ? "Sweeping..." : `End ${sessions} and sweep`}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={busy}
              className="px-4 py-2 font-medium rounded-lg border border-line hover:bg-surface-2 min-h-[44px]"
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setConfirming(true)}
              disabled={busy || disabled}
              className="flex-1 px-4 py-2 font-medium rounded-lg border border-line hover:bg-surface-2 disabled:opacity-50 min-h-[44px]"
            >
              Sweep back to wallet...
            </button>
            <button
              type="button"
              onClick={() => setLost(null)}
              disabled={busy}
              className="px-4 py-2 font-medium rounded-lg border border-line hover:bg-surface-2 min-h-[44px]"
            >
              Not now
            </button>
          </div>
        )}
      </div>
    );
  }

  if (otherWallet) {
    return (
      <p className="mt-4 text-xs text-ink-3 leading-snug">
        This browser holds a pledge session opened by another wallet. Connect that wallet to see or
        close it.
      </p>
    );
  }

  if (!canOpen) return null;

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="mt-4 text-xs text-ink-3 hover:text-zinc-700 dark:hover:text-zinc-300"
      >
        Skip the wallet prompt when a pledge has to be resent (optional)
      </button>
    );
  }

  const max = parseFloat(maxPledge);
  const count = parseInt(pledges);
  const budget = !isNaN(max) && !isNaN(count) && count > 0 ? pledgeSessionBudget(ckbToShannons(max), count) : null;
  return (
    <div className="mt-4 rounded-lg border border-line p-4 text-sm space-y-3">
      <h3 className="font-medium">Pledge session (optional)</h3>
      <p className="text-xs text-ink-2 leading-snug">
        When two pledges land at once, yours is rebuilt and your wallet asks again. With a session,
        your wallet signs once to set a small budget aside, and pledges from it are signed in this
        browser. Your pledges and receipts stay in your wallet&apos;s name. Closing it is a second
        wallet prompt and returns whatever is left.
      </p>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-xs text-ink-2">
          Largest pledge (CKB)
          <input
            type="number"
            value={maxPledge}
            onChange={(e) => setMaxPledge(e.target.value)}
            min={MIN_PLEDGE_CKB}
            step="1"
            className="mt-1 w-full px-2 py-1.5 text-base sm:text-xs border border-line rounded-lg bg-surface-2"
            disabled={busy}
          />
        </label>
        <label className="text-xs text-ink-2">
          Pledges
          <input
            type="number"
            value={pledges}
            onChange={(e) => setPledges(e.target.value)}
            min={1}
            step="1"
            className="mt-1 w-full px-2 py-1.5 text-base sm:text-xs border border-line rounded-lg bg-surface-2"
            disabled={busy}
          />
        </label>
      </div>
      <p className="text-xs text-ink-2 leading-snug">
        {budget !== null && `Sets ${formatCost(budget)} CKB aside (each pledge also carries ${formatCost(PLEDGE_SESSION_OVERHEAD)} CKB of deposits), plus about ${formatCost(PLEDGE_SESSION_FEE_CELL)} CKB for fees. `}
        It lasts {PLEDGE_SESSION_HOURS} hour in this browser, but only Close ends it on chain. There
        is no rate limit: until you close it, a key taken from this browser could spend all of it.
        The key lives only in this browser, so keep its site data and don&apos;t use a private
        window: closing one loses the key and its fee cell, and the rest has to be swept back here
        with your wallet.
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={handleOpen}
          disabled={busy || disabled}
          className="flex-1 px-4 py-2 font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 min-h-[44px]"
        >
          {busy ? "Opening..." : "Open session"}
        </button>
        <button
          type="button"
          onClick={() => setExpanded(false)}
          disabled={busy}
          className="px-4 py-2 font-medium rounded-lg border border-line hover:bg-surface-2 min-h-[44px]"
        >
          Not now
        </button>
      </div>
    </div>
  );
}
