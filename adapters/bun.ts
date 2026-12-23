import { serve as servableServe } from "@johnhenry/servable/adapters/bun";
import { withUpstreamStatus } from "../src/forward.js";

export const serve: typeof servableServe = (compiled, options) => servableServe(withUpstreamStatus(compiled), options);
export type { ListenOptions } from "@johnhenry/servable/adapters/bun";
