import { Connection, type Keypair } from '@solana/web3.js';
import { getAuthToken } from '@magicblock-labs/ephemeral-rollups-sdk';
import nacl from 'tweetnacl';

export const TEE_URL = 'https://devnet-tee.magicblock.app';

/** Every call to the TEE rollup carries a token proving who is asking (and, in the permission model, what they may read). */
export async function teeConnection(url: string, key: Keypair): Promise<Connection> {
  const { token } = await getAuthToken(url, key.publicKey, async (m) => nacl.sign.detached(m, key.secretKey));
  return new Connection(`${url}?token=${token}`, { commitment: 'confirmed' });
}
