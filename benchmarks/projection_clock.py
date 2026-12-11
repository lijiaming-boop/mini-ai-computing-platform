"""Measure the unchanged snapshot path in headless Chromium. Requires Playwright."""
from statistics import median

from console_fixture import console


def main():
    with console(queued=48) as page:
        results = page.evaluate("""() => {
          const original = M.simulateSchedule;
          let calls = 0;
          M.simulateSchedule = (...args) => { calls++; return original(...args); };
          for (let i = 0; i < 20; i++) tick();
          const results = [];
          for (let round = 0; round < 7; round++) {
            calls = 0;
            const start = performance.now();
            for (let i = 0; i < 180; i++) tick();
            results.push({ms: performance.now() - start, calls});
          }
          return results;
        }""")
        print("tasks=54 queued=48 ticks=180 rounds=7",
              "median_ms=", round(median(r["ms"] for r in results), 2),
              "model_calls_per_round=", [r["calls"] for r in results])


if __name__ == "__main__":
    main()
