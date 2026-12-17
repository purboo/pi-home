import { homedir } from "node:os";
import { join } from "node:path";

const agentDir = () => process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const defaultDbPath = () => process.env.PI_RECALL_DB || join(agentDir(), "recall", "index.sqlite");
export const defaultSessionsRoot = () => process.env.PI_RECALL_SESSIONS_DIR || join(agentDir(), "sessions");
