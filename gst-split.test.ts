import {
    GstSplitInvariantError,
    assertSplitInvariant,
    legacyR1Split,
    paiseToRupees,
    rupeesToPaise,
    splitBucket,
    splitByRate,
    type GstSplitBucketInput,
} from './gst-split';

/** Tax a line charges when nothing overrides it: round(taxable × rate). */
function computedTax(taxablePaise: number, ratePercent: number): number {
    const bp = Math.round(ratePercent * 100);
    const abs = Math.floor((2 * Math.abs(taxablePaise) * bp + 10_000) / 20_000);
    return taxablePaise < 0 ? -abs : abs;
}

function bucketOf(ratePercent: number, taxables: number[]): GstSplitBucketInput {
    return {
        ratePercent,
        lines: taxables.map((taxablePaise) => ({
            taxablePaise,
            chargedTaxPaise: computedTax(taxablePaise, ratePercent),
        })),
    };
}

describe('splitBucket: worked examples', () => {
    test('5% room ₹2,000.20: CGST = SGST = ₹50.01, GST rounding −₹0.01', () => {
        expect(splitBucket(bucketOf(5, [200_020]))).toEqual({
            headPaise: 5001,
            roundOffPaise: -1,
            lines: [{ headPaise: 5001, roundOffPaise: -1 }],
        });
    });

    test('even tax splits exactly with no rounding (₹1,000 @ 5%)', () => {
        expect(splitBucket(bucketOf(5, [100_000])).lines).toEqual([{ headPaise: 2500, roundOffPaise: 0 }]);
    });

    test('18% ₹8,000.50: heads ₹720.05, rounding −₹0.01', () => {
        const result = splitBucket(bucketOf(18, [800_050]));
        expect(result.headPaise).toBe(72005);
        expect(result.roundOffPaise).toBe(-1);
    });

    test('restaurant 18%: thali ₹450.50 + lassi ₹120 share one bucket', () => {
        const result = splitBucket(bucketOf(18, [45_050, 12_000]));
        expect(result.headPaise).toBe(5135);
        expect(result.roundOffPaise).toBe(-1);
        expect(result.lines).toEqual([
            { headPaise: 4055, roundOffPaise: -1 },
            { headPaise: 1080, roundOffPaise: 0 },
        ]);
    });

    test('rounding can be positive: dosa ₹180.10 + coffee ₹60 @ 5% → +₹0.01', () => {
        const result = splitBucket(bucketOf(5, [18_010, 6_000]));
        expect(result.headPaise).toBe(600);
        expect(result.roundOffPaise).toBe(1);
        expect(result.lines).toEqual([
            { headPaise: 450, roundOffPaise: 1 },
            { headPaise: 150, roundOffPaise: 0 },
        ]);
    });

    test('3 nights of ₹2,000.20: paise shared in line order (50.01, 50.01, 50.00), one −₹0.01 overall', () => {
        const result = splitBucket(bucketOf(5, [200_020, 200_020, 200_020]));
        expect(result.headPaise).toBe(15002);
        expect(result.roundOffPaise).toBe(-1);
        expect(result.lines.map((line) => line.headPaise)).toEqual([5001, 5001, 5000]);
    });

    test('two identical lines: header ₹100.01, rounding ₹0.00', () => {
        const result = splitBucket(bucketOf(5, [200_020, 200_020]));
        expect(result.headPaise).toBe(10001);
        expect(result.roundOffPaise).toBe(0);
        expect(result.lines).toEqual([
            { headPaise: 5001, roundOffPaise: -1 },
            { headPaise: 5000, roundOffPaise: 1 },
        ]);
    });

    test('PER_LINE allocation rounds each line on its own', () => {
        const result = splitBucket(bucketOf(5, [200_020, 200_020, 200_020]), { allocation: 'PER_LINE' });
        expect(result.headPaise).toBe(15003);
        expect(result.roundOffPaise).toBe(-3);
        expect(result.lines.every((line) => line.headPaise === 5001 && line.roundOffPaise === -1)).toBe(true);
    });

    test('smallest case: ₹0.20 @ 5% (tax ₹0.01) → ₹0.01 / ₹0.01 / −₹0.01, never ₹0.00 heads', () => {
        expect(splitBucket(bucketOf(5, [20])).lines).toEqual([{ headPaise: 1, roundOffPaise: -1 }]);
    });

    test('override path: a tax not equal to round(taxable × rate) splits the tax itself', () => {
        const result = splitBucket({ ratePercent: 5, lines: [{ taxablePaise: 200_020, chargedTaxPaise: 10_003 }] });
        expect(result.lines).toEqual([{ headPaise: 5002, roundOffPaise: -1 }]);
    });

    test('a refund line mirrors the sale: −₹50.01 / −₹50.01 / +₹0.01', () => {
        expect(splitBucket(bucketOf(5, [-200_020])).lines).toEqual([{ headPaise: -5001, roundOffPaise: 1 }]);
    });

    test('mixed sale and refund in one bucket still closes', () => {
        const result = splitBucket(bucketOf(5, [200_020, -50_000]));
        expect(result.headPaise).toBe(3751);
        expect(result.roundOffPaise).toBe(-1);
        expect(result.lines).toEqual([
            { headPaise: 5001, roundOffPaise: -1 },
            { headPaise: -1250, roundOffPaise: 0 },
        ]);
    });

    test('decimal rates work (0.25%)', () => {
        expect(computedTax(1_000_100, 0.25)).toBe(2500);
        expect(splitBucket(bucketOf(0.25, [1_000_100])).lines).toEqual([{ headPaise: 1250, roundOffPaise: 0 }]);
    });

    test('empty bucket and zero-tax lines split to zero', () => {
        expect(splitBucket({ ratePercent: 5, lines: [] })).toEqual({ headPaise: 0, roundOffPaise: 0, lines: [] });
        expect(
            splitBucket({ ratePercent: 0, lines: [{ taxablePaise: 5000, chargedTaxPaise: 0 }] }).lines,
        ).toEqual([{ headPaise: 0, roundOffPaise: 0 }]);
    });
});

describe('splitByRate', () => {
    test('buckets by rate and returns one result per line in input order', () => {
        const results = splitByRate([
            { ratePercent: 5, taxablePaise: 200_020, chargedTaxPaise: 10_001 },
            { ratePercent: 18, taxablePaise: 100_000, chargedTaxPaise: 18_000 },
            { ratePercent: 5, taxablePaise: 200_020, chargedTaxPaise: 10_001 },
        ]);
        expect(results).toEqual([
            { headPaise: 5001, roundOffPaise: -1 },
            { headPaise: 9000, roundOffPaise: 0 },
            { headPaise: 5000, roundOffPaise: 1 },
        ]);
    });

    test('an empty document splits to nothing', () => {
        expect(splitByRate([])).toEqual([]);
    });
});

describe('splitBucket: fails closed on bad input', () => {
    test('rejects fractional paise', () => {
        expect(() =>
            splitBucket({ ratePercent: 5, lines: [{ taxablePaise: 100.5, chargedTaxPaise: 5 }] }),
        ).toThrow(GstSplitInvariantError);
    });

    test('rejects a non-finite or negative rate', () => {
        expect(() => splitBucket({ ratePercent: Number.NaN, lines: [] })).toThrow(GstSplitInvariantError);
        expect(() => splitBucket({ ratePercent: -5, lines: [] })).toThrow(GstSplitInvariantError);
    });

    test('rejects tax on a zero rate', () => {
        expect(() =>
            splitBucket({ ratePercent: 0, lines: [{ taxablePaise: 5000, chargedTaxPaise: 1 }] }),
        ).toThrow(GstSplitInvariantError);
    });

    test('assertSplitInvariant rejects a split whose round-off exceeds a paisa', () => {
        const bucket = { ratePercent: 5, lines: [{ taxablePaise: 200_020, chargedTaxPaise: 10_001 }] };
        expect(() =>
            assertSplitInvariant(bucket, {
                headPaise: 4999,
                roundOffPaise: 3,
                lines: [{ headPaise: 4999, roundOffPaise: 3 }],
            }),
        ).toThrow(GstSplitInvariantError);
    });
});

describe('legacyR1Split', () => {
    test('odd paisa goes to SGST, sign-symmetric', () => {
        expect(legacyR1Split(10_001)).toEqual({ cgstPaise: 5000, sgstPaise: 5001 });
        expect(legacyR1Split(-10_001)).toEqual({ cgstPaise: -5000, sgstPaise: -5001 });
        expect(legacyR1Split(10_000)).toEqual({ cgstPaise: 5000, sgstPaise: 5000 });
    });
});

describe('rupees ↔ paise adapters', () => {
    test('round half away from zero despite float tails', () => {
        expect(rupeesToPaise(2.675)).toBe(268);
        expect(rupeesToPaise(-2.675)).toBe(-268);
        expect(rupeesToPaise(1499.6574000000002)).toBe(149966);
        expect(paiseToRupees(5001)).toBe(50.01);
    });
});

describe('splitBucket: property test', () => {
    test('holds every invariant over 10,000 seeded random buckets', () => {
        let seed = 0x2026_037;
        const next = () => {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
            return seed / 2_147_483_648;
        };
        const rates = [5, 12, 18, 28, 0.25, 3];
        for (let run = 0; run < 10_000; run += 1) {
            const ratePercent = rates[Math.floor(next() * rates.length)] ?? 5;
            const lineCount = 1 + Math.floor(next() * 6);
            const override = next() < 0.3;
            const lines = Array.from({ length: lineCount }, () => {
                const taxablePaise = Math.floor(next() * 2_000_000) * (next() < 0.1 ? -1 : 1);
                const base = computedTax(taxablePaise, ratePercent);
                const drift = override ? Math.floor(next() * 7) - 3 : 0;
                return { taxablePaise, chargedTaxPaise: base + drift };
            });
            const bucket = { ratePercent, lines };
            for (const allocation of ['BUCKET', 'PER_LINE'] as const) {
                const result = splitBucket(bucket, { allocation });
                const totalTax = lines.reduce((sum, line) => sum + line.chargedTaxPaise, 0);
                expect(result.headPaise * 2 + result.roundOffPaise).toBe(totalTax);
                expect(result.lines.every((line) => Math.abs(line.roundOffPaise) <= 1)).toBe(true);
                if (allocation === 'BUCKET') {
                    expect(Math.abs(result.roundOffPaise)).toBeLessThanOrEqual(1);
                    const totalTaxable = lines.reduce((sum, line) => sum + line.taxablePaise, 0);
                    if (Math.abs(totalTax) === Math.abs(computedTax(totalTaxable, ratePercent)) && totalTax !== 0) {
                        const bp = Math.round(ratePercent * 100);
                        const halfRate = Math.floor((2 * Math.abs(totalTaxable) * bp + 20_000) / 40_000);
                        expect(Math.abs(result.headPaise)).toBe(halfRate);
                    }
                }
            }
        }
    });
});
