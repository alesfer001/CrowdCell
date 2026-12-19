"use client";

import { useEffect, useState } from "react";
import { ccc } from "@ckb-ccc/connector-react";
import { useDevnet } from "./DevnetContext";
import type { WalletLockState } from "@/lib/types";

/**
 * Lock hash and lock script of a signer's recommended address, and whether reading it failed (an
 * expired wallet session, say). Both are null while there is no signer or when it failed, and
 * while a new signer's address is being read: a result is only used for the signer it was read
 * for, so a wallet switch never shows the previous wallet's hash.
 */
export function useWalletLockHashState(signer: ccc.Signer | undefined | null): WalletLockState {
  const [state, setState] = useState<WalletLockState & { signer?: ccc.Signer | null }>({ lockHash: null, lockScript: null, failed: false });

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!signer) return;
      try {
        const address = await signer.getRecommendedAddress();
        const addressObj = await ccc.Address.fromString(address, signer.client);
        const { codeHash, hashType, args } = addressObj.script;
        if (!cancelled) setState({ signer, lockHash: addressObj.script.hash(), lockScript: { codeHash, hashType, args }, failed: false });
      } catch (err) {
        console.error("Could not read the wallet's address:", err);
        if (!cancelled) setState({ signer, lockHash: null, lockScript: null, failed: true });
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [signer]);

  if (!signer || state.signer !== signer) return { lockHash: null, lockScript: null, failed: false };
  return { lockHash: state.lockHash, lockScript: state.lockScript, failed: state.failed };
}

/**
 * Lock hash of a signer's recommended address, or null while there is no signer.
 */
export function useWalletLockHash(signer: ccc.Signer | undefined | null): string | null {
  return useWalletLockHashState(signer).lockHash;
}

/**
 * The signer pages act with: the devnet account on devnet, the connected wallet elsewhere.
 */
export function useActiveWallet() {
  const { open } = ccc.useCcc();
  const walletSigner = ccc.useSigner();
  const { isDevnet, devnetSigner } = useDevnet();
  const signer = isDevnet ? devnetSigner : walletSigner;
  const { lockHash, lockScript, failed: addressFailed } = useWalletLockHashState(signer);
  return { signer, lockHash, lockScript, addressFailed, open, isDevnet };
}
