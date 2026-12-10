import type { IFetcher } from "@meshsdk/core";

// Small chain helpers shared by the SDK, the CLI, the agent and the tests. No
// Node-only dependencies.

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  // Blockfrost-style providers (Blockfrost, Demeter, Yaci Store) answer
  // `blocks/latest`; Koios answers `tip`.
  try {
    const block = await fetcher.get("blocks/latest");
    if (Number.isFinite(Number(block?.time))) return Number(block.time) * 1000;
  } catch {
    // not a Blockfrost-style provider
  }
  const tip = await fetcher.get("tip");
  const time = Number(Array.isArray(tip) ? tip[0]?.block_time : tip?.block_time);
  if (!Number.isFinite(time)) throw new Error("The provider returned no chain tip");
  return time * 1000;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). With
 * `address`, also wait until that address lists the tx's outputs: a public
 * indexer can serve a tx before its address index catches up.
 */
export async function waitForTx(
  fetcher: IFetcher,
  txHash: string,
  address?: string,
  timeoutMs = 240_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await fetcher.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await fetcher.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await sleep(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/** Wait until the chain's latest block reaches `time` (POSIX ms). */
export async function waitUntil(fetcher: IFetcher, time: number, timeoutMs = 900_000): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await sleep(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(fetcher)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await sleep(2000);
  }
}
