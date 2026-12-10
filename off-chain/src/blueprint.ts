import { bundledBlueprint } from "./blueprint.generated.js";

// The on-chain blueprint (../blueprint/plutus.json), inlined at build time by
// scripts/bundle-blueprint.mjs so that a frontend or backend importing this
// package never has to supply it. SAFI's own validators come from here; the
// reused contracts-library validators (smart wallet, delegated scripts,
// Settings) ship precompiled in @contracts-library/meshjs.

/**
 * Shape of the CIP-57 blueprint produced by `aiken build`. Only the fields
 * this package reads are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/**
 * Compiled code of the validator whose title ends with `suffix`, e.g.
 * `"safi_admin.withdraw"`. Aiken prefixes titles with the module name.
 */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

/** The bundled blueprint, or a clear error when `just build` has not run. */
export function requireBlueprint(): Blueprint {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint bundled. Run `just build` from the project root first " +
        "(it compiles the validators into blueprint/plutus.json).",
    );
  }
  return bundledBlueprint;
}

export { bundledBlueprint };
