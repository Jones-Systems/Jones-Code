import { parseCLI } from "vite-plus/test/node";
import serverConfig from "../../../apps/server/vite.config.ts";

// Vitest normally lists the whole server tree before applying a CLI filter.
// The shard was already discovered in full. Give its one-file task a literal
// include so unrelated directory entries don't become traced inputs. Keep
// normal discovery if the filter could be interpreted as a glob.
const { filter } = parseCLI(["vitest", ...process.argv.slice(2)]);
export default filter.length === 1 && /^[\w./-]+$/.test(filter[0])
  ? { ...serverConfig, test: { ...serverConfig.test, include: filter } }
  : serverConfig;
