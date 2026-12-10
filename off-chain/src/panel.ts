import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readAttempts } from "./agent.js";
import { waitForTx } from "./chain.js";
import {
  createProvider,
  deploymentPath,
  keyHashOf,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  type Role,
  walletFromMnemonic,
} from "./node.js";
import { Safi } from "./safi.js";

// The SAFI panel: a page over one deployment. It reads the chain through the
// provider in .env (a devnet, Koios, Blockfrost or Demeter) and the agent's
// attempt log, and serves both as JSON to panel/index.html.
//
// One write: the "Pause agent" button. It is there only when the pause switch
// is launched and the mnemonic of PANEL_PAUSER (default HUMAN_1) is in
// .env.local, and it answers only requests from this machine. A production
// panel would have the human sign in their own wallet instead.
//
//   npx tsx src/panel.ts            # http://localhost:5173

const PORT = Number(process.env.PORT ?? 5173);
const ATTEMPT_LOG = process.env.SAFI_ATTEMPT_LOG ?? "logs/agent-attempts.jsonl";
const PAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "panel", "index.html");

const env = loadEnv();
const provider = createProvider(env.provider, env.network);
const networkName = env.provider.kind === "yaci" ? "devnet" : env.network;
const path = process.env.SAFI_DEPLOYMENT ?? deploymentPath(networkName);
// Resolved on the first request, so a provider that is down shows up as an
// error in the page instead of stopping the server.
let network: Awaited<ReturnType<typeof resolveNetwork>> | undefined;
const PAUSER = (process.env.PANEL_PAUSER ?? "HUMAN_1") as Role;

function explorer(): string | null {
  if (networkName === "devnet") return null;
  return networkName === "mainnet" ? "https://cardanoscan.io" : `https://${networkName}.cardanoscan.io`;
}

async function snapshot() {
  const deployment = loadDeployment(path);
  if (!deployment) return { deployed: false, network: networkName, provider: env.provider.kind, path };
  network ??= await resolveNetwork(env, provider);
  const safi = new Safi({ provider, network, deployment });
  const s = await safi.state();
  const policies = deployment.policies.map((p, index) => ({ index, ...p }));
  return {
    deployed: true,
    network: networkName,
    provider: env.provider.kind,
    explorer: explorer(),
    now: s.now,
    humans: deployment.humans,
    threshold: deployment.threshold,
    recovery: deployment.recovery,
    applyDelayMs: deployment.applyDelayMs,
    wallet: s.wallet && {
      address: s.wallet.address,
      lovelace: s.wallet.lovelace.toString(),
      policy: policies[s.wallet.policyIndex] ?? null,
      budget: s.wallet.budget,
      tokenBudgets: s.wallet.tokenBudgets.map((t) => ({ ...t, held: (s.wallet!.tokens[t.unit] ?? 0n).toString() })),
    },
    agent: s.members && {
      current: s.members.current.members,
      next: s.members.next?.members ?? null,
      nextApply: s.members.nextApply,
    },
    policy: s.policy && {
      current: policies[s.policy.currentIndex] ?? null,
      next: s.policy.next ? (policies[s.policy.nextIndex] ?? { index: -1, unknown: true }) : null,
      nextApply: s.policy.nextApply,
    },
    pause: s.pause,
    canPause: Boolean(deployment.pause && env.mnemonics[PAUSER]),
    pauser: PAUSER,
    attempts: readAttempts(ATTEMPT_LOG).reverse().slice(0, 50),
  };
}

createServer(async (req, res) => {
  try {
    if (req.url === "/api/state") {
      const body = JSON.stringify(await snapshot());
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    if (req.url === "/api/pause" && req.method === "POST") {
      const remote = req.socket.remoteAddress ?? "";
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Pausing from the panel works only on this machine" }));
        return;
      }
      const deployment = loadDeployment(path);
      const words = env.mnemonics[PAUSER];
      if (!deployment?.pause || !words) throw new Error(`No pause switch, or no ${PAUSER}_MNEMONIC`);
      network ??= await resolveNetwork(env, provider);
      const safi = new Safi({ provider, network, deployment });
      const human = await walletFromMnemonic(words, provider, env.networkId);
      const built = await safi.pauseTx({ payer: human, signer: await keyHashOf(human) });
      await built.sign({ signers: [human] });
      await built.submit();
      await waitForTx(provider, built.txHash);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ txHash: built.txHash }));
      return;
    }
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(PAGE));
      return;
    }
    res.writeHead(404).end();
  } catch (error) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String((error as Error)?.message ?? error) }));
  }
}).listen(PORT, () => {
  console.log(`SAFI panel on http://localhost:${PORT} (${networkName}, ${env.provider.kind})`);
});
