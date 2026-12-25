import { defineConfig } from "vite-plus";

// Test pages imitate real sites, so nothing may rewrite them.
const ignorePatterns = ["**/dist/**", "**/fixtures/**", "native/**"];

export default defineConfig({
  fmt: {
    printWidth: 100,
    sortPackageJson: false,
    ignorePatterns: [...ignorePatterns, "**/*.md", "**/*.html", "pnpm-lock.yaml", ".github/**"],
  },
  lint: {
    ignorePatterns,
    plugins: ["typescript", "oxc"],
    categories: { correctness: "error" },
    // Every hit so far is deliberate, so these two only warn.
    rules: {
      "typescript/no-floating-promises": "warn",
      "typescript/unbound-method": "warn",
    },
    options: { typeAware: true, typeCheck: true },
  },
});
