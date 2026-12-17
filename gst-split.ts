/**
 * Indian GST split: one place that divides an intra-state GST figure into CGST
 * and SGST. CGST always equals SGST; the leftover paisa is a separate "GST
 * rounding" amount that adjusts the document value and is not tax.
 *
 * Integer paise in, integer paise out. No I/O. Regime (CGST+SGST vs IGST), rate
 * and the charged tax T are decided by the caller; this module only splits.
 *
 * Rule (DigiStay PRD-2026-037, decision D4): for a rate bucket with taxable V,
 * rate r and charged tax T, each head = roundHalfUp(|V| × r / 2) when
 * T = round(V × r), otherwise roundHalfUp(|T| / 2); sign follows T. The residue
 * T − 2 × head is −1, 0 or +1 paise per bucket and is never tax.
 * Source: hotel-backend-core `packages/common/src/tax-engine/gst-split.ts` (PR #4263).
 */

export type GstSplitRule = "LEGACY_R1" | "EQUAL_PER_HEAD";

/** BUCKET (default): split the rate bucket once, then share its paise across lines. PER_LINE: every line is its own bucket. */
export type GstSplitAllocation = "BUCKET" | "PER_LINE";

export interface GstSplitLineInput {
  taxablePaise: number;
  chargedTaxPaise: number;
}

export interface GstSplitBucketInput {
  /** Full GST rate of the bucket, e.g. 5 or 18 (CGST and SGST are each half of it). */
  ratePercent: number;
  lines: readonly GstSplitLineInput[];
}

export interface GstSplitLineResult {
  /** CGST paise; SGST is the same. */
  headPaise: number;
  /** chargedTaxPaise − 2 × headPaise: −1, 0 or +1. */
  roundOffPaise: number;
}

export interface GstSplitBucketResult {
  /** Σ line heads: the bucket's CGST paise (SGST is the same). */
  headPaise: number;
  /** Σ line round-offs = bucket chargedTax − 2 × headPaise. */
  roundOffPaise: number;
  lines: GstSplitLineResult[];
}

export class GstSplitInvariantError extends Error {
  constructor(message: string) {
    super(`GST split invariant violated: ${message}`);
    this.name = "GstSplitInvariantError";
  }
}

export function rupeesToPaise(amount: number): number {
  if (!Number.isFinite(amount))
    throw new GstSplitInvariantError(`non-finite amount ${amount}`);
  return Math.round(amount * 100 + (amount >= 0 ? 1e-7 : -1e-7));
}

export function paiseToRupees(paise: number): number {
  return paise / 100;
}

function assertPaise(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new GstSplitInvariantError(
      `${label} must be a safe integer number of paise, got ${value}`,
    );
  }
}

function rateToBasisPoints(ratePercent: number): number {
  if (!Number.isFinite(ratePercent) || ratePercent < 0) {
    throw new GstSplitInvariantError(
      `rate must be a finite non-negative percent, got ${ratePercent}`,
    );
  }
  return Math.round(ratePercent * 100);
}

/** roundHalfUp(numerator / denominator) for numerator ≥ 0, denominator > 0. */
function roundHalfUp(numerator: number, denominator: number): number {
  const doubled = 2 * numerator + denominator;
  if (!Number.isSafeInteger(doubled))
    throw new GstSplitInvariantError("amount too large to split safely");
  return Math.floor(doubled / (2 * denominator));
}

function sign(value: number): 1 | -1 {
  return value < 0 ? -1 : 1;
}

/** Integer paise never leave this module as -0 (it would print as "-0.00"). */
function noNegZero(paise: number): number {
  return paise === 0 ? 0 : paise;
}

/**
 * Head of one bucket (architect decision D-3, value test):
 * if |T| = round(|V| × r), the head is round(|V| × r / 2) so it equals taxable × half-rate;
 * otherwise (overrides, folio carve-outs, inclusive back-computation) it is round(|T| / 2).
 */
function bucketHead(
  taxablePaise: number,
  chargedTaxPaise: number,
  rateBp: number,
): number {
  if (chargedTaxPaise === 0) return 0;
  const absTax = Math.abs(chargedTaxPaise);
  const absTaxable = Math.abs(taxablePaise);
  const computed = roundHalfUp(absTaxable * rateBp, 10_000);
  const head =
    absTax === computed
      ? roundHalfUp(absTaxable * rateBp, 20_000)
      : roundHalfUp(absTax, 2);
  return sign(chargedTaxPaise) * head;
}

function splitOneBucket(
  lines: readonly GstSplitLineInput[],
  rateBp: number,
): GstSplitBucketResult {
  const totalTaxable = lines.reduce((sum, line) => sum + line.taxablePaise, 0);
  const totalTax = lines.reduce((sum, line) => sum + line.chargedTaxPaise, 0);
  const head = bucketHead(totalTaxable, totalTax, rateBp);

  // Each line head is its tax halved toward zero, bumped one paisa away from zero
  // on enough odd lines (in line order) to make the line heads sum to the bucket head.
  const towardZero = lines.map(
    (line) =>
      sign(line.chargedTaxPaise) *
      Math.floor(Math.abs(line.chargedTaxPaise) / 2),
  );
  let remaining = head - towardZero.reduce((sum, value) => sum + value, 0);
  const wantSign = remaining > 0 ? 1 : -1;
  const heads = lines.map((line, index) => {
    const base = towardZero[index] ?? 0;
    const isOdd = Math.abs(line.chargedTaxPaise) % 2 === 1;
    if (remaining !== 0 && isOdd && sign(line.chargedTaxPaise) === wantSign) {
      remaining -= wantSign;
      return base + wantSign;
    }
    return base;
  });
  if (remaining !== 0)
    throw new GstSplitInvariantError(
      "bucket head could not be shared across its lines",
    );

  const result: GstSplitBucketResult = {
    headPaise: noNegZero(head),
    roundOffPaise: noNegZero(totalTax - 2 * head),
    lines: lines.map((line, index) => {
      const lineHead = heads[index] ?? 0;
      return {
        headPaise: noNegZero(lineHead),
        roundOffPaise: noNegZero(line.chargedTaxPaise - 2 * lineHead),
      };
    }),
  };
  return result;
}

/**
 * Split one rate bucket of a GST document (EQUAL_PER_HEAD). Every line gets CGST = SGST =
 * its head; header CGST = Σ line heads; header GST rounding = Σ line round-offs.
 * Throws (fail closed) on bad input or if any invariant fails.
 */
export function splitBucket(
  bucket: GstSplitBucketInput,
  options: { allocation?: GstSplitAllocation } = {},
): GstSplitBucketResult {
  const rateBp = rateToBasisPoints(bucket.ratePercent);
  bucket.lines.forEach((line, index) => {
    assertPaise(line.taxablePaise, `lines[${index}].taxablePaise`);
    assertPaise(line.chargedTaxPaise, `lines[${index}].chargedTaxPaise`);
  });
  if (rateBp === 0) {
    if (bucket.lines.some((line) => line.chargedTaxPaise !== 0)) {
      throw new GstSplitInvariantError("a zero rate cannot carry tax");
    }
    return {
      headPaise: 0,
      roundOffPaise: 0,
      lines: bucket.lines.map(() => ({ headPaise: 0, roundOffPaise: 0 })),
    };
  }

  let result: GstSplitBucketResult;
  if ((options.allocation ?? "BUCKET") === "PER_LINE") {
    const lineResults = bucket.lines.map((line) => {
      const single = splitOneBucket([line], rateBp).lines[0];
      return single ?? { headPaise: 0, roundOffPaise: 0 };
    });
    const headPaise = lineResults.reduce(
      (sum, line) => sum + line.headPaise,
      0,
    );
    const roundOffPaise = lineResults.reduce(
      (sum, line) => sum + line.roundOffPaise,
      0,
    );
    result = {
      headPaise: noNegZero(headPaise),
      roundOffPaise: noNegZero(roundOffPaise),
      lines: lineResults,
    };
  } else {
    result = splitOneBucket(bucket.lines, rateBp);
  }
  assertSplitInvariant(bucket, result, options);
  return result;
}

/**
 * Today's rule (PRD-2026-017 R1), kept only to show documents issued before the
 * change exactly as before: CGST = floor(|T| / 2), SGST takes the odd paisa. Sign-symmetric.
 */
export function legacyR1Split(chargedTaxPaise: number): {
  cgstPaise: number;
  sgstPaise: number;
} {
  assertPaise(chargedTaxPaise, "chargedTaxPaise");
  const cgstPaise = noNegZero(
    sign(chargedTaxPaise) * Math.floor(Math.abs(chargedTaxPaise) / 2),
  );
  return { cgstPaise, sgstPaise: noNegZero(chargedTaxPaise - cgstPaise) };
}

/** Throws GstSplitInvariantError unless the result is a valid split of the bucket. */
export function assertSplitInvariant(
  bucket: GstSplitBucketInput,
  result: GstSplitBucketResult,
  options: { allocation?: GstSplitAllocation } = {},
): void {
  if (result.lines.length !== bucket.lines.length) {
    throw new GstSplitInvariantError(
      `expected ${bucket.lines.length} line results, got ${result.lines.length}`,
    );
  }
  const totalTax = bucket.lines.reduce(
    (sum, line) => sum + line.chargedTaxPaise,
    0,
  );
  let headSum = 0;
  let roundOffSum = 0;
  result.lines.forEach((line, index) => {
    const input = bucket.lines[index];
    if (!input) throw new GstSplitInvariantError(`missing input line ${index}`);
    if (line.roundOffPaise !== input.chargedTaxPaise - 2 * line.headPaise) {
      throw new GstSplitInvariantError(
        `line ${index} round-off does not close its tax`,
      );
    }
    if (Math.abs(line.roundOffPaise) > 1) {
      throw new GstSplitInvariantError(
        `line ${index} round-off ${line.roundOffPaise} exceeds one paisa`,
      );
    }
    headSum += line.headPaise;
    roundOffSum += line.roundOffPaise;
  });
  if (headSum !== result.headPaise)
    throw new GstSplitInvariantError(
      "line heads do not sum to the bucket head",
    );
  if (
    roundOffSum !== result.roundOffPaise ||
    result.roundOffPaise !== totalTax - 2 * result.headPaise
  ) {
    throw new GstSplitInvariantError("round-off does not close the bucket tax");
  }
  const allowed =
    (options.allocation ?? "BUCKET") === "PER_LINE" ? bucket.lines.length : 1;
  if (Math.abs(result.roundOffPaise) > Math.max(allowed, 1)) {
    throw new GstSplitInvariantError(
      `bucket round-off ${result.roundOffPaise} exceeds ${allowed} paise`,
    );
  }
}

// =============================================================================
// SINGLE-LINE ENTRY POINT (CGST+SGST or IGST)
// =============================================================================

/**
 * How the supply is taxed. The caller decides this from the place of supply:
 * lodging and on-premises F&B are always CGST_SGST in the property's state
 * (IGST Act s.12(3)), whatever the guest's state or country. Never derive it
 * by comparing a guest's state with the property's.
 */
export type GstTaxMode = "CGST_SGST" | "IGST";

export interface GstSplitInput {
  /** Taxable value in paise (negative for a refund / credit note). */
  taxablePaise: number;
  /** Full GST rate, e.g. 5 or 18. */
  ratePercent: number;
  taxMode: GstTaxMode;
  /**
   * The tax actually charged, in paise. Pass it when the tax was overridden or
   * carved out of an inclusive price; default round(taxable × rate).
   *
   * Inside a system that has its own tax engine (DigiStay hotel-backend-core:
   * TaxRuleResolverService / TaxComputation), ALWAYS pass the charged tax. The
   * default is for callers with no tax engine, never a second place that
   * decides tax.
   */
  chargedTaxPaise?: number;
}

export interface GstSplitResult {
  /** Charged tax T (paise). */
  taxPaise: number;
  /** CGST paise; always equal to sgstPaise. 0 for IGST. */
  cgstPaise: number;
  sgstPaise: number;
  /** IGST paise: T for IGST, else 0. */
  igstPaise: number;
  /** T − cgst − sgst − igst: −1, 0 or +1. The non-tax "GST rounding" line. */
  roundOffPaise: number;
}

/** round(|taxable| × rate / 100) half-up, sign of taxable. Integer maths, no floats. */
export function gstOnTaxablePaise(taxablePaise: number, ratePercent: number): number {
  assertPaise(taxablePaise, "taxablePaise");
  const rateBp = rateToBasisPoints(ratePercent);
  const abs = roundHalfUp(Math.abs(taxablePaise) * rateBp, 10_000);
  return noNegZero(taxablePaise < 0 ? -abs : abs);
}

/**
 * Split one GST line. IGST: the whole tax on IGST, no rounding line.
 * CGST_SGST: equal heads via {@link splitBucket}, residue on `roundOffPaise`.
 * Invariant (checked): taxPaise === cgstPaise + sgstPaise + igstPaise + roundOffPaise.
 */
export function splitGst(input: GstSplitInput): GstSplitResult {
  const { taxablePaise, ratePercent, taxMode } = input;
  if (taxMode !== "CGST_SGST" && taxMode !== "IGST") {
    throw new GstSplitInvariantError(`unknown taxMode ${String(taxMode)}`);
  }
  let taxPaise =
    input.chargedTaxPaise === undefined
      ? gstOnTaxablePaise(taxablePaise, ratePercent)
      : input.chargedTaxPaise;
  assertPaise(taxPaise, "chargedTaxPaise");
  taxPaise = noNegZero(taxPaise);

  let result: GstSplitResult;
  if (taxMode === "IGST") {
    assertPaise(taxablePaise, "taxablePaise");
    if (rateToBasisPoints(ratePercent) === 0 && taxPaise !== 0) {
      throw new GstSplitInvariantError("a zero rate cannot carry tax");
    }
    result = { taxPaise, cgstPaise: 0, sgstPaise: 0, igstPaise: taxPaise, roundOffPaise: 0 };
  } else {
    const bucket = splitBucket({ ratePercent, lines: [{ taxablePaise, chargedTaxPaise: taxPaise }] });
    result = {
      taxPaise,
      cgstPaise: bucket.headPaise,
      sgstPaise: bucket.headPaise,
      igstPaise: 0,
      roundOffPaise: bucket.roundOffPaise,
    };
  }
  if (result.cgstPaise + result.sgstPaise + result.igstPaise + result.roundOffPaise !== taxPaise) {
    throw new GstSplitInvariantError("split does not add back to the charged tax");
  }
  return result;
}
