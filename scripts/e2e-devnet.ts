// Full duel on real VRF: server + two websocket bots, then replay-verify AND chain-verify the transcript.
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import WebSocket from 'ws';
import { verifyTranscript } from '../src/index.js';
import { OnChainVrf, verifyVrfOnChain, web3Client } from '../src/chain/index.js';
import { startServer } from '../src/server/index.js';

const programId = new PublicKey(process.env.BJ_VRF_PROGRAM_ID!);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const client = web3Client(new Connection('https://api.devnet.solana.com', 'confirmed'), payer);
const server = await startServer({ port: 0, chat: null, randomness: new OnChainVrf({ client, programId, payer: payer.publicKey, timeoutMs: 60_000 }), table: { match: { maxRounds: 3 } } });

function bot(name: string, onMsg: (m: any) => void) {
  const ws = new WebSocket(`ws://localhost:${server.port}`);
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    onMsg(m);
    if (m.t !== 'state') return;
    const v = m.view, me = v.players.find((p: any) => p.id === v.you);
    if (v.phase === 'betting' && me && !me.hasBet) ws.send(JSON.stringify({ t: 'bet', amount: 10 }));
    else if (v.phase === 'playing' && v.legalActions.length) ws.send(JSON.stringify({ t: 'action', action: 'stand' }));
    if (v.phase === 'finished' && v.you === 'p1' && !(ws as any).asked) { (ws as any).asked = true; ws.send(JSON.stringify({ t: 'transcript' })); }
  });
  return ws;
}
const done = new Promise<any>((resolve) => {
  let code = '';
  const a = bot('Ann', (m) => {
    if (m.t === 'joined') { code = m.code; setTimeout(() => b.send(JSON.stringify({ t: 'join', code, name: 'Bob' })), 100); }
    if (m.t === 'transcript') resolve(m.transcript);
  });
  const b = bot('Bob', () => {});
  a.on('open', () => a.send(JSON.stringify({ t: 'create', name: 'Ann' })));
});
const t0 = Date.now();
const tr = await done;
console.log(`match finished in ${Date.now() - t0}ms, ${tr.rounds.length} rounds, vrf ref ${tr.vrf.ref.slice(0, 30)}…`);
console.log('replay verify  ', verifyTranscript(tr));
console.log('on-chain verify', await verifyVrfOnChain(tr, client, programId));
process.exit(0);
