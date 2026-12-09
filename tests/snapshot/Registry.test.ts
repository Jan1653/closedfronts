import { execFileSync } from "child_process";
import path from "path";

// Every class in src/core must be in the snapshot registry, or a game that
// contains one cannot be snapshotted. The generator's --check mode fails when
// the registry is out of date.
test("the snapshot class registry is up to date", () => {
  const script = path.join(
    __dirname,
    "../../scripts/gen-snapshot-registry.mjs",
  );
  expect(() =>
    execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" }),
  ).not.toThrow();
});
