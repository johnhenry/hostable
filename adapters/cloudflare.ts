import { toWorker as servableToWorker } from "@johnhenry/servable/adapters/cloudflare";
import { withUpstreamStatus } from "../src/forward.js";

export const toWorker: typeof servableToWorker = (compiled) => servableToWorker(withUpstreamStatus(compiled));
