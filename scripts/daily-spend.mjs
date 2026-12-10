#!/usr/bin/env node
// Spend the wallet on paid code reviews until the balance runs out.
// Each session reviews one chunk of this repository's own source through an independent
// miner, paid from a miner-signed offer only (no force-opens). Stops when the wallet can no
// longer fund the cheapest offer, after MAX_SESSIONS, or after repeated failures. A failure
// after a channel was opened stops the run and reports the channel for recovery.
//   FLOP_KEYSTORE=… node scripts/daily-spend.mjs
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { encodeAddress } from '@polkadot/util-crypto';
import { buildMessages, cleanReply, flopToRaw, rawToFlop } from '../src/review.mjs';
import { loadSigner, reviewOnFlop, sharedClient } from '../src/flop.mjs';
import { recoverChannel } from '../src/recover.mjs';
import { candidatesFromRows, fetchOfferRows, modelHashOf } from '../src/discover.mjs';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const log = (m) => console.log(`[daily-spend] ${m}`);
const summary = (s) => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, s + '\n'); };

const model = env('FLOP_MODEL', 'qwen/qwen3-14b');
const language = env('REVIEW_LANGUAGE', 'tr');
const maxFlop = flopToRaw(env('MAX_FLOP', '1.5'));
const feeReserve = flopToRaw(env('FEE_RESERVE_FLOP', '0.05'));
const maxSessions = Number(env('MAX_SESSIONS', '20'));
const maxFailures = Number(env('MAX_FAILURES', '5'));
const chunkChars = Number(env('CHUNK_CHARS', '4000'));
const meshUrl = env('FLOP_DIRECTORY_URL', 'https://flopmesh.com');
const rpc = env('FLOP_RPC', 'wss://testnet.flop.network');

/** The repository's own reviewable files, cut into chunks; the start rotates by day. */
export function chunks(files, size, day) {
  const out = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    const lines = text.split('\n');
    let part = [], len = 0, start = 1;
    lines.forEach((line, i) => {
      if (len + line.length + 1 > size && part.length) {
        out.push({ file: f, from: start, to: i, text: part.join('\n') });
        part = []; len = 0; start = i + 1;
      }
      part.push(line); len += line.length + 1;
    });
    if (part.join('').trim()) out.push({ file: f, from: start, to: lines.length, text: part.join('\n') });
  }
  if (!out.length) return out;
  const k = day % out.length;
  return [...out.slice(k), ...out.slice(0, k)];
}

/** True once a channel is gone or closed on chain, i.e. its escrow is no longer held. */
async function channelReleased(id) {
  const { ApiPromise, WsProvider } = await import('@polkadot/api');
  const api = await ApiPromise.create({ provider: new WsProvider(rpc), noInitWarn: true });
  try {
    const v = await api.query.computeChannel.channels(id);
    if (v.isEmpty || v.isNone) return true;
    const state = (v.unwrap ? v.unwrap() : v).toJSON().state ?? {};
    return 'closed' in state || 'Closed' in state;
  } finally {
    await api.disconnect().catch(() => {});
  }
}

// Miners seen to stall sessions; more can be added with SKIP_MINERS (space or comma separated).
const skip = new Set(['5HEW99y1m95amEterVyTEDrjNYcBoujek8zAy4j42aHjAuPr',
  ...env('SKIP_MINERS', '').split(/[\s,]+/).filter(Boolean)]);
const stuck = [];

async function candidatesFor(own, modelHash) {
  const rows = await fetchOfferRows(meshUrl, { pages: 5 });
  return candidatesFromRows(rows, { exclude: [...own, ...skip], model, modelHash, maxEscrow: maxFlop })
    .slice(0, 1)
    .map((m) => ({ source: 'directory', miner: m.miner, endpoint: m.endpoint, via: 'offer', maxFlop: m.minEscrow, indexerUrl: meshUrl }));
}

async function main() {
  const signer = await loadSigner(env('FLOP_KEYSTORE', ''), process.env.FLOP_KEY_PASSWORD ?? '');
  const own = [signer.address, encodeAddress(signer.publicKey, 42)];
  const files = execFileSync('git', ['ls-files', 'src', 'scripts', 'test', 'action.yml', '.github/workflows'], { encoding: 'utf8' })
    .split('\n').filter((f) => /\.(mjs|js|yml)$/.test(f));
  const queue = chunks(files, chunkChars, Math.floor(Date.now() / 86400000));
  const modelHash = await modelHashOf(env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network/v1'), model);

  summary(`## Daily FLOP spend (${model})\n\n| # | code | miner | paid FLOP |\n|---|---|---|---|`);
  let done = 0, failures = 0, paid = 0;
  const rpcClient = sharedClient(rpc, signer, log);
  for (let i = 0; i < maxSessions && failures < maxFailures; i++) {
    const c = queue[i % queue.length];
    const diffText = c.text.split('\n').map((l) => '+' + l).join('\n');
    const messages = buildMessages({
      title: `Code audit: ${c.file} lines ${c.from}-${c.to}`,
      body: 'Review this existing code as if it were newly added.',
      diffText: `+++ b/${c.file}\n${diffText}`,
      language,
    });
    let candidates;
    try { candidates = await candidatesFor(own, modelHash); } catch (err) { failures++; log(`offer directory: ${err.message}`); continue; }
    if (!candidates.length) { failures++; log(`no signed ${model} offer within ${rawToFlop(maxFlop)} FLOP`); continue; }
    try {
      const out = await reviewOnFlop({ rpc, client: await rpcClient.get(), signer, candidates, model, messages, feeReserve, maxTokens: Number(env('MAX_TOKENS', '700')), log });
      done++; failures = 0; paid += Number(out.paidFlop ?? 0);
      log(`session ${done}: ${c.file}:${c.from}-${c.to} paid ${out.paidFlop ?? '?'} FLOP to ${out.miner}, channel ${out.channelId}`);
      summary(`| ${done} | \`${c.file}:${c.from}-${c.to}\` | \`${String(out.miner).slice(0, 10)}…\` | ${out.paidFlop ?? '?'} |`);
      const first = cleanReply(out.reply).split('\n').find((l) => l.trim()) ?? '';
      if (first) log(`  ${first.slice(0, 200)}`);
    } catch (err) {
      if (err.unfunded) { log('wallet balance is below the cheapest offer plus fees; done for today'); break; }
      if (err.channelId && await channelReleased(err.channelId).catch(() => false)) {
        // The SDK already refunded it (e.g. the miner timed out): skip this miner and go on.
        failures++;
        if (err.miner) skip.add(err.miner);
        log(`session failed but channel ${err.channelId} is closed and refunded; skipping miner ${err.miner ?? '?'}`);
        continue;
      }
      if (err.channelId) {
        // Escrow is still held; the balance check keeps later sessions within what is left.
        failures++;
        if (err.miner) skip.add(err.miner);
        stuck.push(err.channelId);
        log(`session failed and channel ${err.channelId} still holds escrow; will refund it at the end; skipping miner ${err.miner ?? '?'}`);
        continue;
      }
      failures++;
      log(`no session: ${err.message.split('\n').slice(0, 3).join(' | ')}`);
      // Network hiccups (RPC, directory) usually pass: back off before the next try.
      await new Promise((r) => setTimeout(r, Math.min(300000, 30000 * 2 ** failures)));
    }
  }
  await rpcClient.close();
  summary(`\n**${done} session(s), ${paid.toFixed(4)} FLOP paid to miners.**`);
  log(`${done} session(s), ${paid.toFixed(4)} FLOP paid`);
  for (const channelId of stuck) {
    const msg = await recoverChannel({ rpc, signer, channelId, maxWaitMs: Number(env('RECOVER_WAIT_MINUTES', '35')) * 60000, log })
      .catch((err) => `channel ${channelId}: recovery failed: ${err.message}`);
    log(msg);
    summary(`- ${msg}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0)).catch((err) => {
    console.error(`[daily-spend] ${err.message}`);
    if (err.channelId) console.error(`[daily-spend] channel to recover: ${err.channelId}`);
    process.exit(1);
  });
}
