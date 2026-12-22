/// <reference lib="webworker" />
// Browser Web Worker hosting packages/scrubber (PLAN §15). All trace bytes stay inside this worker.
import type { ScrubberRequest } from "@vt/contracts";
import { createScrubberWorkerHandler } from "@vt/scrubber";

const handle = createScrubberWorkerHandler();
const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<ScrubberRequest>) => {
  void handle(event.data, (res) => scope.postMessage(res));
};
