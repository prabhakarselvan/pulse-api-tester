/* eslint-disable */
// @ts-nocheck
// Script sandbox worker — bundled as a SAME-ORIGIN file (not a blob:), because a
// blob worker created from the tauri:// custom scheme gets an opaque origin that
// WebKit blocks under CSP. The runtime itself lives in ./sandbox.ts; this file
// only locks down the worker and relays messages.

import { executeScript } from "./sandbox";

// SECURITY: neutralize the worker's ambient network globals BEFORE any user code
// runs. Scripts reach the network only through pm.sendRequest, which the host
// performs (and logs) — a malicious imported collection's script can't quietly
// fetch()/WebSocket()/importScripts() the user's secrets out. CSP is
// defense-in-depth on top.
(function () {
  var blocked = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts"];
  for (var i = 0; i < blocked.length; i++) {
    try {
      Object.defineProperty(self, blocked[i], { value: undefined, writable: false, configurable: false });
    } catch (_) {
      /* some engines disallow redefining — best effort */
    }
  }
})();

var nextId = 1;
var waiting = new Map();

// Every host capability (pm.sendRequest, the cookie jar) is one request/reply
// round trip to the main thread, matched by id.
function hostCall(method, arg) {
  return new Promise(function (resolve, reject) {
    var id = nextId++;
    waiting.set(id, { resolve: resolve, reject: reject });
    self.postMessage({ type: "host", id: id, method: method, arg: arg });
  });
}

self.onmessage = function (e) {
  var d = e.data || {};
  if (d.type === "hostResult") {
    var w = waiting.get(d.id);
    if (!w) return;
    waiting.delete(d.id);
    if (d.error) w.reject(new Error(d.error));
    else w.resolve(d.result);
    return;
  }
  if (d.type !== "run") return;
  var host = {
    sendRequest: function (request) {
      return hostCall("sendRequest", request);
    },
    cookieJar: function (op) {
      return hostCall("cookieJar", op);
    },
  };
  executeScript(d.input, host).then(
    function (output) {
      self.postMessage({ type: "done", output: output });
    },
    function (err) {
      self.postMessage({ type: "done", output: null, error: String((err && err.message) || err) });
    },
  );
};
