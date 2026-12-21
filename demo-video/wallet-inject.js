// Wallet Standard wallet ("Demo Wallet") signing with a devnet key, so the Reown modal shows a real connect flow.
(() => {
  const secret = Uint8Array.from(window.__DEMO_SECRET);
  const kp = nacl.sign.keyPair.fromSecretKey(secret);
  const b58 = (b) => { const A='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; let d=[0]; for (const x of b){ let c=x; for(let j=0;j<d.length;j++){c+=d[j]<<8; d[j]=c%58; c=(c/58)|0;} while(c){d.push(c%58); c=(c/58)|0;} } let s=''; for(const x of b){ if(x) break; s+='1'; } for(let i=d.length-1;i>=0;i--) s+=A[d[i]]; return s; };
  const address = b58(kp.publicKey);
  const icon = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#6d4aff"/><text x="32" y="44" font-size="34" text-anchor="middle" fill="#fff" font-family="Georgia">' + (window.__DEMO_NAME||'D')[0] + '</text></svg>');
  const account = { address, publicKey: kp.publicKey, chains: ['solana:devnet','solana:mainnet'], features: ['solana:signTransaction','solana:signMessage','solana:signAndSendTransaction'], label: window.__DEMO_NAME };
  const listeners = new Set();
  const signTx = (bytes) => {
    const out = Uint8Array.from(bytes);
    const n = out[0]; // signature count (compact-u16, < 128)
    const msg = out.slice(1 + n * 64);
    const sig = nacl.sign.detached(msg, kp.secretKey);
    out.set(sig, 1); // fee payer / first signer is this wallet
    return out;
  };
  const wallet = {
    version: '1.0.0', name: (window.__DEMO_NAME||'Demo') + ' (Demo Wallet)', icon, chains: ['solana:devnet','solana:mainnet'],
    accounts: [],
    features: {
      'standard:connect': { version: '1.0.0', connect: async () => { wallet.accounts = [account]; listeners.forEach((f) => f({ accounts: wallet.accounts })); return { accounts: wallet.accounts }; } },
      'standard:disconnect': { version: '1.0.0', disconnect: async () => { wallet.accounts = []; listeners.forEach((f) => f({ accounts: [] })); } },
      'standard:events': { version: '1.0.0', on: (e, f) => { if (e === 'change') listeners.add(f); return () => listeners.delete(f); } },
      'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0], signTransaction: async (...inputs) => inputs.map((i) => ({ signedTransaction: signTx(i.transaction) })) },
      'solana:signMessage': { version: '1.0.0', signMessage: async (...inputs) => inputs.map((i) => ({ signedMessage: i.message, signature: nacl.sign.detached(i.message, kp.secretKey) })) },
    },
  };
  const register = (api) => api.register(wallet);
  window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
  window.addEventListener('wallet-standard:app-ready', (e) => register(e.detail));
})();
