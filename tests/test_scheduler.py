from itertools import combinations

import pytest

from app.config import NODE_CAPACITIES
from app.scheduler import SchedulingPolicy, best_fit, choose_gpu_ids, plan_allocations


def test_best_fit_uses_the_smallest_suitable_node():
    assert best_fit([(1, 2)], {"node-a": 4, "node-b": 2}) == [(1, "node-b")]


def test_best_fit_breaks_ties_by_node_name():
    assert best_fit([(1, 1)], {"node-b": 2, "node-a": 2}) == [(1, "node-a")]


def test_scan_skips_tasks_that_do_not_fit_and_consumes_remaining_space():
    free = {"node-b": 1, "node-a": 2}
    assert best_fit([(1, 3), (2, 1), (3, 2), (4, 1)], free) == [
        (2, "node-b"), (3, "node-a")
    ]
    assert free == {"node-b": 1, "node-a": 2}


@pytest.mark.parametrize(("policy", "expected"), [
    (SchedulingPolicy.FIFO, []),
    (SchedulingPolicy.GREEDY_BACKFILL, [(2, "node-a", (0,)), (3, "node-a", (3,))]),
    (SchedulingPolicy.FAIR_BACKFILL, [(2, "node-a", (3,)), (3, "node-b", (0,))]),
])
def test_blocked_three_card_head_and_two_single_card_followers(policy, expected):
    free = {"node-a": {0, 3}, "node-b": {0, 1}}
    assert plan_allocations([(1, 3), (2, 1), (3, 1)], free, NODE_CAPACITIES, policy) == expected
    assert free == {"node-a": {0, 3}, "node-b": {0, 1}}


def test_fair_backfill_protects_the_first_task_still_waiting_after_a_placement():
    free = {"node-a": {0, 1, 2}, "node-b": {0, 1}}
    assert plan_allocations([(1, 2), (2, 4), (3, 1)], free, NODE_CAPACITIES,
                            SchedulingPolicy.FAIR_BACKFILL) == [(1, "node-b", (0, 1))]


def test_slot_allocation_uses_smallest_contiguous_hole_then_lowest_id():
    # On the four-card node this leaves 0 and 1 contiguous for a later pair.
    assert choose_gpu_ids({0, 1, 3}, 1) == (3,)
    assert choose_gpu_ids({0, 1, 2, 4, 5, 7, 8}, 2) == (4, 5)
    assert choose_gpu_ids({0, 2, 3, 5, 6, 7}, 4) == (0, 5, 6, 7)


def test_slot_allocation_minimizes_the_number_of_runs_for_all_six_slot_layouts():
    def runs(ids):
        return 1 + sum(b != a + 1 for a, b in zip(ids, ids[1:]))

    for size in range(1, 7):
        for layout in combinations(range(6), size):
            for count in range(1, size + 1):
                chosen = choose_gpu_ids(set(layout), count)
                assert tuple(sorted(set(chosen))) == chosen
                assert len(chosen) == count and set(chosen).issubset(layout)
                assert runs(chosen) == min(runs(candidate) for candidate in combinations(layout, count))
