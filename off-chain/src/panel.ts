import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readAttempts } from "./agent.js";
import { pauseStatus } from "./pausestatus.js";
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
import { describe, plans, runTrial } from "./tryit.js";

// The SAFI panel: a page over one deployment. It reads the chain through the
// provider in .env (a devnet, Koios, Blockfrost or Demeter) and the agent's
// attempt log, and serves both as JSON to panel/index.html.
//
// One write: the "Pause agent" button. It is there only when the pause switch
// is launched and the mnemonic of PANEL_PAUSER (default HUMAN_1) is in
// keys/<PAUSER>.env (or .env.local), and it answers only this machine's own
// page: a loopback connection, a Host of localhost, a matching Origin, and a
// per-run token that only that page can read. Another site open in the same
// browser can neither read the token nor send the header without a CORS
// preflight, which this server never grants. A production panel would have
// the human sign in their own wallet instead.
//
// "Try the attack" builds the payment a compromised agent would make for each
// prompt injection and has the chain evaluate it, without signing or
// submitting anything (see tryit.ts).
//
// PANEL_PUBLIC=1 serves it to anyone: no pause button, no attempt log, and a
// rate limit on the trials. It needs no key; with PROVIDER=koios, not even a
// provider key.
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
const PAUSER = (process.env.PANEL_PAUSER || "HUMAN_1") as Role;
const PUBLIC = process.env.PANEL_PUBLIC === "1";
// A real run on this network, kept with the deployment (public data only):
// shown when there is no live attempt log, as in the public panel.
const HISTORY = process.env.SAFI_HISTORY ?? `../deployments/${networkName}.history.jsonl`;
const PAUSE_TOKEN = randomBytes(24).toString("hex");
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"].map((h) => `${h}:${PORT}`);

/** Whether a request comes from the panel's own page on this machine. */
function fromOwnPage(req: import("node:http").IncomingMessage): boolean {
  const remote = req.socket.remoteAddress ?? "";
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) return false;
  const host = req.headers.host ?? "";
  if (!LOCAL_HOSTS.includes(host)) return false;
  const origin = req.headers.origin;
  return origin === undefined || origin === `http://${host}`;
}

function tokenMatches(given: string | string[] | undefined): boolean {
  if (typeof given !== "string" || given.length !== PAUSE_TOKEN.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(PAUSE_TOKEN));
}

async function openSafi(): Promise<Safi> {
  const deployment = loadDeployment(path);
  if (!deployment) throw new Error("No deployment");
  network ??= await resolveNetwork(env, provider);
  return new Safi({ provider, network, deployment });
}

// At most TRIALS_PER_MINUTE trials per visitor, and one at a time overall:
// each trial costs a few provider requests.
const TRIALS_PER_MINUTE = 12;
const recent = new Map<string, number[]>();
let busy: Promise<unknown> = Promise.resolve();

function allowTrial(ip: string): boolean {
  const now = Date.now();
  const times = (recent.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (times.length >= TRIALS_PER_MINUTE) return false;
  times.push(now);
  recent.set(ip, times);
  return true;
}

async function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000) throw new Error("Request too large");
  }
  return body;
}

function visitor(req: import("node:http").IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "";
}

function explorer(): string | null {
  if (networkName === "devnet") return null;
  return networkName === "mainnet" ? "https://cardanoscan.io" : `https://${networkName}.cardanoscan.io`;
}

function attemptsToShow() {
  const live = PUBLIC ? [] : readAttempts(ATTEMPT_LOG);
  if (live.length) return { attempts: live.reverse().slice(0, 50), historical: false };
  return { attempts: readAttempts(HISTORY).reverse().slice(0, 50), historical: true };
}

async function snapshot(local: boolean) {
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
    pause: s.pause && {
      ...s.pause,
      status: pauseStatus(s.pause, Boolean(s.wallet && deployment.policies[s.wallet.policyIndex]?.pauseGuard), s.now, !s.wallet),
    },
    canPause: !PUBLIC && local && Boolean(deployment.pause && env.mnemonics[PAUSER]),
    pauser: PAUSER,
    public: PUBLIC,
    pauseToken: !PUBLIC && local ? PAUSE_TOKEN : undefined,
    ...attemptsToShow(),
  };
}

createServer(async (req, res) => {
  try {
    if (req.url === "/api/state") {
      const body = JSON.stringify(await snapshot(fromOwnPage(req)));
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    if (req.url === "/api/trials") {
      const safi = await openSafi();
      const body = JSON.stringify(describe(await plans(safi, env.networkId)));
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    if (req.url === "/api/try" && req.method === "POST") {
      const { id } = JSON.parse(await readBody(req)) as { id?: string };
      if (!allowTrial(visitor(req))) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Too many trials; try again in a minute" }));
        return;
      }
      const run = busy.then(async () => {
        const safi = await openSafi();
        const plan = (await plans(safi, env.networkId)).find((p) => p.id === id);
        if (!plan) throw new Error("No such trial");
        return runTrial(safi, plan, process.env.SAFI_TRY_PAYER || safi.deployment.recovery);
      });
      busy = run.catch(() => undefined);
      const result = await run;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.url === "/api/pause" && req.method === "POST") {
      if (PUBLIC || !fromOwnPage(req) || !tokenMatches(req.headers["x-safi-pause-token"])) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Pausing from the panel works only from its own page, on this machine" }));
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
    const message = String((error as Error)?.message ?? error);
    res.writeHead(500, { "content-type": "application/json" });
    if (PUBLIC) {
      // Public visitors get no server detail (paths, provider URLs); the log has it.
      console.error(message);
      res.end(JSON.stringify({ error: "The panel could not read the chain right now. Try again in a minute." }));
      return;
    }
    res.end(JSON.stringify({ error: message }));
  }
}).listen(PORT, () => {
  console.log(`SAFI panel on http://localhost:${PORT} (${networkName}, ${env.provider.kind}${PUBLIC ? ", public" : ""})`);
});
