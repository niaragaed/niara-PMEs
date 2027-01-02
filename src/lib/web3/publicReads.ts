// What a page shows about an offering to everybody, whoever looks: the functions of its contracts that
// take no arguments. The hooks ask for these (hooks/useOnChainOffering.ts), and the server reads exactly
// these for all visitors at once (publicState.ts). One that is missing here still works, but it is paid
// from the budget of personal reads, which a visitor can use up.
export const OFFERING_READS = [
  "estado",
  "totalArrecadado",
  "metaMinima",
  "metaMaxima",
  "precoPorCota",
  "prazo",
  "tetoPorInvestidor",
  "taxaBps",
  "recursosLiberados",
  "moeda",
] as const;

/** Of the participation token and of the payment token. */
export const TOKEN_READS = ["decimals", "symbol"] as const;
