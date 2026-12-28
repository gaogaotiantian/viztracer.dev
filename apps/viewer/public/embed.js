// Child side of the local zero-upload protocol (PLAN §14.4). No inline config, no eval, no dependencies.
(() => {
  var CACHE_NAME = "cached_traces";
  var PERFETTO_SRC = "/perfetto/#!/viewer";
  // Perfetto forwards each stream chunk to its trace processor as one RPC message and rejects those over 64 MiB.
  var CHUNK_BYTES = 32 * 1024 * 1024;
  var meta = document.querySelector('meta[name="vt-app-origin"]');
  var appOrigin = meta ? meta.getAttribute("content") : "";
  var root = document.getElementById("vt-root");
  var frame = null;
  var used = false; // Perfetto stops listening for postMessage traces after the first open.

  function clearCache() {
    // Perfetto may stash opened buffers in Cache Storage; this page must leave nothing behind.
    if (typeof caches === "undefined") return Promise.resolve();
    return caches.delete(CACHE_NAME).catch(() => false);
  }

  function mount() {
    if (frame) frame.remove();
    frame = document.createElement("iframe");
    frame.setAttribute("title", "Trace viewer");
    frame.src = PERFETTO_SRC;
    root.appendChild(frame);
    used = false;
    return frame;
  }

  // Resolves once Perfetto answers PING with PONG (it only does so after its UI finished booting).
  function waitForPong(target) {
    return new Promise((resolve, reject) => {
      var done = false;
      var timer = 0;
      var deadline = Date.now() + 120000;
      function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        if (ok) resolve();
        else reject(new Error("viewer not ready"));
      }
      function onMessage(ev) {
        if (
          ev.origin === window.location.origin &&
          ev.source === target.contentWindow &&
          ev.data === "PONG"
        ) {
          finish(true);
        }
      }
      function ping() {
        if (done) return;
        if (Date.now() > deadline) return finish(false);
        if (target.contentWindow) target.contentWindow.postMessage("PING", window.location.origin);
        timer = setTimeout(ping, 250);
      }
      window.addEventListener("message", onMessage);
      ping();
    });
  }

  function start() {
    var target = mount();
    return waitForPong(target).then(() => {
      if (window.parent !== window && appOrigin) {
        window.parent.postMessage({ type: "vt:viewer-ready" }, appOrigin);
      }
    });
  }

  function chunkedStream(buffer) {
    var offset = 0;
    return new ReadableStream({
      pull(controller) {
        if (offset >= buffer.byteLength) return controller.close();
        // Copy with slice(): posting a view to the frame would clone the whole underlying buffer.
        controller.enqueue(new Uint8Array(buffer.slice(offset, offset + CHUNK_BYTES)));
        offset += CHUNK_BYTES;
      },
    });
  }

  function open(buffer, title) {
    var ready = used ? clearCache().then(() => waitForPong(mount())) : Promise.resolve();
    return ready.then(() => {
      var perfetto = {
        stream: chunkedStream(buffer),
        bytesTotal: buffer.byteLength,
        title: title,
        keepApiOpen: false,
      };
      used = true;
      frame.contentWindow.postMessage({ perfetto: perfetto }, window.location.origin, [perfetto.stream]);
      // Defence in depth: the stream form should not touch Cache Storage, but make sure.
      return clearCache();
    });
  }

  window.addEventListener("message", (ev) => {
    if (!appOrigin || ev.origin !== appOrigin || ev.source !== window.parent) return;
    var data = ev.data;
    if (!data || typeof data !== "object" || data.type !== "vt:open-buffer") return;
    if (!(data.buffer instanceof ArrayBuffer) || typeof data.title !== "string") return;
    open(data.buffer, data.title).catch(() => {});
  });

  window.addEventListener("pagehide", clearCache);
  clearCache()
    .then(start)
    .catch(() => {});
})();
