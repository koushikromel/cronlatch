// SPDX-License-Identifier: MIT
// npm i cronlatch   ·   PING_URL=https://cronlatch.you.workers.dev/ping/<key> node nightly.mjs
import { monitor } from "cronlatch";

await monitor(process.env.PING_URL, async () => {
  // Your work goes here. A thrown error is reported as a failure (with the stack) and re-thrown.
  console.log("exporting…");
});
