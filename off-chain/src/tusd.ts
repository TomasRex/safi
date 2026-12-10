import {
  type IFetcher,
  type ISubmitter,
  MeshTxBuilder,
  type MeshWallet,
  type NativeScript,
  resolveNativeScriptHash,
  serializeNativeScript,
  stringToHex,
} from "@meshsdk/core";

import type { TokenLimit } from "./scripts.js";

// tUSD: a TEST stablecoin for preprod and the devnet. Preprod has no official
// stablecoin, so SAFI mints its own: a native token whose policy is one
// signature of the issuer (a test wallet). It stands in for USDM, USDA or
// iUSD; the wallet treats any token the same way, by policy id and name.

export const TUSD_NAME = stringToHex("tUSD");
export const TUSD_DECIMALS = 6;

function policyScript(issuerKeyHash: string): NativeScript {
  return { type: "sig", keyHash: issuerKeyHash };
}

/** The tUSD policy id for an issuer key. */
export function tusdPolicyId(issuerKeyHash: string): string {
  return resolveNativeScriptHash(policyScript(issuerKeyHash));
}

/** tUSD as a policy token entry, with a budget of `perPeriod` whole tUSD. */
export function tusdLimit(issuerKeyHash: string, perPeriod: number): TokenLimit {
  return {
    symbol: "tUSD",
    policyId: tusdPolicyId(issuerKeyHash),
    assetName: TUSD_NAME,
    decimals: TUSD_DECIMALS,
    maxSpend: perPeriod * 10 ** TUSD_DECIMALS,
  };
}

/** Mint `amount` whole tUSD to the issuer's own address. Returns the tx hash. */
export async function mintTusd(p: {
  provider: IFetcher & ISubmitter;
  issuer: MeshWallet;
  issuerKeyHash: string;
  amount: number;
}): Promise<string> {
  const script = policyScript(p.issuerKeyHash);
  const policyId = resolveNativeScriptHash(script);
  const { scriptCbor } = serializeNativeScript(script);
  const address = await p.issuer.getChangeAddress();
  const tx = new MeshTxBuilder({ fetcher: p.provider, submitter: p.provider });
  const unsigned = await tx
    .mint(String(BigInt(p.amount) * 10n ** BigInt(TUSD_DECIMALS)), policyId, TUSD_NAME)
    .mintingScript(scriptCbor!)
    .requiredSignerHash(p.issuerKeyHash)
    .changeAddress(address)
    .selectUtxosFrom(await p.issuer.getUtxos())
    .complete();
  return p.issuer.submitTx(await p.issuer.signTx(unsigned));
}

/** Format token units for people: 12_500_000 units of tUSD → "12.5 tUSD". */
export function formatToken(units: number | bigint, token: Pick<TokenLimit, "symbol" | "decimals">): string {
  const value = Number(units) / 10 ** token.decimals;
  return `${value.toLocaleString("en-US", { maximumFractionDigits: token.decimals })} ${token.symbol}`;
}
