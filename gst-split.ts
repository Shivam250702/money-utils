/**
 * Indian intra-state GST: divide a charged GST amount into CGST and SGST so that
 * CGST always equals SGST. A tax with an odd number of paise cannot split evenly,
 * so the leftover paisa becomes a separate "GST rounding" amount (−₹0.01, ₹0.00 or
 * +₹0.01 per line) that adjusts the document value and is not tax. The charged
 * tax itself never changes.
 *
 * Integer paise in, integer paise out; no floating-point money and no I/O. The
 * tax rate and the charged tax are decided by the caller; this module only splits.
 *
 * @example
 * // ₹2,000.20 at 5%: tax ₹100.01 → CGST ₹50.01, SGST ₹50.01, GST rounding −₹0.01
 * splitBucket({ ratePercent: 5, lines: [{ taxablePaise: 200020, chargedTaxPaise: 10001 }] });
 * // { headPaise: 5001, roundOffPaise: -1, lines: [{ headPaise: 5001, roundOffPaise: -1 }] }
 */

/**
 * EQUAL_PER_HEAD: CGST = SGST per line, leftover paisa as GST rounding.
 * LEGACY_R1: CGST = floor(tax / 2), SGST takes the odd paisa (for re-showing older documents).
 */
export type GstSplitRule = 'LEGACY_R1' | 'EQUAL_PER_HEAD';

/** BUCKET (default): split the rate bucket once, then share its paise across lines. PER_LINE: every line is its own bucket. */
export type GstSplitAllocation = 'BUCKET' | 'PER_LINE';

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
        this.name = 'GstSplitInvariantError';
    }
}

/** Rupees → integer paise, rounding half away from zero despite float tails (2.675 → 268). */
export function rupeesToPaise(amount: number): number {
    if (!Number.isFinite(amount)) throw new GstSplitInvariantError(`non-finite amount ${amount}`);
    return Math.round(amount * 100 + (amount >= 0 ? 1e-7 : -1e-7));
}

export function paiseToRupees(paise: number): number {
    return paise / 100;
}

function assertPaise(value: number, label: string): void {
    if (!Number.isSafeInteger(value)) {
        throw new GstSplitInvariantError(`${label} must be a safe integer number of paise, got ${value}`);
    }
}

function rateToBasisPoints(ratePercent: number): number {
    if (!Number.isFinite(ratePercent) || ratePercent < 0) {
        throw new GstSplitInvariantError(`rate must be a finite non-negative percent, got ${ratePercent}`);
    }
    return Math.round(ratePercent * 100);
}

/** roundHalfUp(numerator / denominator) for numerator ≥ 0, denominator > 0. */
function roundHalfUp(numerator: number, denominator: number): number {
    const doubled = 2 * numerator + denominator;
    if (!Number.isSafeInteger(doubled)) throw new GstSplitInvariantError('amount too large to split safely');
    return Math.floor(doubled / (2 * denominator));
}

function sign(value: number): 1 | -1 {
    return value < 0 ? -1 : 1;
}

/**
 * Head of one bucket (value test): if |T| = round(|V| × r), the head is
 * round(|V| × r / 2), so it equals taxable × half-rate; otherwise (a tax that was
 * overridden, carved out of a folio or back-computed from an inclusive price) it is
 * round(|T| / 2).
 */
function bucketHead(taxablePaise: number, chargedTaxPaise: number, rateBp: number): number {
    if (chargedTaxPaise === 0) return 0;
    const absTax = Math.abs(chargedTaxPaise);
    const absTaxable = Math.abs(taxablePaise);
    const computed = roundHalfUp(absTaxable * rateBp, 10_000);
    const head = absTax === computed ? roundHalfUp(absTaxable * rateBp, 20_000) : roundHalfUp(absTax, 2);
    return sign(chargedTaxPaise) * head;
}

function splitOneBucket(lines: readonly GstSplitLineInput[], rateBp: number): GstSplitBucketResult {
    const totalTaxable = lines.reduce((sum, line) => sum + line.taxablePaise, 0);
    const totalTax = lines.reduce((sum, line) => sum + line.chargedTaxPaise, 0);
    const head = bucketHead(totalTaxable, totalTax, rateBp);

    // Each line head is its tax halved toward zero, bumped one paisa away from zero
    // on enough odd lines (in line order) to make the line heads sum to the bucket head.
    const towardZero = lines.map((line) => sign(line.chargedTaxPaise) * Math.floor(Math.abs(line.chargedTaxPaise) / 2));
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
    if (remaining !== 0) throw new GstSplitInvariantError('bucket head could not be shared across its lines');

    return {
        headPaise: head,
        roundOffPaise: totalTax - 2 * head,
        lines: lines.map((line, index) => {
            const lineHead = heads[index] ?? 0;
            return { headPaise: lineHead, roundOffPaise: line.chargedTaxPaise - 2 * lineHead };
        }),
    };
}

/**
 * Split one rate bucket of a GST document (EQUAL_PER_HEAD). Every line gets
 * CGST = SGST = its head; header CGST = Σ line heads; header GST rounding = Σ line
 * round-offs. Throws GstSplitInvariantError (fails closed) on bad input or if any
 * invariant fails.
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
            throw new GstSplitInvariantError('a zero rate cannot carry tax');
        }
        return {
            headPaise: 0,
            roundOffPaise: 0,
            lines: bucket.lines.map(() => ({ headPaise: 0, roundOffPaise: 0 })),
        };
    }

    let result: GstSplitBucketResult;
    if ((options.allocation ?? 'BUCKET') === 'PER_LINE') {
        const lineResults = bucket.lines.map((line) => {
            const single = splitOneBucket([line], rateBp).lines[0];
            return single ?? { headPaise: 0, roundOffPaise: 0 };
        });
        result = {
            headPaise: lineResults.reduce((sum, line) => sum + line.headPaise, 0),
            roundOffPaise: lineResults.reduce((sum, line) => sum + line.roundOffPaise, 0),
            lines: lineResults,
        };
    } else {
        result = splitOneBucket(bucket.lines, rateBp);
    }
    assertSplitInvariant(bucket, result, options);
    return result;
}

export interface GstSplitRatedLine extends GstSplitLineInput {
    /** The line's full GST rate, e.g. 5 or 18. */
    ratePercent: number;
}

/**
 * A whole document: groups the lines by rate, splits each bucket with
 * `splitBucket`, and returns one result per line in input order.
 */
export function splitByRate(
    lines: readonly GstSplitRatedLine[],
    options: { allocation?: GstSplitAllocation } = {},
): GstSplitLineResult[] {
    const byRate = new Map<number, number[]>();
    lines.forEach((line, index) => {
        const bp = rateToBasisPoints(line.ratePercent);
        const bucket = byRate.get(bp) ?? [];
        bucket.push(index);
        byRate.set(bp, bucket);
    });
    const results: GstSplitLineResult[] = new Array(lines.length);
    for (const [bp, indexes] of byRate) {
        const split = splitBucket(
            {
                ratePercent: bp / 100,
                lines: indexes.map((index) => {
                    const line = lines[index]!;
                    return { taxablePaise: line.taxablePaise, chargedTaxPaise: line.chargedTaxPaise };
                }),
            },
            options,
        );
        indexes.forEach((index, i) => {
            results[index] = split.lines[i]!;
        });
    }
    return results;
}

/**
 * Today's common rule, kept only to show documents issued under it exactly as
 * before: CGST = floor(|T| / 2), SGST takes the odd paisa. Sign-symmetric.
 */
export function legacyR1Split(chargedTaxPaise: number): { cgstPaise: number; sgstPaise: number } {
    assertPaise(chargedTaxPaise, 'chargedTaxPaise');
    const cgstPaise = sign(chargedTaxPaise) * Math.floor(Math.abs(chargedTaxPaise) / 2);
    return { cgstPaise, sgstPaise: chargedTaxPaise - cgstPaise };
}

/** Throws GstSplitInvariantError unless the result is a valid split of the bucket. */
export function assertSplitInvariant(
    bucket: GstSplitBucketInput,
    result: GstSplitBucketResult,
    options: { allocation?: GstSplitAllocation } = {},
): void {
    if (result.lines.length !== bucket.lines.length) {
        throw new GstSplitInvariantError(`expected ${bucket.lines.length} line results, got ${result.lines.length}`);
    }
    const totalTax = bucket.lines.reduce((sum, line) => sum + line.chargedTaxPaise, 0);
    let headSum = 0;
    let roundOffSum = 0;
    result.lines.forEach((line, index) => {
        const input = bucket.lines[index];
        if (!input) throw new GstSplitInvariantError(`missing input line ${index}`);
        if (line.roundOffPaise !== input.chargedTaxPaise - 2 * line.headPaise) {
            throw new GstSplitInvariantError(`line ${index} round-off does not close its tax`);
        }
        if (Math.abs(line.roundOffPaise) > 1) {
            throw new GstSplitInvariantError(`line ${index} round-off ${line.roundOffPaise} exceeds one paisa`);
        }
        headSum += line.headPaise;
        roundOffSum += line.roundOffPaise;
    });
    if (headSum !== result.headPaise) throw new GstSplitInvariantError('line heads do not sum to the bucket head');
    if (roundOffSum !== result.roundOffPaise || result.roundOffPaise !== totalTax - 2 * result.headPaise) {
        throw new GstSplitInvariantError('round-off does not close the bucket tax');
    }
    const allowed = (options.allocation ?? 'BUCKET') === 'PER_LINE' ? bucket.lines.length : 1;
    if (Math.abs(result.roundOffPaise) > Math.max(allowed, 1)) {
        throw new GstSplitInvariantError(`bucket round-off ${result.roundOffPaise} exceeds ${allowed} paise`);
    }
}
