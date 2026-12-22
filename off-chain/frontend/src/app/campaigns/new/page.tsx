"use client";

import { useState, useEffect, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ccc } from "@ckb-ccc/connector-react";
import { ckbToShannons, datetimeToBlockNumber, formatCost, toDatetimeLocal } from "@/lib/utils";
import { CONTRACTS, GRACE_DAYS, MIN_DEADLINE_HOURS } from "@/lib/constants";
import { u64ToHexLE, serializeMetadataHex, campaignCellCapacity, campaignDataSize, campaignTypeArgs } from "@/lib/serialization";
import { useDevnet } from "@/components/DevnetContext";
import { useToast } from "@/components/Toast";
import { fetchBlockNumber, fetchCampaign } from "@/lib/api";
import { IndexerPhase } from "@/lib/types";
import { CAMPAIGN_CATEGORIES } from "@/lib/categories";
import { Select } from "@/components/Select";
import { useIndexerReady, IndexerWaitNotice } from "@/components/IndexerStatus";
import {
  listControlledVellumDids,
  transactionUsesLockInput,
  vellumDidLabel,
  type ControlledVellumDid,
} from "@/lib/vellum";

/** The browser's time zone; null during the server render, which cannot know it */
function useTimeZone(): string | null {
  return useSyncExternalStore(
    () => () => {},
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    () => null
  );
}

const CATEGORY_OPTIONS = CAMPAIGN_CATEGORIES.map((c) => ({ value: c.slug, label: c.label }));

const MIN_DEADLINE_LABEL = `${MIN_DEADLINE_HOURS} hour${MIN_DEADLINE_HOURS !== 1 ? "s" : ""}`;

export default function CreateCampaignPage() {
  const router = useRouter();
  const { open } = ccc.useCcc();
  const walletSigner = ccc.useSigner();
  const { isDevnet, devnetSigner, network } = useDevnet();
  const { toast } = useToast();

  const signer = isDevnet ? devnetSigner : walletSigner;

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [fundingGoal, setFundingGoal] = useState("");
  const [deadlineDateTime, setDeadlineDateTime] = useState("");
  const [creatorDid, setCreatorDid] = useState("");
  const [controlledDids, setControlledDids] = useState<ControlledVellumDid[]>([]);
  const [didsLoading, setDidsLoading] = useState(false);
  const [didsError, setDidsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [currentBlock, setCurrentBlock] = useState<bigint | null>(null);
  const timeZone = useTimeZone();
  // Set when the picker gains focus, so it is never stale and never differs between server and client
  const [minDeadline, setMinDeadline] = useState<string | undefined>(undefined);

  // Field-level validation errors
  const [titleError, setTitleError] = useState<string | null>(null);
  const [categoryError, setCategoryError] = useState<string | null>(null);
  const [goalError, setGoalError] = useState<string | null>(null);
  const [deadlineError, setDeadlineError] = useState<string | null>(null);

  const { phase: indexerPhase, elapsedSeconds, retry: retryIndexer } = useIndexerReady();
  const indexerUp = indexerPhase === IndexerPhase.Ready || indexerPhase === IndexerPhase.Syncing;

  // Fetch current block once the indexer answers (the tip comes from the node, so a sync in progress is fine)
  useEffect(() => {
    if (!indexerUp) return;
    fetchBlockNumber()
      .then(setCurrentBlock)
      .catch(() => {});
  }, [indexerUp]);

  useEffect(() => {
    let cancelled = false;
    setCreatorDid("");
    setControlledDids([]);
    setDidsError(null);
    setDidsLoading(false);
    if (!signer || network !== "testnet") return;

    setDidsLoading(true);
    async function loadControlledDids() {
      try {
        const address = await signer!.getRecommendedAddress();
        const addressObject = await ccc.Address.fromString(address, signer!.client);
        const identities = await listControlledVellumDids(signer!.client, addressObject.script);
        if (!cancelled) setControlledDids(identities);
      } catch (error) {
        if (!cancelled) {
          setDidsError(error instanceof Error ? error.message : "Unable to load identities");
        }
      } finally {
        if (!cancelled) setDidsLoading(false);
      }
    }
    void loadControlledDids();
    return () => {
      cancelled = true;
    };
  }, [network, signer]);

  function validateCategory(): boolean {
    if (!CAMPAIGN_CATEGORIES.some((c) => c.slug === category)) {
      setCategoryError("Choose a category");
      return false;
    }
    setCategoryError(null);
    return true;
  }

  function validateTitle(): boolean {
    if (!title.trim()) {
      setTitleError("Title is required");
      return false;
    }
    setTitleError(null);
    return true;
  }

  function validateGoal(): boolean {
    const goal = parseFloat(fundingGoal);
    if (isNaN(goal) || goal <= 0) {
      setGoalError("Please enter a valid funding goal");
      return false;
    }
    if (goal < 100) {
      setGoalError("Funding goal must be at least 100 CKB");
      return false;
    }
    setGoalError(null);
    return true;
  }

  function validateDeadline(): boolean {
    if (!deadlineDateTime.trim()) {
      setDeadlineError("Please select a deadline date and time");
      return false;
    }
    if (currentBlock === null) {
      setDeadlineError("Unable to read the current block. Please refresh.");
      return false;
    }

    // datetime-local values carry no offset, so this parses them as the user's local time
    const targetDate = new Date(deadlineDateTime);
    if (isNaN(targetDate.getTime())) {
      setDeadlineError("Invalid date/time format");
      return false;
    }

    const minDateTime = new Date(Date.now() + MIN_DEADLINE_HOURS * 3600 * 1000);
    if (targetDate < minDateTime) {
      setDeadlineError(`Deadline must be at least ${MIN_DEADLINE_LABEL} from now`);
      return false;
    }

    setDeadlineError(null);
    return true;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    if (!signer) {
      toast("warning", "Please connect your wallet first");
      return;
    }

    // Validate all fields
    const titleValid = validateTitle();
    const categoryValid = validateCategory();
    const goalValid = validateGoal();
    const deadlineValid = validateDeadline();
    if (!titleValid || !categoryValid || !goalValid || !deadlineValid) return;

    const goal = parseFloat(fundingGoal);
    const deadline = datetimeToBlockNumber(deadlineDateTime, currentBlock!);

    setLoading(true);

    try {
      const address = await signer.getRecommendedAddress();
      const client = signer.client;
      const addressObj = await ccc.Address.fromString(address, client);
      const creatorLockHash = addressObj.script.hash();

      if (creatorDid) {
        const currentDids = await listControlledVellumDids(client, addressObj.script);
        if (!currentDids.some((identity) => identity.did === creatorDid)) {
          throw new Error("The selected Vellum identity is no longer controlled by this wallet");
        }
      }

      const fundingGoalShannons = ckbToShannons(goal);
      const deadlineBlock = BigInt(deadline);

      const creatorHash = creatorLockHash.startsWith("0x")
        ? creatorLockHash.slice(2)
        : creatorLockHash;

      let campaignHex =
        creatorHash +
        u64ToHexLE(fundingGoalShannons) +
        u64ToHexLE(deadlineBlock) +
        u64ToHexLE(BigInt(0)) +
        "00" +
        "00".repeat(8);

      // Title is required, so the metadata is always there; the category byte follows the description
      const categoryCode = CAMPAIGN_CATEGORIES.find((c) => c.slug === category)!.code;
      campaignHex += serializeMetadataHex(
        title.trim(),
        description.trim(),
        categoryCode,
        creatorDid || undefined,
      );

      const campaignData = "0x" + campaignHex;

      const capacity = campaignCellCapacity(campaignHex.length / 2);

      // Use campaign-lock script with deadline block as args (8 bytes LE)
      const campaignLockArgs = "0x" + u64ToHexLE(deadlineBlock);

      const tx = ccc.Transaction.from({
        outputs: [
          {
            capacity,
            lock: {
              codeHash: CONTRACTS.campaignLock.codeHash,
              hashType: CONTRACTS.campaignLock.hashType,
              args: campaignLockArgs,
            },
            type: {
              codeHash: CONTRACTS.campaign.codeHash,
              hashType: CONTRACTS.campaign.hashType,
              // Placeholder — replaced below once the TypeID can be computed from the inputs
              args: "0x" + "00".repeat(64),
            },
          },
        ],
        outputsData: [campaignData],
        cellDeps: [
          ...(CONTRACTS.campaign.txHash
            ? [
                {
                  outPoint: {
                    txHash: CONTRACTS.campaign.txHash,
                    index: CONTRACTS.campaign.index,
                  },
                  depType: "code" as const,
                },
              ]
            : []),
        ],
      });

      await tx.completeInputsByCapacity(signer);
      await tx.completeFeeBy(signer, 1000);

      if (creatorDid && !(await transactionUsesLockInput(client, tx, addressObj.script))) {
        throw new Error(
          "The selected Vellum identity controller must authorize a campaign creation input",
        );
      }

      // Compute TypeID args: blake2b(molecule_serialized_first_input || output_index_u64_le)
      const firstInput = ccc.CellInput.from(tx.inputs[0]);
      const hasher = new ccc.HasherCkb();
      hasher.update(firstInput.toBytes());
      hasher.update(ccc.numLeToBytes(0, 8));
      // v1.2: the pledge-lock code hash rides along in args so the campaign type script can
      // recognise the pledge cells it accumulates.
      const typeArgs = campaignTypeArgs(hasher.digest(), CONTRACTS.pledgeLock.codeHash);
      tx.outputs[0].type!.args = ccc.hexFrom(typeArgs);

      const hash = await signer.sendTransaction(tx);
      toast("success", "Campaign created!");

      // Poll indexer until the new campaign appears, then redirect
      const newCampaignId = hash + "_0";
      const maxAttempts = 20;
      for (let i = 0; i < maxAttempts; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const found = await fetchCampaign(newCampaignId);
          if (found) {
            router.push(`/campaigns/${encodeURIComponent(newCampaignId)}`);
            return;
          }
        } catch {
          // keep polling
        }
      }
      // Timeout — redirect to home
      router.push("/app");
    } catch (err) {
      console.error("Failed to create campaign:", err);
      const msg = err instanceof Error ? err.message : "Failed to create campaign";
      if (msg.includes("rejected") || msg.includes("disconnected")) {
        toast("warning", "Transaction was cancelled");
      } else {
        toast("error", msg);
      }
    } finally {
      setLoading(false);
    }
  }

  const titleLen = new TextEncoder().encode(title).length;
  const descLen = new TextEncoder().encode(description).length;

  // What the wallet will set aside for the campaign cell; every category takes one byte
  const deposit = campaignCellCapacity(
    campaignDataSize(title.trim(), description.trim(), CAMPAIGN_CATEGORIES[0].code, creatorDid || undefined)
  );

  return (
    <div className="max-w-lg mx-auto px-2 sm:px-0">
      <h1 className="text-3xl font-bold mb-2">Create Campaign</h1>
      <p className="text-ink-2 mb-8">
        First time? Read the{" "}
        <Link href="/guide" className="text-blue-600 hover:underline">
          creator guide
        </Link>
        . Nothing here can be edited after you publish.
      </p>

      {!indexerUp && (
        <IndexerWaitNotice phase={indexerPhase} elapsedSeconds={elapsedSeconds} onRetry={retryIndexer} />
      )}

      {!signer && (
        <div className="bg-yellow-50 dark:bg-yellow-950 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4 mb-6">
          <p className="text-yellow-800 dark:text-yellow-200 mb-3">
            Connect your wallet to create a campaign
          </p>
          <button
            onClick={open}
            className="px-4 py-2 font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 min-h-[44px]"
          >
            Connect Wallet
          </button>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        <div>
          <label
            htmlFor="title"
            className="block text-sm font-medium mb-2"
          >
            Title <span className="text-red-500">*</span>
          </label>
          <input
            type="text"
            id="title"
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              if (titleError) setTitleError(null);
            }}
            onBlur={validateTitle}
            placeholder="My Awesome Project"
            maxLength={200}
            className={`w-full px-4 py-2 border rounded-lg bg-surface-2 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
              titleError
                ? "border-red-400 dark:border-red-600"
                : "border-line"
            }`}
            disabled={loading}
          />
          <div className="flex justify-between mt-1">
            {titleError ? (
              <p className="text-sm text-red-600 dark:text-red-400">{titleError}</p>
            ) : (
              <p className="text-sm text-ink-3">Give your campaign a memorable name</p>
            )}
            <span
              className={`text-xs ${
                titleLen > 180
                  ? "text-orange-500"
                  : "text-zinc-400"
              }`}
            >
              {titleLen}/200
            </span>
          </div>
        </div>

        <div>
          <label
            htmlFor="description"
            className="block text-sm font-medium mb-2"
          >
            Description
          </label>
          <textarea
            id="description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Describe your project and what you plan to achieve..."
            maxLength={2000}
            rows={4}
            className="w-full px-4 py-2 border border-line rounded-lg bg-surface-2 focus:outline-none focus:ring-2 focus:ring-blue-500 resize-vertical"
            disabled={loading}
          />
          <div className="flex justify-between mt-1">
            <p className="text-sm text-ink-3">Tell backers about your project (stored on-chain)</p>
            <span
              className={`text-xs ${
                descLen > 1800
                  ? "text-orange-500"
                  : "text-zinc-400"
              }`}
            >
              {descLen}/2000
            </span>
          </div>
        </div>

        <div>
          <label htmlFor="category" className="block text-sm font-medium mb-2">
            Category <span className="text-red-500">*</span>
          </label>
          <Select
            id="category"
            value={category}
            onChange={(v) => {
              setCategory(v);
              if (categoryError) setCategoryError(null);
            }}
            onBlur={validateCategory}
            options={CATEGORY_OPTIONS}
            placeholder="Choose a category"
            disabled={loading}
            invalid={categoryError !== null}
          />
          <div className="mt-1">
            {categoryError ? (
              <p className="text-sm text-red-600 dark:text-red-400">{categoryError}</p>
            ) : (
              <p className="text-sm text-ink-3">Helps backers find your campaign (stored on-chain)</p>
            )}
          </div>
        </div>

        <div>
          <label htmlFor="creatorDid" className="block text-sm font-medium mb-2">
            Vellum identity <span className="text-ink-3">(optional)</span>
          </label>
          <Select
            id="creatorDid"
            value={creatorDid}
            onChange={setCreatorDid}
            options={[
              { value: "", label: "No Vellum identity" },
              ...controlledDids.map((identity) => ({
                value: identity.did,
                label: vellumDidLabel(identity),
              })),
            ]}
            disabled={loading || didsLoading || !signer || network !== "testnet"}
            placeholder={didsLoading ? "Loading identities..." : "No Vellum identity"}
          />
          <div className="mt-1 text-sm text-ink-3">
            {network !== "testnet" ? (
              <p>Vellum identities are available when CrowdCell is running on CKB Testnet.</p>
            ) : !signer ? (
              <p>Connect a wallet to choose a Vellum identity.</p>
            ) : didsLoading ? (
              <p>Loading Vellum identities...</p>
            ) : didsError ? (
              <p>Vellum identities are unavailable. You can create the campaign without one.</p>
            ) : controlledDids.length === 0 ? (
              <p>
                No controlled identity found.{" "}
                <a
                  href="https://dashboard.usevellum.xyz/claim"
                  target="_blank"
                  rel="noreferrer"
                  className="text-blue-600 hover:underline"
                >
                  Create a Vellum DID
                </a>
              </p>
            ) : creatorDid ? (
              <p>The selected identity is committed to this campaign on-chain.</p>
            ) : (
              <p>Choose an identity to attach it to the campaign.</p>
            )}
          </div>
        </div>

        <div>
          <label
            htmlFor="fundingGoal"
            className="block text-sm font-medium mb-2"
          >
            Funding Goal (CKB)
          </label>
          <input
            type="number"
            id="fundingGoal"
            value={fundingGoal}
            onChange={(e) => {
              setFundingGoal(e.target.value);
              if (goalError) setGoalError(null);
            }}
            onBlur={validateGoal}
            placeholder="e.g. 1000"
            min="100"
            step="1"
            className={`w-full px-4 py-2 border rounded-lg bg-surface-2 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
              goalError
                ? "border-red-400 dark:border-red-600"
                : "border-line"
            }`}
            disabled={loading}
          />
          <div className="mt-1">
            {goalError ? (
              <p className="text-sm text-red-600 dark:text-red-400">{goalError}</p>
            ) : (
              <p className="text-sm text-ink-3">
                Minimum 100 CKB, the same as the smallest pledge
              </p>
            )}
          </div>
        </div>

        <div>
          <label htmlFor="deadlineDateTime" className="block text-sm font-medium mb-2">
            Campaign Deadline <span className="text-red-500">*</span>
          </label>
          <input
            type="datetime-local"
            id="deadlineDateTime"
            value={deadlineDateTime}
            min={minDeadline}
            onFocus={() => setMinDeadline(toDatetimeLocal(new Date(Date.now() + MIN_DEADLINE_HOURS * 3600 * 1000)))}
            onChange={(e) => {
              setDeadlineDateTime(e.target.value);
              if (deadlineError) setDeadlineError(null);
            }}
            onBlur={validateDeadline}
            className={`w-full px-4 py-2 border rounded-lg bg-surface-2 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
              deadlineError
                ? "border-red-400 dark:border-red-600"
                : "border-line"
            }`}
            disabled={loading}
          />
          <div className="mt-1">
            {deadlineError ? (
              <p className="text-sm text-red-600 dark:text-red-400">{deadlineError}</p>
            ) : (
              <div className="text-sm text-ink-3 space-y-1">
                <p>
                  When the campaign ends, in your local time{timeZone ? ` (${timeZone})` : ""}.
                  At least {MIN_DEADLINE_LABEL} from now.
                </p>
                {currentBlock !== null && deadlineDateTime && (
                  <p className="text-xs text-zinc-400">
                    Current block: #{currentBlock.toLocaleString()}.
                    Estimated deadline block: #{datetimeToBlockNumber(deadlineDateTime, currentBlock).toLocaleString()}.
                  </p>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="p-3 bg-surface-2 rounded-lg border border-line text-xs text-ink-2">
          <div className="flex justify-between gap-2 font-semibold text-ink">
            <span>Deposit (refunded)</span>
            <span className="whitespace-nowrap">{formatCost(deposit)} CKB</span>
          </div>
          <p className="mt-1 leading-snug">
            Pays for the campaign&apos;s space on-chain, so longer text costs more. You can take it back about{" "}
            {GRACE_DAYS} days after the deadline, once every pledge is settled.
          </p>
        </div>

        <button
          type="submit"
          disabled={!signer || loading}
          className="w-full px-4 py-3 font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed min-h-[44px]"
        >
          {loading ? "Creating..." : "Create Campaign"}
        </button>
      </form>
    </div>
  );
}

