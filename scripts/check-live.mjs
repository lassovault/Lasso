// Compares the factory code on Robinhood Chain with the code built from contracts/. Read only, needs no key.
import { readFileSync } from "node:fs";
import { createPublicClient, http } from "viem";

const factory = "0xd3988d9ca324d7c657def94f08bb12bdf3a401c7";
const client = createPublicClient({ transport: http(process.env.RPC_URL || "https://rpc.mainnet.chain.robinhood.com") });
const built = JSON.parse(readFileSync(new URL("../lib/contracts.json", import.meta.url), "utf8")).LassoFactory.runtime;

const id = await client.getChainId();
if (id !== 4663) throw new Error(`Expected Robinhood Chain (4663), got ${id}`);
const live = await client.getCode({ address: factory });
const same = live?.toLowerCase() === built.toLowerCase();
console.log(same ? "Same: the factory on chain matches this source." : "Different: the factory on chain does not match this source.");
process.exit(same ? 0 : 1);
