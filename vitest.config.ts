import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Integration tests share one database and truncate it, so files run one at a time.
    fileParallelism: false,
  },
});
