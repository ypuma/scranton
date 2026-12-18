"""Compare probe orders under synthetic failure models, not observed flake rates.

The head (A) and restored (B) executions are independent in the probability
model. A second table covers persistent drift. No real user tests are run.
"""
import itertools
import json
import random

from scranton_pipeline.nodes.probe import compare_pair


def decide(order, outcomes):
    calls = []

    def observe(arm):
        calls.append("B" if arm.endswith("restored") else "A")
        return "failed" if outcomes[len(calls) - 1] else "passed"

    if order == "ABBA":
        pair = {"status": "inconclusive"}
        compare_pair(pair, observe)
        promoted = pair["status"] == "demonstrated"
    else:
        promoted = all(observe("control" if arm == "A" else "restored") ==
                       ("passed" if arm == "A" else "failed") for arm in order)
    assert "".join(calls) == order[:len(calls)]
    return int(promoted), len(calls)


def main():
    outcomes = list(itertools.product([False, True], repeat=4))
    rng = random.Random(331)
    orders = ["AB", "ABA", "ABB", "ABBA"]
    decisions = {order: {row: decide(order, row) for row in outcomes} for order in orders}
    rows = []
    for p in [.05, .1, .3, .5]:
        samples = [tuple(rng.random() < p for _ in range(4)) for _ in range(100000)]
        for order, table in decisions.items():
            promotion = cost = 0.0
            for row, (positive, n) in table.items():
                probability = p ** sum(row) * (1 - p) ** (4 - sum(row))
                promotion += positive * probability
                cost += n * probability
            empirical = sum(table[s][0] for s in samples) / len(samples)
            assert abs(empirical - promotion) < .005
            rows.append(dict(order=order, p=p, false_promotion=round(promotion, 6), simulated=empirical,
                             expected_arms=round(cost, 6)))
    drift = {}
    for order, table in decisions.items():
        drift[order] = [table[tuple(i >= j for i in range(4))][0] for j in range(5)]
        assert decide(order, [arm == "B" for arm in order]) == (1, len(order))
        assert decide(order, [False] * 4) == (0, 2)
    assert not any(drift["ABBA"])
    assert [row for row in rows if row["p"] == .1 and row["order"] == "ABBA"][0]["false_promotion"] == .0081
    print(json.dumps({"trials_per_rate": len(samples), "rows": rows, "persistent_failure": drift}, indent=2))


if __name__ == "__main__":
    main()
