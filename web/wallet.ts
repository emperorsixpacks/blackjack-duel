/// <reference types="vite/client" />
import { createAppKit } from '@reown/appkit';
import { SolanaAdapter } from '@reown/appkit-adapter-solana';
import { solanaDevnet as devnet } from '@reown/appkit/networks';
import type { AppKitNetwork } from '@reown/appkit/networks';
import { PublicKey, type Transaction } from '@solana/web3.js';

/** What the game page needs from a wallet. Reown AppKit supplies it (Phantom, Solflare, WalletConnect mobile wallets, ...). */
export interface Wallet { publicKey: PublicKey; signTransaction(tx: Transaction): Promise<Transaction> }

// The default id only works on localhost. Set VITE_REOWN_PROJECT_ID (dashboard.reown.com) and add your domain there for deployment.
const projectId = ((import.meta.env.VITE_WC_PROJECT_ID ?? import.meta.env.VITE_REOWN_PROJECT_ID) as string | undefined) ?? 'b56e18d47c72ab683b10814fe9495694';

// (the cast hides a viem type-version mismatch between AppKit's own dependencies; it is the same object)
const solanaDevnet = devnet as unknown as AppKitNetwork;

// Created once at module level, as AppKit requires.
const modal = createAppKit({
  adapters: [new SolanaAdapter()],
  networks: [solanaDevnet],
  defaultNetwork: solanaDevnet,
  projectId,
  metadata: { name: 'Blackjack Duel', description: 'Provably fair blackjack on Solana devnet', url: location.origin, icons: [] },
  features: { analytics: false, email: false, socials: false },
});

type Provider = { signTransaction(tx: Transaction): Promise<Transaction> };

/** Calls `onChange` with the connected wallet, or null after disconnect. Returns an unsubscribe function. */
export function watchWallet(onChange: (w: Wallet | null) => void): () => void {
  let last: string | undefined;
  return modal.subscribeAccount((acct) => {
    const address = acct.isConnected ? acct.address : undefined;
    if (address === last) return;
    last = address;
    if (!address) return onChange(null);
    onChange({
      publicKey: new PublicKey(address),
      signTransaction: async (tx) => {
        const p = modal.getProvider<Provider>('solana');
        if (!p) throw new Error('Wallet disconnected');
        return p.signTransaction(tx);
      },
    });
  });
}

export const openWalletModal = () => modal.open();
export const disconnectWallet = () => modal.disconnect();
