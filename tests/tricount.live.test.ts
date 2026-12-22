import { describe, expect, it } from "vitest";
import { fetchLiveRate } from "../src/fx.js";
import { createMemoryStore } from "../src/store.js";
import { computeBalances, splitAmountExact, TricountClient } from "../src/tricount.js";

describe("Live TypeScript Tricount + FX smoke test", () => {
  it("fetches live CNY->SGD rate and logs + deletes a native multi-currency CNY expense on a throwaway SGD Tricount", async () => {
    const rate = await fetchLiveRate("CNY", "SGD");
    expect(rate).toBeGreaterThan(0.05);
    expect(rate).toBeLessThan(0.5);

    const store = createMemoryStore();
    const client = new TricountClient(store);

    const key = await client.createRegistry("TS Bot Live Smoke", "SGD", ["Alice", "Bob"]);
    try {
      const group = await client.getTricount(key);
      expect(group.currency).toBe("SGD");
      expect(group.members).toEqual(["Alice", "Bob"]);

      const inputAmount = 100;
      const baseAmount = Number((inputAmount * rate).toFixed(2));
      const inShares = splitAmountExact(inputAmount, [1, 1], "CNY");
      const baseShares = splitAmountExact(baseAmount, [1, 1], "SGD");

      const entryId = await client.createExpense({
        group,
        description: "Harbin dumplings",
        paidBy: "Alice",
        inputCurrency: "CNY",
        inputAmount,
        baseAmount,
        exchangeRate: rate,
        sharesInput: { Alice: inShares[0], Bob: inShares[1] },
        sharesBase: { Alice: baseShares[0], Bob: baseShares[1] },
        category: "FOOD_AND_DRINK",
      });
      expect(entryId).toBeGreaterThan(0);

      const updated = await client.getTricount(key);
      expect(updated.entries).toHaveLength(1);
      expect(updated.entries[0].currency).toBe("CNY");
      expect(updated.entries[0].amount).toBe(100);
      expect(updated.entries[0].registryCurrency).toBe("SGD");
      expect(updated.entries[0].amountRegistry).toBeCloseTo(baseAmount, 2);

      const balances = computeBalances(updated);
      expect(balances.Alice).toBeCloseTo(baseShares[1], 2);
      expect(balances.Bob).toBeCloseTo(-baseShares[1], 2);

      await client.deleteEntry(updated, entryId);
      const afterDelete = await client.getTricount(key);
      expect(afterDelete.entries).toHaveLength(0);
    } finally {
      const latest = await client.getTricount(key);
      await client.deleteRegistry(latest);
    }
  }, 30_000);
});
