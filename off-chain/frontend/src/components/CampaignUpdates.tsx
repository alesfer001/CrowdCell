"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ccc } from "@ckb-ccc/connector-react";
import type { Campaign } from "@/lib/types";
import { fetchCampaignUpdates } from "@/lib/api";
import { isInputAlreadySpentError, isNetworkError, isWalletCancel } from "@/lib/campaignActions";
import {
  type CampaignUpdate,
  MAX_UPDATE_BYTES,
  sendCampaignUpdate,
  sendDeleteUpdate,
  updateDeposit,
  updateTextBytes,
} from "@/lib/campaignUpdates";
import { EXPLORER_URL } from "@/lib/constants";
import { blockToRelativeTime, formatCost, getExplorerTxUrl, shannonsToCKB } from "@/lib/utils";
import { useToast } from "./Toast";

/** How often, and how many times, to reload after sending until the indexer shows the change */
const REFRESH_INTERVAL_MS = 5000;
const REFRESH_ATTEMPTS = 24;

interface CampaignUpdatesProps {
  campaign: Campaign;
  currentBlock: bigint | null;
  signer: ccc.Signer | null | undefined;
  /** The connected wallet created this campaign, so it can publish and delete */
  isCreator: boolean;
}

/** What is in flight, and whether it waits for the wallet or, once sent, for the indexer to show it */
type Busy = ({ kind: "publish" } | { kind: "delete"; txHash: string }) & { phase: "wallet" | "indexing" };

/**
 * The creator's updates on a campaign, with the form to publish one when the creator is connected.
 * Renders nothing for visitors while there are none.
 */
export function CampaignUpdates({ campaign, currentBlock, signer, isCreator }: CampaignUpdatesProps) {
  const { toast } = useToast();
  const [updates, setUpdates] = useState<CampaignUpdate[]>([]);
  const [failed, setFailed] = useState(false);
  const [partial, setPartial] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<Busy | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const mounted = useRef(true);

  // The creation tx hash stays the same when a pledge moves the campaign cell
  const id = campaign.originalTxHash ? `${campaign.originalTxHash}_0` : campaign.campaignId;
  const typeId = campaign.campaignTypeId;
  const creatorLock = campaign.creatorLockScript;

  const load = useCallback(async (): Promise<CampaignUpdate[] | null> => {
    try {
      const { updates: list, partial: incomplete } = await fetchCampaignUpdates(id);
      if (mounted.current) {
        setUpdates(list);
        setPartial(incomplete);
        setFailed(false);
      }
      return list;
    } catch {
      if (mounted.current) setFailed(true);
      return null;
    }
  }, [id]);

  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  async function run(action: Busy, send: () => Promise<string>, done: (list: CampaignUpdate[], hash: string) => boolean) {
    setBusy(action);
    try {
      const hash = await send();
      if (mounted.current) {
        if (action.kind === "publish") setText("");
        setBusy({ ...action, phase: "indexing" });
      }
      toast("success", action.kind === "publish" ? "Update sent. It shows here in about a minute." : "Deleting the update. Its CKB is on its way back to you.");
      for (let i = 0; i < REFRESH_ATTEMPTS && mounted.current; i++) {
        await new Promise((r) => setTimeout(r, REFRESH_INTERVAL_MS));
        const list = await load();
        if (list && done(list, hash)) return;
      }
      if (mounted.current) toast("info", "Sent, but not showing yet. Reload the page in a few minutes.");
    } catch (err) {
      console.error(`Failed to ${action.kind} update:`, err);
      if (isWalletCancel(err)) toast("warning", "Transaction was cancelled");
      else if (isNetworkError(err)) toast("error", "Couldn't reach the CKB network. Check your connection and try again.");
      else if (isInputAlreadySpentError(err)) toast("info", "Your wallet's last transaction is still settling. Try again in a minute.");
      else toast("error", err instanceof Error ? err.message : `Failed to ${action.kind} the update`);
    } finally {
      if (mounted.current) {
        setBusy(null);
        setConfirming(null);
      }
    }
  }

  function handlePublish(e: React.FormEvent) {
    e.preventDefault();
    if (!signer || !typeId) return;
    run(
      { kind: "publish", phase: "wallet" },
      () => sendCampaignUpdate(signer, typeId, text),
      (list, hash) => list.some((u) => u.txHash.toLowerCase() === hash.toLowerCase())
    );
  }

  function handleDelete(update: CampaignUpdate) {
    if (!signer) return;
    run(
      { kind: "delete", txHash: update.txHash, phase: "wallet" },
      () => sendDeleteUpdate(signer, update),
      (list) => !list.some((u) => u.txHash === update.txHash && u.index === update.index)
    );
  }

  const canPublish = isCreator && !!signer && !!typeId && !!creatorLock;
  if (!canPublish && updates.length === 0 && !partial) return null;

  const bytes = updateTextBytes(text);
  const tooLong = bytes > MAX_UPDATE_BYTES;

  return (
    <div className="border border-line rounded-lg p-6">
      <h2 className="text-lg font-semibold mb-4">Updates from the creator</h2>

      {canPublish && (
        <form onSubmit={handlePublish} className="mb-6">
          <label htmlFor="updateText" className="block text-sm font-medium mb-2">
            Post an update
          </label>
          <textarea
            id="updateText"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            placeholder="What changed since the last one?"
            className="w-full px-4 py-2 border border-line rounded-lg bg-surface-2 focus:outline-none focus:ring-2 focus:ring-blue-500 resize-vertical"
            disabled={busy?.kind === "publish" && busy.phase === "wallet"}
          />
          <div className="flex justify-between gap-3 mt-1 text-xs text-ink-3">
            <p>
              {bytes > 0 && `Deposit: ${formatCost(updateDeposit(creatorLock as ccc.ScriptLike, typeId, text))} CKB. `}
              Published on-chain under your wallet. It can&apos;t be edited, but you can delete it and get the deposit
              back.
            </p>
            <span className={`whitespace-nowrap ${tooLong ? "text-red-600 dark:text-red-400" : ""}`}>
              {bytes}/{MAX_UPDATE_BYTES}
            </span>
          </div>
          <button
            type="submit"
            disabled={busy !== null || bytes === 0 || tooLong}
            className="mt-3 px-4 py-2 font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed min-h-[44px]"
          >
            {busy?.kind !== "publish" ? "Publish update" : busy.phase === "wallet" ? "Waiting for wallet…" : "Sent, updating…"}
          </button>
        </form>
      )}

      {failed && <p className="text-sm text-ink-3 mb-3">Couldn&apos;t load the latest updates.</p>}

      {partial && !failed && (
        <p className="text-sm text-ink-3 mb-3">Some updates are still being checked. Reload in a moment to see them.</p>
      )}

      {updates.length === 0 ? (
        !failed && !partial && <p className="text-sm text-ink-3">No updates yet.</p>
      ) : (
        <ul className="divide-y divide-line">
          {updates.map((update) => {
            const key = `${update.txHash}_${update.index}`;
            const deleting = busy?.kind === "delete" && busy.txHash === update.txHash;
            return (
              <li key={key} className="py-4 first:pt-0 last:pb-0">
                <p className="whitespace-pre-line break-words">{update.text}</p>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-xs text-ink-3">
                  <span>
                    {currentBlock !== null
                      ? blockToRelativeTime(update.createdAt, currentBlock)
                      : `Block #${update.createdAt}`}
                  </span>
                  {EXPLORER_URL && (
                    <a
                      href={getExplorerTxUrl(EXPLORER_URL, update.txHash)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="py-1 text-blue-600 hover:underline"
                    >
                      View on Explorer
                    </a>
                  )}
                  {canPublish &&
                    (confirming === key || deleting ? (
                      <>
                        <button
                          type="button"
                          onClick={() => handleDelete(update)}
                          disabled={busy !== null}
                          className="py-1 text-red-600 dark:text-red-400 hover:underline disabled:opacity-50"
                        >
                          {deleting ? (busy.phase === "wallet" ? "Waiting for wallet…" : "Sent, updating…") : `Delete and get ${shannonsToCKB(update.capacity)} CKB back`}
                        </button>
                        {!deleting && (
                          <button type="button" onClick={() => setConfirming(null)} className="py-1 hover:underline">
                            Keep
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirming(key)}
                        disabled={busy !== null}
                        className="py-1 hover:underline disabled:opacity-50"
                      >
                        Delete
                      </button>
                    ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
