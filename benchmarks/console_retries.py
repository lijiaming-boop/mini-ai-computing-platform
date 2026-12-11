"""Replay ambiguous submissions and out-of-order detail responses in headless Chromium."""
from console_fixture import console


def main():
    with console() as page:
        result = page.evaluate("""async () => {
          const network = window.fetch;
          const baseline = state.overview.tasks[0];
          const event = {preventDefault() {}};
          let stable = 0, current = 0, preserved = 0;
          const start = performance.now();
          const response = (body, status = 200) => new Response(JSON.stringify(body), {
            status, headers: {"Content-Type": "application/json"}
          });
          for (let i = 0; i < 40; i++) {
            const keys = [];
            const draft = "next-" + i;
            window.fetch = async (url, options) => {
              if (url !== "/api/tasks") return network(url, options);
              keys.push(options.headers["Idempotency-Key"]);
              if (keys.length < 3) throw new TypeError("response lost");
              els.nameInput.value = draft;
              return response(baseline, 201);
            };
            for (const name of ["A"+i, "B"+i, "A"+i]) {
              els.nameInput.value = name;
              await handleSubmit(event);
            }
            if (keys[0] === keys[2] && keys[0] !== keys[1]) stable++;
            if (els.nameInput.value === draft) preserved++;
            const pending = [];
            window.fetch = (url, options) => url === "/api/tasks/1"
              ? new Promise(resolve => pending.push(resolve)) : network(url, options);
            const older = openTaskDetail(1), newer = openTaskDetail(1);
            pending[1](response(baseline));
            await newer;
            pending[0](response({...baseline, name:"stale"}));
            await older;
            if (els.detailTitle.textContent.includes(baseline.name)) current++;
            els.detailDialog.close();
          }
          window.fetch = network;
          return {rounds:40, same_retry_key:stable, preserved_draft:preserved,
                  latest_detail:current, elapsed_ms:Math.round(performance.now()-start)};
        }""")
        print(result)


if __name__ == "__main__":
    main()
