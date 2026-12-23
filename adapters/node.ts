// hostable's compiled output IS a servable-compiled dispatcher, so this is
// servable's adapter; the one addition is 502/504 for a failed `url=` backend.
import { serve as servableServe } from "@johnhenry/servable/adapters/node";
import { withUpstreamStatus } from "../src/forward.js";

export const serve: typeof servableServe = (compiled, options) => servableServe(withUpstreamStatus(compiled), options);
export type { ListenOptions } from "@johnhenry/servable/adapters/node";
