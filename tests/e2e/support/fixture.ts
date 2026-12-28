// Deterministic VizTracer 2.0-format trace for the browser suite: one process, one thread, a long top-level Python
// slice (`main`) containing a nested one (`helper`), with source in a project and in a virtualenv under a sensitive
// home folder so the path anonymization flow has something to rewrite. A single thread keeps Perfetto's layout simple enough to click.

export const E2E_PATH_PREFIX = "/home/alice/proj/";
const MAIN_PATH = `${E2E_PATH_PREFIX}app/main.py`;
const HELPER_PATH = "/home/alice/venv/lib/python3.12/site-packages/helper.py";
const MAIN_SOURCE = "from helper import helper\n\n\ndef main():\n    return helper(20) + 1\n";
const HELPER_SOURCE = "def helper(x):\n    return x * 2  # e2e source panel marker\n";

/** Text that appears in Perfetto's Python source panel when either slice is selected. */
export const SOURCE_PANEL = /return (helper\(20\) \+ 1|x \* 2 {2}# e2e source panel marker)/;

export function e2eTrace(): Buffer {
  const main = `main (${MAIN_PATH}:4)`;
  const helper = `helper (${HELPER_PATH}:1)`;
  const trace = {
    traceEvents: [
      { ph: "M", pid: 7001, tid: 7001, name: "process_name", args: { name: "E2EProcess" } },
      { ph: "M", pid: 7001, tid: 7001, name: "thread_name", args: { name: "MainThread" } },
      { pid: 7001, tid: 7001, ts: 1000, dur: 9000, name: main, ph: "X", cat: "FEE" },
      { pid: 7001, tid: 7001, ts: 2000, dur: 2000, name: helper, ph: "X", cat: "FEE" },
    ],
    metadata: {
      viztracer_version: "2.0.0",
      viztracer_overflow: false,
      viztracer_base_time_ns: 1734567890123,
      viztracer_file_info: {
        files: { [MAIN_PATH]: [MAIN_SOURCE, 5], [HELPER_PATH]: [HELPER_SOURCE, 2] },
        functions: { [main]: [MAIN_PATH, 4], [helper]: [HELPER_PATH, 1] },
      },
    },
  };
  return Buffer.from(JSON.stringify(trace));
}
