import { ccc } from "@ckb-ccc/connector-react";
import {
  closeSession,
  createSession,
  findOwnedSessionCells,
  findSessionCells,
  indexedDbStore,
  isActive,
  keyLockOf,
  openSession,
  recoverSessions,
  ScopeError,
  SendOutcomeUnknownError,
  SessionBalanceError,
  SessionPolicyError,
  sendWithSession,
  sessionLockOf,
  SessionStoreConflict,
  TESTNET_DEPLOYMENT,
  type Session,
  type SessionWarning,
} from "ckb-session-kit";
import { CONTRACTS, PLEDGE_CELL_OVERHEAD, RECEIPT_CELL_CAPACITY } from "./constants";
import { shannonsToCKB } from "./utils";

/**
 * Optional pledge sessions (testnet only).
 *
 * The backer's wallet signs once to put a small budget under the ckb-session-kit session
 * lock. Pledges are then funded and signed in the browser with a session key, so a pledge
 * that loses the race for the campaign cell is rebuilt and sent again with no second wallet
 * prompt. The backer stays the wallet: backer_lock_hash and the receipt are the wallet's, so
 * refunds and receipt reclaims go there as before.
 *
 * The session has no recipient: the session lock lets a recipient-scoped session pay only
 * that recipient and the wallet, never a campaign, pledge or receipt cell. So a leaked key
 * can pay anyone, up to the per-pledge cap per transaction, until the session is closed.
 * Keep it small and short.
 */

export type PledgeSession = Session;

/**
 * What a pledge takes out of the session besides the pledged amount: the pledge cell's
 * storage and the receipt. Both come back to the backer later.
 */
export const PLEDGE_SESSION_OVERHEAD = PLEDGE_CELL_OVERHEAD + RECEIPT_CELL_CAPACITY;

/**
 * Smallest session cell (80-byte lock args). What a session keeps after a pledge is either
 * nothing or at least this, so the budget carries one on top of the pledges.
 */
// Not exported by the kit: 8 bytes of capacity + a 113-byte lock script (32 + 1 + 80 args)
export const SESSION_CELL_CAPACITY = BigInt(121) * BigInt(100000000);

/**
 * Roughly what opening a session also sets aside for fees, in a cell the session key spends.
 * It comes back on Close. This is openSession's default feeBudget for a JoyID or Omnilock
 * wallet: a cell under the wallet's lock (63 CKB) plus 1 CKB for fees. Shown as "about".
 */
export const PLEDGE_SESSION_FEE_CELL = BigInt(64) * BigInt(100000000);

/** How long a pledge session lasts in this browser. The chain only ends it on Close. */
export const PLEDGE_SESSION_HOURS = 1;

/** Same fee rate as a wallet pledge, and never raised on a retry (it could replace another backer's pledge) */
const PLEDGE_FEE_RATE = 2000;

// A key of our own, so this never clashes with another app's session on the same origin
const store = () => indexedDbStore(globalThis.indexedDB, "crowdcell-pledge-session");

/** The largest pledge the session can fund in one transaction */
export function maxPledgeOf(session: PledgeSession): bigint {
  return session.policy.scope.maxPerTx - PLEDGE_SESSION_OVERHEAD;
}

/** Budget for `pledges` pledges of up to `maxPledge` each, plus a session cell for what is left */
export function pledgeSessionBudget(maxPledge: bigint, pledges: number): bigint {
  return (maxPledge + PLEDGE_SESSION_OVERHEAD) * BigInt(pledges) + SESSION_CELL_CAPACITY;
}

/**
 * The session this browser holds for the wallet whose lock hash is `walletLockHash`, if any,
 * and whether it holds another wallet's instead (one session per browser, so that one has to
 * be closed from its own wallet first). Only funded sessions are ever saved.
 */
export async function loadPledgeSession(
  walletLockHash: string
): Promise<{ session: PledgeSession | null; otherWallet: boolean }> {
  const session = await store().load();
  if (!session?.onchain) return { session: null, otherWallet: false };
  if (ccc.Script.from(session.onchain.ownerLock).hash() !== walletLockHash) {
    return { session: null, otherWallet: true };
  }
  return { session, otherWallet: false };
}

/**
 * This wallet's session already held by this browser, to resume rather than open another.
 * A session opens once (ckb-session-kit 2.3.0 refuses a second opening, "session-already-open")
 * and the browser holds one, so a session saved here meanwhile (another tab) is the one to use.
 */
async function resumablePledgeSession(signer: ccc.Signer): Promise<PledgeSession | null> {
  const { script } = await signer.getRecommendedAddressObj();
  return (await loadPledgeSession(script.hash())).session;
}

/**
 * Open a session: one wallet signature funds it. The session key is saved before the
 * funding transaction is sent, so the funds never sit under a key that exists nowhere, and
 * forgotten again only if that transaction certainly isn't on its way (`fundingRefused`).
 *
 * If this browser already holds this wallet's session (opened in another tab), that one is
 * returned with `resumed`, and nothing is signed. The same happens if another tab saves one
 * while the wallet prompt is up: the store refuses the new key before its funding is sent.
 */
export async function openPledgeSession(
  signer: ccc.Signer,
  maxPledge: bigint,
  pledges: number
): Promise<{ session: PledgeSession; resumed: boolean }> {
  const held = await resumablePledgeSession(signer);
  if (held) return { session: held, resumed: true };
  const session = createSession({
    expiresAt: new Date(Date.now() + PLEDGE_SESSION_HOURS * 3600 * 1000),
    // No recipients: a pledge pays the campaign, pledge and receipt cells
    scope: { maxPerTx: maxPledge + PLEDGE_SESSION_OVERHEAD },
  });
  const saved: { session?: PledgeSession } = {};
  try {
    const { binding } = await openSession(signer, session, TESTNET_DEPLOYMENT, {
      budget: pledgeSessionBudget(maxPledge, pledges),
      onWarning: handleOpenWarning,
      beforeSend: async (binding) => {
        const funded = { ...session, onchain: binding };
        await store().save(funded);
        saved.session = funded;
      },
    });
    return { session: { ...session, onchain: binding }, resumed: false };
  } catch (err) {
    // Saved, then the node refused the funding: nothing is under the key, so forget it, or the
    // next Open hits the store's conflict. Otherwise the funding may have landed (a send that
    // timed out after one node took it, then a lookup another node answered), so the key
    // stays; the panel then shows the session and Close settles it.
    if (saved.session && (await fundingRefused(err, signer.client, saved.session.onchain?.openTx))) {
      await store()
        .clear(saved.session)
        .catch((clearErr) => console.warn("Couldn't forget the unfunded pledge session:", clearErr));
    }
    // Nothing was sent for the new key: the store refused it in beforeSend (another tab saved
    // a session first), or the kit found it already open. Resume this wallet's stored session.
    if (err instanceof SessionStoreConflict || (err instanceof SessionPolicyError && err.reason === "session-already-open")) {
      const stored = await resumablePledgeSession(signer).catch(() => null);
      if (stored) return { session: stored, resumed: true };
    }
    throw err;
  }
}

/** A node's refusal of a transaction: it is not in the pool and won't be (not a duplicate) */
const NODE_REFUSAL =
  /PoolIsFull|PoolRejected(?!DuplicatedTransaction)\w*|TransactionFailedToResolve|TransactionFailedToVerify|TransactionExpired/;

/** How long to wait before each second look at a funding the node said it didn't know */
const FUNDING_RECHECK_MS = [2500, 2500];

/**
 * Whether a failed funding certainly isn't on its way: the node refused it (a recognised
 * refusal), or a send that failed some other way is still unknown to the node after a short
 * wait. The kit throws the send's own error when its status lookup answered "unknown", which
 * a load-balanced RPC can answer for a transaction another of its nodes just took, so that
 * alone isn't trusted. Any lookup that fails or finds the transaction means it may land.
 */
export async function fundingRefused(err: unknown, client: ccc.Client, openTx: ccc.Hex | undefined): Promise<boolean> {
  if (err instanceof SendOutcomeUnknownError) return false;
  if (
    err instanceof ccc.ErrorClientVerification ||
    err instanceof ccc.ErrorClientResolveUnknown ||
    err instanceof ccc.ErrorClientRBFRejected ||
    err instanceof ccc.ErrorClientMaxFeeRateExceeded // CCC's own check: never sent
  ) {
    return true;
  }
  if (err instanceof ccc.ErrorClientDuplicatedTransaction) return false;
  if (NODE_REFUSAL.test(err instanceof Error ? err.message : String(err))) return true;
  if (!openTx) return false;
  for (const wait of FUNDING_RECHECK_MS) {
    await new Promise((r) => setTimeout(r, wait));
    let known: Awaited<ReturnType<ccc.Client["getTransaction"]>>;
    try {
      known = await client.getTransaction(openTx);
    } catch {
      return false;
    }
    if (known && known.status !== "unknown" && known.status !== "rejected") return false;
  }
  return true;
}

/**
 * Warnings openSession raises before the wallet is asked to sign:
 * - no-rate-limit: expected. Pledges must be able to follow each other, and the panel tells
 *   the backer what that means for a leaked key.
 * - owner-lock-build-unreviewed: the wallet's lock (JoyID, Omnilock or the Nostr lock) now
 *   runs a build the kit has not reviewed. Stop: nothing is signed, and pledges keep using
 *   the wallet as before.
 * - owner-lock-build-unresolved: the same locks, but the lock's code cell could not be read,
 *   so its build was not checked. Stop too, for the same reason.
 * - anything else goes to the console, as the kit does by default.
 */
function handleOpenWarning(warning: SessionWarning) {
  if (warning.code === "no-rate-limit") return;
  if (warning.code === "owner-lock-build-unreviewed" || warning.code === "owner-lock-build-unresolved") {
    throw new Error(
      "Pledge sessions aren't available for this wallet right now (its lock runs a build the session kit hasn't reviewed, or couldn't check). Pledge from your wallet as usual."
    );
  }
  console.warn(`ckb-session-kit: ${warning.message}`);
}

/**
 * What is left in the session, in shannons, what it can still pay in fees, and the least a
 * spend may leave in it (a session cell under its own lock, as the kit computes it)
 */
export async function pledgeSessionBalance(session: PledgeSession, client: ccc.Client) {
  const cells = await findSessionCells(session, client, TESTNET_DEPLOYMENT, session.onchain!);
  const minChange = ccc.CellOutput.from({ lock: cells.lock }, "0x").capacity;
  return { balance: cells.balance, feeBalance: cells.feeBalance, minChange };
}

/**
 * Why a session holding `balance` can't pay a pledge of `amount`, or null if it can. The
 * kit's change rule: a spend leaves the session nothing or at least `minChange` (121 CKB),
 * never less, and the kit refuses the spend otherwise.
 */
export function pledgeSessionShortfall(balance: bigint, amount: bigint, minChange: bigint): string | null {
  const change = balance - amount - PLEDGE_SESSION_OVERHEAD;
  if (change < BigInt(0)) return "Your pledge session doesn't have enough left.";
  if (change > BigInt(0) && change < minChange) {
    return `This pledge would leave ${shannonsToCKB(change)} CKB in your pledge session, below the ${shannonsToCKB(minChange)} CKB it must keep.`;
  }
  return null;
}

/**
 * Why this pledge can't come from the session, or null if it can. The page then uses the
 * wallet, as it does without a session. Never throws: if the session can't be read, the
 * wallet pays.
 */
export async function pledgeSessionUnusable(
  session: PledgeSession,
  client: ccc.Client,
  backerLockHash: string,
  amount: bigint
): Promise<string | null> {
  if (!isActive(session)) return "Your pledge session has expired.";
  if (ccc.Script.from(session.onchain!.ownerLock).hash() !== backerLockHash) {
    return "Your pledge session belongs to another wallet.";
  }
  if (amount > maxPledgeOf(session)) {
    return `Your pledge session covers pledges up to ${shannonsToCKB(maxPledgeOf(session))} CKB.`;
  }
  let left: { balance: bigint; minChange: bigint };
  try {
    left = await pledgeSessionBalance(session, client);
  } catch (err) {
    console.warn("Couldn't read the pledge session's balance:", err);
    return "Couldn't read your pledge session's balance.";
  }
  return pledgeSessionShortfall(left.balance, amount, left.minChange);
}

/**
 * Fund and send a pledge built by the page from the session, signed by the session key with
 * no wallet prompt. A refusal for the campaign cell (another pledge took it first) is thrown
 * as the node gave it, so the page's own retry loop handles it as it does for the wallet.
 */
export async function sendPledgeWithSession(
  session: PledgeSession,
  client: ccc.Client,
  tx: ccc.Transaction,
  backerLock: ccc.Script
): Promise<string> {
  const binding = session.onchain!;
  const own = [
    await sessionLockOf(session, client, TESTNET_DEPLOYMENT, binding),
    await keyLockOf(session, client),
  ];
  // sendWithSession retries only on the session's own cells and rethrows anything else
  // unchanged (a dead campaign cell, an RBF refusal), so isInputAlreadySpentError matches it.
  // `check` gets a copy of the funded transaction (2.3.0): it can only refuse, never change
  // what is signed.
  return sendWithSession(session, client, TESTNET_DEPLOYMENT, binding, async () => tx, {
    feeRate: PLEDGE_FEE_RATE,
    check: (funded) => assertPledgeShape(funded, tx, backerLock, own),
  });
}

/**
 * Whether the session refused to pay, before anything was sent: it has expired or the
 * pledge is out of its scope (ScopeError), it can't cover the pledge or its fee
 * (SessionBalanceError), or the kit refused the transaction (SessionPolicyError). The wallet
 * can pay instead. A send whose outcome is unknown is not one of these.
 */
export function isSessionRefusal(err: unknown): boolean {
  return err instanceof ScopeError || err instanceof SessionBalanceError || err instanceof SessionPolicyError;
}

/**
 * A short message for an error from opening, closing or sweeping a session: the kit's
 * messages are written for developers. Anything not recognised keeps its own message.
 */
export function sessionErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof SendOutcomeUnknownError) {
    return "The node didn't confirm the transaction, and it may still go through. Wait a minute before trying again.";
  }
  if (err instanceof SessionStoreConflict) {
    return "This browser already holds a pledge session (opened in another tab?). Reload the page.";
  }
  if (err instanceof SessionBalanceError) {
    if (err.reason === "no-fee-cell") return "The session's fee cell has run out.";
    // Thrown before the wallet is asked to sign
    if (isNoOwnerCell(err)) {
      return "Your wallet's main address needs one plain CKB cell to sign this with. Send it a small amount and try again.";
    }
  }
  if (err instanceof SessionPolicyError) {
    if (err.reason === "session-already-open") return "This pledge session is already open. Reload the page to see it.";
    if (err.reason === "session-expired") return "Your pledge session has expired.";
    // closeSession by a wallet other than the one that opened the session, before any prompt
    if (err.reason === "wrong-signer") return "Connect the wallet that opened this session.";
  }
  if (err instanceof ScopeError && err.reason === "session-expired") return "Your pledge session has expired.";
  return err instanceof Error ? err.message : fallback;
}

/**
 * Whether an owner sweep (closing, or sweeping sessions back) was refused because the
 * wallet's main address holds no plain cell to prove ownership with. Nothing was signed.
 */
export function isNoOwnerCell(err: unknown): boolean {
  return err instanceof SessionBalanceError && err.reason === "no-owner-cell";
}

/**
 * The only shape a session-funded pledge may have: the page's input and three outputs as
 * built, then nothing but the session's change and its key cell. This guards against bugs
 * here, not against a leaked key: the session lock bounds that on its own.
 */
function assertPledgeShape(
  funded: ccc.Transaction,
  built: ccc.Transaction,
  backerLock: ccc.Script,
  own: ccc.Script[]
) {
  const same = (a: { toBytes(): Uint8Array }, b: { toBytes(): Uint8Array }) =>
    ccc.hexFrom(a.toBytes()) === ccc.hexFrom(b.toBytes());
  const [, pledge, receipt] = built.outputs;
  const backer = backerLock.hash().slice(2);
  if (
    !funded.inputs[0]?.previousOutput.eq(built.inputs[0].previousOutput) ||
    built.outputs.some((o, i) => !funded.outputs[i] || !same(funded.outputs[i], o)) ||
    built.outputsData.some((d, i) => funded.outputsData[i] !== d) ||
    pledge.lock.codeHash !== CONTRACTS.pledgeLock.codeHash ||
    pledge.lock.args.slice(2 + 40 * 2, 2 + 72 * 2) !== backer ||
    !receipt.lock.eq(backerLock) ||
    receipt.type?.codeHash !== CONTRACTS.receipt.codeHash ||
    funded.outputs.slice(built.outputs.length).some((o) => o.type || !own.some((lock) => lock.eq(o.lock)))
  ) {
    throw new Error("The session-funded pledge doesn't have the expected shape; nothing was sent.");
  }
}

/**
 * What this wallet still has under session locks, found without any key: the amount in
 * shannons (0 if nothing), the cells, and the sessions they belong to (one per session lock).
 * The lock's args start with the owner's lock hash, so the kit finds these cells without the
 * key. It finds every ckb-session-kit session the wallet has open on testnet, not only pledge
 * sessions: also one still open in another browser or device, or in another app. A sweep
 * takes them all; sweeping only pledge sessions (80-byte args, no recipient) would need the
 * kit's ownerSweep, which it doesn't export (2.3.0).
 */
export async function lostPledgeSessionBalance(signer: ccc.Signer) {
  const cells = await findOwnedSessionCells(signer, TESTNET_DEPLOYMENT);
  return {
    amount: cells.reduce((sum, cell) => sum + cell.cellOutput.capacity, BigInt(0)),
    cells: cells.length,
    sessions: new Set(cells.map((cell) => cell.cellOutput.lock.hash())).size,
  };
}

/**
 * Sweep those cells back to the wallet in owner mode: one wallet signature (one per session
 * if the single sweep is refused), no session key. Each session's fee cell is under its key's
 * own lock and stays where it is. Since ckb-session-kit 2.4, a fault on a later session after
 * some sweeps were sent is returned in `error`, not thrown, and a sweep the node didn't
 * confirm (it may still commit) is in `unknown`. The panel shows both.
 */
export async function recoverPledgeSessions(signer: ccc.Signer) {
  return recoverSessions(signer, TESTNET_DEPLOYMENT);
}

/**
 * Whether the wallet can prove ownership in a sweep: the sweep spends one plain cell (no
 * type, no data) of the wallet's, and the session lock accepts only one under the wallet's
 * main (recommended) lock. This is the same search ckb-session-kit 2.3.0's sweep makes (that
 * lock exactly, a cell with no type and no data), and the kit throws before the wallet prompt
 * when it finds none (SessionBalanceError "no-owner-cell"); checking first tells the backer
 * how much to send, which the kit's error doesn't. `minCapacity` is the smallest such cell.
 */
export async function sweepProofCell(signer: ccc.Signer) {
  const { script: lock } = await signer.getRecommendedAddressObj();
  const minCapacity = ccc.CellOutput.from({ lock }, "0x").capacity;
  for await (const cell of signer.client.findCells(
    {
      script: lock,
      scriptType: "lock",
      scriptSearchMode: "exact",
      filter: { scriptLenRange: [0, 1], outputDataLenRange: [0, 1] },
    },
    "asc",
    1
  )) {
    if (cell) return { ready: true, minCapacity };
  }
  return { ready: false, minCapacity };
}

/**
 * Close the session: the wallet signs a sweep of what is left back to itself, and the
 * session key returns its fee cell. The key is forgotten only once nothing is left under it.
 */
export async function closePledgeSession(signer: ccc.Signer, session: PledgeSession) {
  // Another wallet is refused by the kit first thing, before any read or prompt
  // (SessionPolicyError "wrong-signer"; sessionErrorMessage words it)
  const result = await closeSession(signer, session, TESTNET_DEPLOYMENT, session.onchain!);
  if (result.keyError === undefined) await store().clear(session);
  return result;
}
