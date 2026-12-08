#!/usr/bin/env python3
"""Compare three policies for investing in a small print shop.

The shop starts with 3 coins and 1 worktable. Demand is external: each turn
has 0 to 3 orders, independently and with equal probability. Each table can
fill one order per turn, and each completed order pays 1 coin immediately.
Unfilled orders expire at the end of the turn.

The goal is checked before the first turn and at the end of each turn.
A policy buys at most one table at the start of a turn, using coins on hand.
The new table first produces on the following turn. The total number of
additional tables allowed is 0 for save, 1 for buy_one, and 2 for buy_two.
A run without success by the last turn is a timeout. All policies see the
same sequence of demand in each run.

This is a teaching model. Use observations from the intended game before
using any of these parameters for balance.
"""

import argparse
import random
import statistics
from dataclasses import dataclass
from typing import Dict, Iterable, List, Tuple


START_COINS = 3
START_TABLES = 1
MAX_DEMAND = 3
POLICIES = {"save": 0, "buy_one": 1, "buy_two": 2}


@dataclass(frozen=True)
class Turn:
    number: int
    demand: int
    tables_before: int
    coins_before: int
    bought: int
    coins_after_buy: int
    filled: int
    coins_end: int
    tables_next: int


@dataclass(frozen=True)
class Result:
    success: bool
    turns: int
    coins: int
    history: Tuple[Turn, ...]


def simulate(
    demand: Iterable[int],
    extra_tables: int,
    target: int,
    upgrade_cost: int,
    trace: bool = False,
) -> Result:
    coins = START_COINS
    tables = START_TABLES
    table_limit = START_TABLES + extra_tables
    history: List[Turn] = []
    number = 0

    if coins >= target:
        return Result(True, number, coins, ())

    for number, orders in enumerate(demand, start=1):
        coins_before = coins
        tables_before = tables
        bought = int(tables < table_limit and coins >= upgrade_cost)
        coins_after_buy = coins - bought * upgrade_cost
        filled = min(orders, tables_before)
        coins = coins_after_buy + filled
        tables += bought

        if trace:
            history.append(
                Turn(
                    number=number,
                    demand=orders,
                    tables_before=tables_before,
                    coins_before=coins_before,
                    bought=bought,
                    coins_after_buy=coins_after_buy,
                    filled=filled,
                    coins_end=coins,
                    tables_next=tables,
                )
            )
        if coins >= target:
            return Result(True, number, coins, tuple(history))

    return Result(False, number, coins, tuple(history))


def print_trace(policy: str, result: Result) -> None:
    print(f"\n{policy}: start with {START_COINS} coins and {START_TABLES} table")
    columns = (
        "turn",
        "orders",
        "tables now",
        "start cash",
        "buy",
        "after buy",
        "filled",
        "end cash",
        "next tables",
    )
    widths = (5, 6, 10, 10, 3, 9, 6, 8, 11)
    print("  ".join(f"{column:>{width}}" for column, width in zip(columns, widths)))
    for step in result.history:
        values = (
            step.number,
            step.demand,
            step.tables_before,
            step.coins_before,
            step.bought,
            step.coins_after_buy,
            step.filled,
            step.coins_end,
            step.tables_next,
        )
        print("  ".join(f"{value:>{width}}" for value, width in zip(values, widths)))
    status = "success" if result.success else "timeout"
    print(f"{status} at turn {result.turns}, with {result.coins} coins")


def nonnegative_int(value: str) -> int:
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("must be zero or greater")
    return number


def positive_int(value: str) -> int:
    number = nonnegative_int(value)
    if number == 0:
        raise argparse.ArgumentTypeError("must be greater than zero")
    return number


def main() -> None:
    parser = argparse.ArgumentParser(
        description=(
            "Compare saving and buying up to one or two additional tables. "
            "A policy buys at most one table per turn. New tables produce from the next turn."
        ),
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--seed", type=int, default=42, help="seed for shared demand sequences")
    parser.add_argument("--runs", type=positive_int, default=1000, help="shared scenarios to run")
    parser.add_argument("--turns", type=nonnegative_int, default=16, help="maximum turns per scenario")
    parser.add_argument("--target", type=nonnegative_int, default=15, help="coin balance needed to succeed")
    parser.add_argument("--upgrade-cost", type=positive_int, default=3, help="coin cost of one table")
    parser.add_argument("--trace", action="store_true", help="show the first scenario for every policy")
    args = parser.parse_args()

    print(
        f"Print shop | seed={args.seed} | runs={args.runs} | turns={args.turns} "
        f"| target={args.target} coins | table cost={args.upgrade_cost} coins"
    )
    rng = random.Random(args.seed)
    success_turns: Dict[str, List[int]] = {policy: [] for policy in POLICIES}
    for run in range(args.runs):
        demand = tuple(rng.randrange(MAX_DEMAND + 1) for _ in range(args.turns))
        show_trace = args.trace and run == 0
        if show_trace:
            demand_text = ", ".join(map(str, demand)) or "(no turns)"
            print(f"First scenario demand by turn: {demand_text}")
        for policy, extra_tables in POLICIES.items():
            result = simulate(demand, extra_tables, args.target, args.upgrade_cost, show_trace)
            if result.success:
                success_turns[policy].append(result.turns)
            if show_trace:
                print_trace(policy, result)

    print(f"\n{'Policy':<8}  {'Successes':>20}  {'Timeouts':>20}  {'Median turns on success':>23}")
    for policy, completed in success_turns.items():
        successes = len(completed)
        timeouts = args.runs - successes
        success_text = f"{successes}/{args.runs} ({successes / args.runs:.1%})"
        timeout_text = f"{timeouts}/{args.runs} ({timeouts / args.runs:.1%})"
        median_text = f"{statistics.median(completed):g}" if completed else "-"
        print(f"{policy:<8}  {success_text:>20}  {timeout_text:>20}  {median_text:>23}")


if __name__ == "__main__":
    main()
