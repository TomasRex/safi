import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readAttempts } from "./agent.js";
import { createProvider, deploymentPath, loadDeployment, loadEnv, resolveNetwork } from "./node.js";
import { Safi } from "./safi.js";

// The SAFI panel: a read-only page over one deployment. It holds no keys. It
// reads the chain through the provider in .env (a devnet, Koios, Blockfrost or
// Demeter) and the agent's attempt log, and serves both as JSON to
// panel/index.html.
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
