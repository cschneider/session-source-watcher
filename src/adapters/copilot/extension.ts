// SPDX-License-Identifier: Apache-2.0
// Entry point of the Copilot extension. When the watcher is turned off for
// this user, it joins the session without tools or hooks and starts nothing.
import { joinSession } from "@github/copilot-sdk/extension";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { activation } from "../../protocol/activation.js";
import { resolvePaths } from "../../protocol/paths.js";

if (activation(resolvePaths(), dirname(fileURLToPath(import.meta.url))).active) {
  await import("./session.js");
} else {
  await joinSession({});
}
