/** The charges in the year loop: IRMAA, the marketplace premium and credit, state income tax (docs/design/phase-5/charges.md). */

export { CT, CT_REC, CI, CI_REC, CH, CH_REC, CLIFF_NONE, IRMAA_TIERS, chargeOffset } from "./layout.js";
export { ACA_RULE_SETS, chargeFigureKeys, entryForYear, loadChargeData, rawChargeData, validateChargeData } from "./chargeData.js";
export type { AcaRuleSetId, ChargeData, RawChargeData } from "./chargeData.js";
export { compileChargeLaw, fillChargeTables, ratingAge } from "./compile.js";
export type { ChargeLaw, ChargeSettings, CompileChargeLawOptions, MarketplaceQuote } from "./compile.js";
export { STATE_COLORADO, STATE_MODULES, STATE_NONE, stateModule } from "./state.js";
export type { StateModule, StateRuleSet } from "./state.js";
export { irmaaYearFrom } from "./irmaa.js";
export { marketplaceInto, marketplaceYearInto } from "./aca.js";
export { coloradoInto } from "./co.js";
export { chargesInto } from "./charges.js";
