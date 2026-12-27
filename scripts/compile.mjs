// Compiles contracts/ with the pinned npm solc and writes lib/contracts.json.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
const solc = createRequire(import.meta.url)("solc");

const root = new URL("../contracts/", import.meta.url);
const sources = {};
for (const dir of ["", "test/"])
  for (const f of readdirSync(new URL(dir, root)))
    if (f.endsWith(".sol")) sources[dir + f] = { content: readFileSync(new URL(dir + f, root), "utf8") };

const out = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity",
  sources,
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: "cancun",
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
  },
})));
const problems = out.errors ?? [];
for (const e of problems) console.error(e.formattedMessage);
if (problems.some((e) => e.severity === "error")) process.exit(1);

const result = { compiler: solc.version() };
for (const [file, name] of [["LassoVault.sol", "LassoVault"], ["LassoFactory.sol", "LassoFactory"], ["test/TestToken.sol", "TestToken"], ["test/LmsHarness.sol", "LmsHarness"]]) {
  const c = out.contracts[file][name];
  result[name] = { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, runtime: "0x" + c.evm.deployedBytecode.object };
}
writeFileSync(new URL("../lib/contracts.json", import.meta.url), JSON.stringify(result, null, 1) + "\n");
console.log("compiled with", solc.version());
