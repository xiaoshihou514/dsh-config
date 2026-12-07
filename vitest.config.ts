import { defineConfig } from "vitest/config";
import { tc39Decorators } from "./scripts/tc39-decorators.ts";

export default defineConfig({ plugins: [tc39Decorators] });
