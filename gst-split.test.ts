import {
  GstSplitInvariantError,
  assertSplitInvariant,
  legacyR1Split,
  paiseToRupees,
  rupeesToPaise,
  splitBucket,
  splitGst,
  gstOnTaxablePaise,
  type GstTaxMode,
  type GstSplitBucketInput,
} from "./gst-split";

/**
 * Ported from hotel-backend-core `packages/common/src/tax-engine/gst-split.spec.ts`
 * (PR #4263), which runs on node:test. This shim keeps every assertion unchanged
 * under Jest, with node:assert/strict semantics (Object.is / deep-strict equality).
 */
const assert = {
  equal: (actual: unknown, expected: unknown, _message?: string) => expect(actual).toBe(expected),
  deepEqual: (actual: unknown, expected: unknown, _message?: string) => expect(actual).toStrictEqual(expected),
  ok: (value: unknown, _message?: string) => expect(value).toBeTruthy(),
  throws: (fn: () => unknown, error: new (...args: never[]) => Error) => expect(fn).toThrow(error),
};


/** Tax a line charges today when nothing overrides it: round(taxable × rate). */
function computedTax(taxablePaise: number, ratePercent: number): number {
  const bp = Math.round(ratePercent * 100);
  const abs = Math.floor((2 * Math.abs(taxablePaise) * bp + 10_000) / 20_000);
  return taxablePaise < 0 ? -abs : abs;
}

function bucketOf(
  ratePercent: number,
  taxables: number[],
): GstSplitBucketInput {
  return {
    ratePercent,
    lines: taxables.map((taxablePaise) => ({
      taxablePaise,
      chargedTaxPaise: computedTax(taxablePaise, ratePercent),
    })),
  };
}

describe("splitBucket: PRD-2026-037 worked examples", () => {
  it("5% room ₹2,000.20: CGST = SGST = ₹50.01, GST rounding −₹0.01", () => {
    const result = splitBucket(bucketOf(5, [200_020]));
    assert.deepEqual(result, {
      headPaise: 5001,
      roundOffPaise: -1,
      lines: [{ headPaise: 5001, roundOffPaise: -1 }],
    });
  });

  it("even tax splits exactly with no rounding (₹1,000 @ 5%)", () => {
    assert.deepEqual(splitBucket(bucketOf(5, [100_000])).lines, [
      { headPaise: 2500, roundOffPaise: 0 },
    ]);
  });

  it("18% ₹8,000.50: heads ₹720.05, rounding −₹0.01", () => {
    const result = splitBucket(bucketOf(18, [800_050]));
    assert.equal(result.headPaise, 72005);
    assert.equal(result.roundOffPaise, -1);
  });

  it("restaurant 18%: thali ₹450.50 + lassi ₹120 share one bucket", () => {
    const result = splitBucket(bucketOf(18, [45_050, 12_000]));
    assert.equal(result.headPaise, 5135);
    assert.equal(result.roundOffPaise, -1);
    assert.deepEqual(result.lines, [
      { headPaise: 4055, roundOffPaise: -1 },
      { headPaise: 1080, roundOffPaise: 0 },
    ]);
  });

  it("rounding can be positive: dosa ₹180.10 + coffee ₹60 @ 5% → +₹0.01", () => {
    const result = splitBucket(bucketOf(5, [18_010, 6_000]));
    assert.equal(result.headPaise, 600);
    assert.equal(result.roundOffPaise, 1);
    assert.deepEqual(result.lines, [
      { headPaise: 450, roundOffPaise: 1 },
      { headPaise: 150, roundOffPaise: 0 },
    ]);
  });

  it("3 nights of ₹2,000.20: paise shared in line order (50.01, 50.01, 50.00), one −₹0.01 overall", () => {
    const result = splitBucket(bucketOf(5, [200_020, 200_020, 200_020]));
    assert.equal(result.headPaise, 15002);
    assert.equal(result.roundOffPaise, -1);
    assert.deepEqual(
      result.lines.map((line) => line.headPaise),
      [5001, 5001, 5000],
    );
  });

  it("two identical lines: header ₹100.01, rounding ₹0.00", () => {
    const result = splitBucket(bucketOf(5, [200_020, 200_020]));
    assert.equal(result.headPaise, 10001);
    assert.equal(result.roundOffPaise, 0);
    assert.deepEqual(result.lines, [
      { headPaise: 5001, roundOffPaise: -1 },
      { headPaise: 5000, roundOffPaise: 1 },
    ]);
  });

  it("PER_LINE allocation rounds each night on its own (fallback mode)", () => {
    const result = splitBucket(bucketOf(5, [200_020, 200_020, 200_020]), {
      allocation: "PER_LINE",
    });
    assert.equal(result.headPaise, 15003);
    assert.equal(result.roundOffPaise, -3);
    assert.ok(
      result.lines.every(
        (line) => line.headPaise === 5001 && line.roundOffPaise === -1,
      ),
    );
  });

  it("smallest case: ₹0.20 @ 5% (tax ₹0.01) → ₹0.01 / ₹0.01 / −₹0.01, never ₹0.00 heads", () => {
    assert.deepEqual(splitBucket(bucketOf(5, [20])).lines, [
      { headPaise: 1, roundOffPaise: -1 },
    ]);
  });

  it("override path: tax not equal to round(taxable × rate) splits the tax itself", () => {
    const result = splitBucket({
      ratePercent: 5,
      lines: [{ taxablePaise: 200_020, chargedTaxPaise: 10_003 }],
    });
    assert.deepEqual(result.lines, [{ headPaise: 5002, roundOffPaise: -1 }]);
  });

  it("refund line mirrors the sale: −₹50.01 / −₹50.01 / +₹0.01", () => {
    assert.deepEqual(splitBucket(bucketOf(5, [-200_020])).lines, [
      { headPaise: -5001, roundOffPaise: 1 },
    ]);
  });

  it("mixed sale and refund in one bucket still closes", () => {
    const result = splitBucket(bucketOf(5, [200_020, -50_000]));
    assert.equal(result.headPaise, 3751);
    assert.equal(result.roundOffPaise, -1);
    assert.deepEqual(result.lines, [
      { headPaise: 5001, roundOffPaise: -1 },
      { headPaise: -1250, roundOffPaise: 0 },
    ]);
  });

  it("decimal rates work (0.25%)", () => {
    const result = splitBucket(bucketOf(0.25, [1_000_100]));
    assert.equal(computedTax(1_000_100, 0.25), 2500);
    assert.deepEqual(result.lines, [{ headPaise: 1250, roundOffPaise: 0 }]);
  });

  it("empty bucket and zero-tax lines split to zero", () => {
    assert.deepEqual(splitBucket({ ratePercent: 5, lines: [] }), {
      headPaise: 0,
      roundOffPaise: 0,
      lines: [],
    });
    assert.deepEqual(
      splitBucket({
        ratePercent: 0,
        lines: [{ taxablePaise: 5000, chargedTaxPaise: 0 }],
      }).lines,
      [{ headPaise: 0, roundOffPaise: 0 }],
    );
  });
});

describe("splitBucket: fails closed on bad input", () => {
  it("rejects fractional paise", () => {
    assert.throws(
      () =>
        splitBucket({
          ratePercent: 5,
          lines: [{ taxablePaise: 100.5, chargedTaxPaise: 5 }],
        }),
      GstSplitInvariantError,
    );
  });
  it("rejects a non-finite or negative rate", () => {
    assert.throws(
      () => splitBucket({ ratePercent: Number.NaN, lines: [] }),
      GstSplitInvariantError,
    );
    assert.throws(
      () => splitBucket({ ratePercent: -5, lines: [] }),
      GstSplitInvariantError,
    );
  });
  it("rejects tax on a zero rate", () => {
    assert.throws(
      () =>
        splitBucket({
          ratePercent: 0,
          lines: [{ taxablePaise: 5000, chargedTaxPaise: 1 }],
        }),
      GstSplitInvariantError,
    );
  });
  it("assertSplitInvariant rejects a split whose round-off exceeds a paisa", () => {
    const bucket = {
      ratePercent: 5,
      lines: [{ taxablePaise: 200_020, chargedTaxPaise: 10_001 }],
    };
    assert.throws(
      () =>
        assertSplitInvariant(bucket, {
          headPaise: 4999,
          roundOffPaise: 3,
          lines: [{ headPaise: 4999, roundOffPaise: 3 }],
        }),
      GstSplitInvariantError,
    );
  });
});

describe("legacyR1Split (documents issued before the change)", () => {
  it("odd paisa goes to SGST, sign-symmetric", () => {
    assert.deepEqual(legacyR1Split(10_001), {
      cgstPaise: 5000,
      sgstPaise: 5001,
    });
    assert.deepEqual(legacyR1Split(-10_001), {
      cgstPaise: -5000,
      sgstPaise: -5001,
    });
    assert.deepEqual(legacyR1Split(10_000), {
      cgstPaise: 5000,
      sgstPaise: 5000,
    });
  });
});

describe("rupees ↔ paise adapters", () => {
  it("round half away from zero despite float tails", () => {
    assert.equal(rupeesToPaise(2.675), 268);
    assert.equal(rupeesToPaise(-2.675), -268);
    assert.equal(rupeesToPaise(1499.6574000000002), 149966);
    assert.equal(paiseToRupees(5001), 50.01);
  });
});

describe("splitBucket: property test", () => {
  it("holds every invariant over 10,000 seeded random buckets", () => {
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
        const taxablePaise =
          Math.floor(next() * 2_000_000) * (next() < 0.1 ? -1 : 1);
        const base = computedTax(taxablePaise, ratePercent);
        const drift = override ? Math.floor(next() * 7) - 3 : 0;
        return { taxablePaise, chargedTaxPaise: base + drift };
      });
      const bucket = { ratePercent, lines };
      for (const allocation of ["BUCKET", "PER_LINE"] as const) {
        const result = splitBucket(bucket, { allocation });
        const totalTax = lines.reduce(
          (sum, line) => sum + line.chargedTaxPaise,
          0,
        );
        assert.equal(result.headPaise * 2 + result.roundOffPaise, totalTax);
        assert.ok(
          result.lines.every((line) => Math.abs(line.roundOffPaise) <= 1),
        );
        if (allocation === "BUCKET") {
          assert.ok(
            Math.abs(result.roundOffPaise) <= 1,
            `bucket round-off ${result.roundOffPaise} at run ${run}`,
          );
          const totalTaxable = lines.reduce(
            (sum, line) => sum + line.taxablePaise,
            0,
          );
          if (
            Math.abs(totalTax) ===
              Math.abs(computedTax(totalTaxable, ratePercent)) &&
            totalTax !== 0
          ) {
            const bp = Math.round(ratePercent * 100);
            const halfRate = Math.floor(
              (2 * Math.abs(totalTaxable) * bp + 20_000) / 40_000,
            );
            assert.equal(
              Math.abs(result.headPaise),
              halfRate,
              `computed-path head at run ${run}`,
            );
          }
        }
      }
    }
  });
});

describe("splitGst: single line, CGST+SGST or IGST", () => {
  it("5% room ₹2,000.20: T ₹100.01 → ₹50.01 / ₹50.01, rounding −₹0.01", () => {
    expect(splitGst({ taxablePaise: 200_020, ratePercent: 5, taxMode: "CGST_SGST" })).toStrictEqual({
      taxPaise: 10_001, cgstPaise: 5_001, sgstPaise: 5_001, igstPaise: 0, roundOffPaise: -1,
    });
  });

  it("even tax has no rounding line (₹1,000 @ 5%)", () => {
    expect(splitGst({ taxablePaise: 100_000, ratePercent: 5, taxMode: "CGST_SGST" })).toStrictEqual({
      taxPaise: 5_000, cgstPaise: 2_500, sgstPaise: 2_500, igstPaise: 0, roundOffPaise: 0,
    });
  });

  it("18% ₹8,000.50: heads ₹720.05, rounding −₹0.01", () => {
    const r = splitGst({ taxablePaise: 800_050, ratePercent: 18, taxMode: "CGST_SGST" });
    expect([r.taxPaise, r.cgstPaise, r.sgstPaise, r.roundOffPaise]).toStrictEqual([144_009, 72_005, 72_005, -1]);
  });

  it("refund mirrors the sale: −₹50.01 / −₹50.01 / +₹0.01", () => {
    const r = splitGst({ taxablePaise: -200_020, ratePercent: 5, taxMode: "CGST_SGST" });
    expect([r.taxPaise, r.cgstPaise, r.sgstPaise, r.roundOffPaise]).toStrictEqual([-10_001, -5_001, -5_001, 1]);
  });

  it("inclusive carve: charged tax passed in is split as given", () => {
    const r = splitGst({ taxablePaise: 200_020, ratePercent: 5, taxMode: "CGST_SGST", chargedTaxPaise: 10_001 });
    expect([r.cgstPaise, r.sgstPaise, r.roundOffPaise]).toStrictEqual([5_001, 5_001, -1]);
  });

  it("override: tax not equal to round(taxable × rate) splits the tax itself", () => {
    const r = splitGst({ taxablePaise: 200_000, ratePercent: 5, taxMode: "CGST_SGST", chargedTaxPaise: 10_001 });
    expect([r.cgstPaise, r.sgstPaise, r.roundOffPaise]).toStrictEqual([5_001, 5_001, -1]);
  });

  it("IGST carries the whole tax and no rounding line", () => {
    expect(splitGst({ taxablePaise: 200_020, ratePercent: 5, taxMode: "IGST" })).toStrictEqual({
      taxPaise: 10_001, cgstPaise: 0, sgstPaise: 0, igstPaise: 10_001, roundOffPaise: 0,
    });
  });

  it("IGST with a supplied tax keeps it exactly", () => {
    expect(splitGst({ taxablePaise: 200_000, ratePercent: 5, taxMode: "IGST", chargedTaxPaise: 10_003 }).igstPaise).toBe(10_003);
  });

  it("gstOnTaxablePaise rounds half up, away from zero", () => {
    expect(gstOnTaxablePaise(10, 5)).toBe(1); // 0.5 paise → 1
    expect(gstOnTaxablePaise(-10, 5)).toBe(-1);
    expect(gstOnTaxablePaise(200_020, 5)).toBe(10_001);
  });

  it("never returns -0 paise (it would print as -0.00)", () => {
    const isPlusZero = (n: number) => Object.is(n, 0);
    expect(isPlusZero(gstOnTaxablePaise(-5, 5))).toBe(true); // -0.25 paise rounds to 0
    expect(isPlusZero(gstOnTaxablePaise(-100, 0))).toBe(true);
    const zeroRateRefund = splitGst({ taxablePaise: -100, ratePercent: 0, taxMode: "CGST_SGST" });
    expect(Object.values(zeroRateRefund).every(isPlusZero)).toBe(true);
    expect(isPlusZero(legacyR1Split(-1).cgstPaise)).toBe(true);
    const tinyRefund = splitGst({ taxablePaise: -5, ratePercent: 5, taxMode: "IGST", chargedTaxPaise: -0 });
    expect(Object.values(tinyRefund).every(isPlusZero)).toBe(true);
    // two -1 paisa refund lines: one gets the head, the other's head must be +0, not -0
    const r = splitBucket({ ratePercent: 5, lines: [
      { taxablePaise: -20, chargedTaxPaise: -1 },
      { taxablePaise: -20, chargedTaxPaise: -1 },
    ] });
    for (const line of r.lines) {
      expect(Object.is(line.headPaise, -0)).toBe(false);
      expect(Object.is(line.roundOffPaise, -0)).toBe(false);
    }
  });

  it("fails closed on bad input", () => {
    expect(() => splitGst({ taxablePaise: 100.5, ratePercent: 5, taxMode: "CGST_SGST" })).toThrow(GstSplitInvariantError);
    expect(() => splitGst({ taxablePaise: 100, ratePercent: 0, taxMode: "IGST", chargedTaxPaise: 5 })).toThrow(GstSplitInvariantError);
    expect(() => splitGst({ taxablePaise: 100, ratePercent: 5, taxMode: "VAT" as never })).toThrow(GstSplitInvariantError);
  });

  it("adds back to T over 10,000 seeded random lines, both modes", () => {
    let seed = 0x5_17_2026;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    for (let i = 0; i < 10_000; i++) {
      const taxablePaise = Math.round((rand() - 0.2) * 5_000_000);
      const ratePercent = [0, 0.25, 5, 12, 18, 28][Math.floor(rand() * 6)] ?? 5;
      const taxMode: GstTaxMode = rand() < 0.8 ? "CGST_SGST" : "IGST";
      const r = splitGst({ taxablePaise, ratePercent, taxMode });
      expect(r.cgstPaise + r.sgstPaise + r.igstPaise + r.roundOffPaise).toBe(r.taxPaise);
      expect(r.cgstPaise).toBe(r.sgstPaise);
      expect(Math.abs(r.roundOffPaise)).toBeLessThanOrEqual(1);
      if (taxMode === "IGST") expect(r.roundOffPaise).toBe(0);
    }
  });
});
