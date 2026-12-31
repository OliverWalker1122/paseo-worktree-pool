import { devNull } from "node:os";

process.env.SKIP_DOTENV = "true";
process.env.DOTENV_CONFIG_PATH = devNull;
