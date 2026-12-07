"""Deterministic dispatch replay. Run pytest -q -s tests/test_scheduler_workloads.py for results."""
from dataclasses import dataclass

import pytest

from app.config import NODE_CAPACITIES
from app.scheduler import SchedulingPolicy, plan_allocations


@dataclass(frozen=True)
class Job:
    arrival: int
    cards: int
    duration: int


def replay(jobs: list[Job], policy: SchedulingPolicy) -> dict[int, int]:
    """Batch completions and arrivals at each tick, then run the production planner."""
    starts = {}
    queue = []
    active = {}
    tick = 0
    # Even a serial schedule finishes within this horizon after the last arrival.
    deadline = max(job.arrival for job in jobs) + sum(job.duration for job in jobs)
    while len(starts) < len(jobs):
        assert tick <= deadline, f"{policy} stopped making progress"
        active = {slot: end for slot, end in active.items() if end > tick}
        queue.extend(i for i, job in enumerate(jobs) if job.arrival == tick)
        free = {
            node: {i for i in range(capacity) if (node, i) not in active}
            for node, capacity in NODE_CAPACITIES.items()
        }
        placements = plan_allocations(((i, jobs[i].cards) for i in queue), free, NODE_CAPACITIES, policy)
        for i, node, slots in placements:
            assert i not in starts and len(slots) == jobs[i].cards
            starts[i] = tick
            for slot in slots:
                assert 0 <= slot < NODE_CAPACITIES[node] and (node, slot) not in active
                active[node, slot] = tick + jobs[i].duration
        queue = [i for i in queue if i not in starts]
        tick += 1
    return {i: start - jobs[i].arrival for i, start in starts.items()}


@pytest.mark.parametrize(("policy", "expected_waits"), [
    (SchedulingPolicy.FIFO, (4, 4, 6)),
    (SchedulingPolicy.GREEDY_BACKFILL, (15, 0, 2)),
    (SchedulingPolicy.FAIR_BACKFILL, (4, 0, 4)),
])
def test_four_card_job_under_sustained_single_card_arrivals(policy, expected_waits):
    jobs = [Job(0, 3, 5), Job(1, 4, 3)]
    jobs.extend(Job(tick, 1, 3) for tick in range(1, 13) for _ in range(2))
    waits = replay(jobs, policy)
    longest_single_wait = max(waits[i] for i, job in enumerate(jobs) if job.cards == 1)
    print(f"{policy.value}: four_card_wait={waits[1]}, first_single_wait={waits[2]}, "
          f"max_single_wait={longest_single_wait}")
    assert (waits[1], waits[2], longest_single_wait) == expected_waits


@pytest.mark.parametrize("policy", SchedulingPolicy)
def test_single_card_job_under_sustained_four_card_arrivals(policy):
    jobs = [Job(0, 4, 6), Job(0, 1, 4), Job(1, 4, 2), Job(2, 1, 1)]
    jobs.extend(Job(tick, 4, 2) for tick in range(2, 13))
    waits = replay(jobs, policy)
    print(f"{policy.value}: single_card_wait={waits[3]}")
    assert waits[3] == (4 if policy == SchedulingPolicy.FIFO else 0)
